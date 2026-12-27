import { getDb } from './db.mjs';
import { computeAsOf, deriveStatus, statusMeta } from './state.mjs';
import { jsonArray, parseJsonSafe, rate, round } from './util.mjs';

function baseRows() {
  const db = getDb();
  return db.prepare(`
    SELECT v.*, a.asset_name, a.brand_name, a.official_domain, a.asset_type, a.industry
    FROM v_task_state v
    LEFT JOIN asset a ON a.asset_id = v.asset_id
    ORDER BY v.business_date ASC, v.brand_id ASC, v.platform ASC, v.asset_id ASC
  `).all();
}

export function withStatus(row, asOf) {
  const code = deriveStatus(row, asOf);
  const meta = statusMeta(code);
  return {
    task_key: row.task_key,
    tenant_id: row.tenant_id,
    asset_id: row.asset_id,
    asset_name: row.asset_name,
    asset_type: row.asset_type,
    brand_id: row.brand_id,
    brand_name: row.brand_name,
    industry: row.industry,
    intent_id: row.intent_id,
    platform: row.platform,
    business_date: row.business_date,
    question: row.question,
    analysis_due_at: row.analysis_due_at,
    attempt_state: row.attempt_state ?? null,
    attempt_no: row.attempt_no ?? 0,
    attempt_count: row.attempt_count ?? 0,
    error_code: row.error_code ?? null,
    queued_at: row.queued_at ?? null,
    finished_at: row.finished_at ?? null,
    latest_capture_id: row.latest_capture_id ?? null,
    raw_answer: row.raw_answer ?? null,
    source_url: row.source_url ?? null,
    result_id: row.result_id ?? null,
    result_version: row.result_version ?? null,
    model_mode: row.model_mode ?? null,
    validation_status: row.validation_status ?? null,
    brand_mentioned: row.brand_mentioned === 1,
    recommended: row.recommended === 1,
    sentiment: row.sentiment ?? null,
    evidence_text: row.evidence_text ?? null,
    citation_urls: jsonArray(row.citation_urls),
    risk_flags: jsonArray(row.risk_flags),
    is_valid: row.is_valid === 1,
    status: code,
    status_label: meta.label,
    status_tone: meta.tone
  };
}

export function allTaskStates(asOf) {
  const rows = baseRows();
  const asOfValue = asOf ?? computeAsOf(rows);
  return { rows, asOf: asOfValue, tasks: rows.map((r) => withStatus(r, asOfValue)) };
}

function filterTasks(tasks, filters = {}) {
  return tasks.filter((t) => {
    if (filters.tenant_id && t.tenant_id !== filters.tenant_id) return false;
    if (filters.brand_id && t.brand_id !== filters.brand_id) return false;
    if (filters.asset_id && t.asset_id !== filters.asset_id) return false;
    if (filters.platform && t.platform !== filters.platform) return false;
    if (filters.date && t.business_date !== filters.date) return false;
    if (filters.status) {
      if (filters.status === 'anomaly') {
        if (t.status === 'valid') return false;
      } else if (filters.status === 'valid') {
        if (t.status !== 'valid') return false;
      } else if (filters.status === 'duplicate') {
        if (t.attempt_count <= 1) return false;
      } else if (filters.status === 'stale') {
        if (!['stale_queued', 'stale_running'].includes(t.status)) return false;
      } else if (filters.status === 'untrusted') {
        if (!['invalid_evidence', 'invalid_citation', 'schema_error'].includes(t.status)) return false;
      } else if (t.status !== filters.status) {
        return false;
      }
    }
    if (filters.q) {
      const q = filters.q.toLowerCase();
      const hay = `${t.task_key} ${t.asset_name} ${t.brand_name} ${t.question}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function getMeta() {
  const db = getDb();
  const brands = db.prepare('SELECT DISTINCT brand_id, brand_name FROM asset ORDER BY brand_id').all();
  const assets = db.prepare('SELECT asset_id, asset_name, brand_id, asset_type, tenant_id FROM asset ORDER BY asset_id').all();
  const platforms = db.prepare('SELECT DISTINCT platform FROM task ORDER BY platform').all().map((r) => r.platform);
  const dates = db.prepare('SELECT DISTINCT business_date FROM task ORDER BY business_date').all().map((r) => r.business_date);
  const tenants = db.prepare('SELECT DISTINCT tenant_id FROM task ORDER BY tenant_id').all().map((r) => r.tenant_id);
  const { asOf, tasks } = allTaskStates();
  const counts = {
    expected: tasks.length,
    valid: tasks.filter((t) => t.status === 'valid').length
  };
  return {
    brands, assets, platforms, dates, tenants,
    as_of: asOf,
    counts,
    llm_mode: (process.env.LLM_MODE ?? 'mock').toLowerCase(),
    llm_live_ready: Boolean(process.env.LLM_API_KEY && process.env.LLM_BASE_URL)
  };
}

export function getOverview(filters = {}) {
  const { tasks, asOf } = allTaskStates();
  const scoped = filterTasks(tasks, { ...filters, status: undefined, q: undefined });
  const validTasks = scoped.filter((t) => t.status === 'valid');
  const mentioned = validTasks.filter((t) => t.brand_mentioned).length;

  const byDate = new Map();
  const byPlatform = new Map();
  for (const t of scoped) {
    for (const [map, key] of [[byDate, t.business_date], [byPlatform, t.platform]]) {
      const item = map.get(key) ?? { key, expected: 0, valid: 0, mentioned: 0 };
      item.expected += 1;
      if (t.status === 'valid') {
        item.valid += 1;
        if (t.brand_mentioned) item.mentioned += 1;
      }
      map.set(key, item);
    }
  }

  const decorate = (item) => ({
    key: item.key,
    expected: item.expected,
    valid: item.valid,
    anomaly: item.expected - item.valid,
    completion_rate: rate(item.valid, item.expected),
    mention_rate: rate(item.mentioned, item.valid)
  });

  const db = getDb();
  const snapshotRows = db.prepare('SELECT * FROM metric_snapshot').all().filter((s) => {
    if (filters.platform && s.platform !== filters.platform) return false;
    if (filters.date && s.business_date !== filters.date) return false;
    if (filters.brand_id && s.brand_id !== filters.brand_id) return false;
    return true;
  });
  const reportedCompleted = snapshotRows.reduce((s, r) => s + (r.reported_completed ?? 0), 0);

  return {
    filters,
    as_of: asOf,
    expected: scoped.length,
    valid: validTasks.length,
    anomaly: scoped.length - validTasks.length,
    completion_rate: rate(validTasks.length, scoped.length),
    mention_rate: rate(mentioned, validTasks.length),
    mentioned,
    by_date: [...byDate.values()].map(decorate),
    by_platform: [...byPlatform.values()].map(decorate),
    reported: {
      rows: snapshotRows.length,
      expected: snapshotRows.reduce((s, r) => s + (r.expected_tasks ?? 0), 0),
      completed: reportedCompleted,
      gap: reportedCompleted - validTasks.length
    }
  };
}

export function listTasks(filters = {}) {
  const { tasks, asOf } = allTaskStates();
  const scoped = filterTasks(tasks, filters);
  const page = Math.max(1, Number(filters.page ?? 1));
  const pageSize = Math.min(200, Math.max(5, Number(filters.page_size ?? 20)));
  const start = (page - 1) * pageSize;
  return {
    as_of: asOf,
    total: scoped.length,
    page,
    page_size: pageSize,
    items: scoped.slice(start, start + pageSize)
  };
}

export function getTaskDetail(taskKey) {
  const db = getDb();
  const { tasks, asOf } = allTaskStates();
  const task = tasks.find((t) => t.task_key === taskKey);
  if (!task) return null;

  const attempts = db.prepare(`
    SELECT * FROM attempt WHERE task_key = ? ORDER BY attempt_no DESC`).all(taskKey);
  const captures = db.prepare(`
    SELECT capture_id, task_key, raw_answer, source_url, source_kind, captured_at,
           http_status, payload_valid, origin
    FROM capture WHERE task_key = ? ORDER BY captured_at DESC, capture_id DESC`).all(taskKey);
  const analyses = db.prepare(`
    SELECT * FROM analysis WHERE task_key = ? ORDER BY result_version DESC`).all(taskKey)
    .map((a) => ({
      ...a,
      citation_urls: jsonArray(a.citation_urls),
      risk_flags: jsonArray(a.risk_flags),
      validation_issues: jsonArray(a.validation_issues),
      brand_mentioned: a.brand_mentioned === 1,
      recommended: a.recommended === 1
    }));

  const latestRun = db.prepare(`
    SELECT run_id FROM audit_run WHERE status = 'completed' ORDER BY started_at DESC LIMIT 1`).get();
  const findings = latestRun
    ? db.prepare(`
        SELECT f.* FROM audit_finding f
        WHERE f.run_id = ? AND f.task_key = ? AND f.resolved_at IS NULL
        ORDER BY f.severity, f.rule_code`).all(latestRun.run_id, taskKey)
        .map((f) => ({ ...f, detail: parseJsonSafe(f.detail_json, {}) }))
    : [];

  const recoveries = db.prepare(`
    SELECT * FROM recovery_action WHERE task_key = ? ORDER BY created_at DESC LIMIT 10`).all(taskKey)
    .map((r) => ({
      ...r,
      before_state: parseJsonSafe(r.before_state_json, {}),
      after_state: parseJsonSafe(r.after_state_json, {})
    }));

  const relatedSnapshots = db.prepare(`
    SELECT * FROM metric_snapshot WHERE brand_id = ? AND platform = ? AND business_date = ?`)
    .all(task.brand_id, task.platform, task.business_date);

  return {
    task,
    as_of: asOf,
    attempts,
    captures,
    analyses,
    findings,
    recoveries,
    snapshots: relatedSnapshots,
    audit_run_id: latestRun?.run_id ?? null
  };
}

export function getReportCompare() {
  const { tasks, asOf } = allTaskStates();
  const db = getDb();
  const snapshots = db.prepare('SELECT * FROM metric_snapshot ORDER BY business_date, brand_id, platform').all();
  const groups = new Map();
  for (const t of tasks) {
    const key = `${t.brand_id}|${t.platform}|${t.business_date}`;
    const g = groups.get(key) ?? { expected: 0, valid: 0, mentioned: 0 };
    g.expected += 1;
    if (t.status === 'valid') {
      g.valid += 1;
      if (t.brand_mentioned) g.mentioned += 1;
    }
    groups.set(key, g);
  }
  const rows = snapshots.map((s) => {
    const g = groups.get(`${s.brand_id}|${s.platform}|${s.business_date}`) ?? { expected: 0, valid: 0, mentioned: 0 };
    const actualRate = rate(g.mentioned, g.valid);
    const reportedRate = s.reported_mention_rate === null ? null : round(s.reported_mention_rate, 4);
    const countDiff = (s.reported_completed ?? 0) - g.valid;
    const rateDiff = (reportedRate === null || actualRate === null)
      ? null
      : round(reportedRate - actualRate, 4);
    return {
      brand_id: s.brand_id,
      platform: s.platform,
      business_date: s.business_date,
      expected_tasks: s.expected_tasks,
      actual_valid: g.valid,
      reported_completed: s.reported_completed,
      reported_mention_rate: reportedRate,
      actual_mention_rate: actualRate,
      count_diff: countDiff,
      rate_diff: rateDiff,
      inconsistent: countDiff !== 0 || (rateDiff !== null && Math.abs(rateDiff) > 0.001)
    };
  });
  return {
    as_of: asOf,
    rows,
    inconsistent: rows.filter((r) => r.inconsistent).length,
    reported_completed_total: rows.reduce((s, r) => s + (r.reported_completed ?? 0), 0),
    actual_valid_total: rows.reduce((s, r) => s + r.actual_valid, 0),
    expected_total: rows.reduce((s, r) => s + (r.expected_tasks ?? 0), 0)
  };
}

export function getLatestAudit() {
  const db = getDb();
  const run = db.prepare(`
    SELECT * FROM audit_run WHERE status = 'completed' ORDER BY started_at DESC LIMIT 1`).get();
  if (!run) return null;
  return getAudit(run.run_id);
}

export function getAudit(runId) {
  const db = getDb();
  const run = db.prepare('SELECT * FROM audit_run WHERE run_id = ?').get(runId);
  if (!run) return null;
  const findings = db.prepare(`
    SELECT * FROM audit_finding WHERE run_id = ? AND resolved_at IS NULL
    ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, rule_code, task_key`)
    .all(runId)
    .map((f) => ({ ...f, detail: parseJsonSafe(f.detail_json, {}) }));
  const grouped = {};
  for (const f of findings) {
    grouped[f.rule_code] ??= { rule_code: f.rule_code, severity: f.severity, count: 0 };
    grouped[f.rule_code].count += 1;
  }
  return {
    run_id: run.run_id,
    as_of: run.as_of,
    status: run.status,
    started_at: run.started_at,
    finished_at: run.finished_at,
    summary: parseJsonSafe(run.summary_json, {}),
    findings,
    grouped: Object.values(grouped)
  };
}
