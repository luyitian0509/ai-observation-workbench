import { getDb, tx } from './db.mjs';
import { allTaskStates, getReportCompare } from './repo.mjs';
import { broadcast } from './events.mjs';
import { newId, nowIso } from './util.mjs';

export const RULES = {
  MISSING_TASK: { severity: 'high', label: '缺失任务', action: 'recollect' },
  COLLECTION_FAILED: { severity: 'high', label: '采集失败', action: 'recollect' },
  STALE_QUEUED: { severity: 'medium', label: '排队卡住', action: 'recollect' },
  STALE_RUNNING: { severity: 'medium', label: '运行卡住', action: 'retry' },
  ANALYSIS_FAILED: { severity: 'high', label: '分析失败', action: 'retry' },
  COMPLETED_WITHOUT_RESULT: { severity: 'high', label: '完成但无结果', action: 'reanalyze' },
  INVALID_EVIDENCE: { severity: 'high', label: '证据不可追溯', action: 'reanalyze' },
  UNSUPPORTED_CITATION: { severity: 'high', label: '引用来源不支持', action: 'reanalyze' },
  SCHEMA_ERROR: { severity: 'high', label: '结构错误', action: 'reanalyze' },
  DUPLICATE_ATTEMPT: { severity: 'medium', label: '重复执行', action: null },
  AGGREGATE_INCONSISTENCY: { severity: 'medium', label: '报表与明细不一致', action: null },
  MISSING_CITATION: { severity: 'warning', label: '缺少引用', action: null }
};

const STATUS_TO_RULE = {
  missing: 'MISSING_TASK',
  collection_failed: 'COLLECTION_FAILED',
  stale_queued: 'STALE_QUEUED',
  stale_running: 'STALE_RUNNING',
  analysis_failed: 'ANALYSIS_FAILED',
  completed_without_result: 'COMPLETED_WITHOUT_RESULT',
  invalid_evidence: 'INVALID_EVIDENCE',
  invalid_citation: 'UNSUPPORTED_CITATION',
  schema_error: 'SCHEMA_ERROR'
};

/**
 * 运行巡检：以 as_of 为基准时钟，对照应有任务与有效结果，产出可追溯的 finding。
 * 同一批数据连续运行两次，finding 集合保持一致（幂等）。
 */
export function runAudit({ asOf = null, requestedBy = 'demo-user' } = {}) {
  const state = allTaskStates(asOf ?? undefined);
  const effectiveAsOf = state.asOf;
  const tasks = state.tasks;
  const runId = newId('AUD');
  const startedAt = nowIso();
  const findings = [];

  const add = (task, ruleCode, primary, detail) => {
    const meta = RULES[ruleCode];
    if (!meta) return;
    findings.push({
      finding_id: newId('FND'),
      run_id: runId,
      task_key: task?.task_key ?? null,
      rule_code: ruleCode,
      severity: meta.severity,
      detail_json: JSON.stringify({ ...detail, primary, suggested_action: meta.action })
    });
  };

  for (const t of tasks) {
    const ruleCode = STATUS_TO_RULE[t.status];
    if (ruleCode) {
      add(t, ruleCode, true, {
        status: t.status,
        attempt_state: t.attempt_state,
        attempt_count: t.attempt_count,
        error_code: t.error_code,
        queued_at: t.queued_at,
        analysis_due_at: t.analysis_due_at,
        result_version: t.result_version,
        validation_status: t.validation_status
      });
    }
    if (t.attempt_count > 1) {
      add(t, 'DUPLICATE_ATTEMPT', false, {
        attempt_count: t.attempt_count,
        note: '同一业务键存在多次执行，统计完成量时必须按 task_key 归并'
      });
    }
    if (t.result_id && t.citation_urls.length === 0) {
      add(t, 'MISSING_CITATION', false, {
        result_version: t.result_version,
        note: 'brand_mentioned=true 但未给出引用链接'
      });
    }
  }

  // 报表口径核对：快照与明细重算不一致 → 产出 finding，不修改历史快照
  let compare = null;
  try {
    compare = getReportCompare();
  } catch {
    compare = null;
  }
  for (const row of compare?.rows ?? []) {
    if (!row.inconsistent) continue;
    add(null, 'AGGREGATE_INCONSISTENCY', false, {
      brand_id: row.brand_id,
      platform: row.platform,
      business_date: row.business_date,
      reported_completed: row.reported_completed,
      actual_valid: row.actual_valid,
      reported_mention_rate: row.reported_mention_rate,
      actual_mention_rate: row.actual_mention_rate
    });
  }

  const byRule = {};
  const primaryByRule = {};
  for (const f of findings) {
    byRule[f.rule_code] = (byRule[f.rule_code] ?? 0) + 1;
    if (JSON.parse(f.detail_json).primary) {
      primaryByRule[f.rule_code] = (primaryByRule[f.rule_code] ?? 0) + 1;
    }
  }
  const summary = {
    as_of: effectiveAsOf,
    expected: tasks.length,
    valid: tasks.filter((t) => t.status === 'valid').length,
    anomaly: tasks.filter((t) => t.status !== 'valid').length,
    findings: findings.length,
    primary_findings: findings.filter((f) => JSON.parse(f.detail_json).primary).length,
    by_rule: byRule,
    primary_by_rule: primaryByRule,
    report_inconsistent_rows: compare?.inconsistent ?? 0,
    requested_by: requestedBy
  };

  tx((conn) => {
    conn.prepare(`
      INSERT INTO audit_run (run_id, as_of, rules_version, status, started_at, finished_at, summary_json)
      VALUES (?,?,?,?,?,?,?)`).run(
      runId, effectiveAsOf, 'v1', 'completed', startedAt, nowIso(), JSON.stringify(summary)
    );
    const ins = conn.prepare(`
      INSERT INTO audit_finding (finding_id, run_id, task_key, rule_code, severity, detail_json, created_at)
      VALUES (?,?,?,?,?,?,?)`);
    for (const f of findings) {
      ins.run(f.finding_id, f.run_id, f.task_key, f.rule_code, f.severity, f.detail_json, startedAt);
    }
    // 旧运行中仍未处理的 finding 视为被新一轮巡检取代
    conn.prepare(`
      UPDATE audit_finding SET resolved_at = ? WHERE resolved_at IS NULL AND run_id <> ?`)
      .run(startedAt, runId);
  });

  broadcast({ type: 'audit', run_id: runId, summary });
  return { run_id: runId, as_of: effectiveAsOf, summary, findings };
}
