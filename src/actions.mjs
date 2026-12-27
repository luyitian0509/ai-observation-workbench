import { getDb } from './db.mjs';
import { allTaskStates } from './repo.mjs';
import { analyzeAnswer, llmInfo } from './analyzer.mjs';
import { validateAnalysis } from './validator.mjs';
import { broadcast } from './events.mjs';
import { newId, nowIso, sha256, normalizeText, jsonArray, sleep } from './util.mjs';

const JOB_DELAY = Number(process.env.JOB_DELAY_MS ?? 500);

export function getTaskContext(taskKey) {
  const db = getDb();
  return db.prepare(`
    SELECT v.*, a.asset_name, a.brand_name, a.official_domain, a.tenant_id
    FROM v_task_state v
    LEFT JOIN asset a ON a.asset_id = v.asset_id
    WHERE v.task_key = ?
  `).get(taskKey);
}

export function latestCapture(taskKey) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM capture
    WHERE task_key = ? AND payload_valid = 1
    ORDER BY captured_at DESC, capture_id DESC LIMIT 1`).get(taskKey);
}

function createAttempt(taskKey, sourceMode) {
  const db = getDb();
  const next = db.prepare(`
    SELECT COALESCE(MAX(attempt_no), 0) + 1 AS n FROM attempt WHERE task_key = ?`).get(taskKey).n;
  const attemptId = newId('ATT');
  db.prepare(`
    INSERT INTO attempt (attempt_id, task_key, attempt_no, state, queued_at, finished_at,
      retry_count, error_code, worker_id, source_mode)
    VALUES (?,?,?,'running',?,NULL,?,NULL,'manual-worker',?)`).run(
    attemptId, taskKey, next, nowIso(), Math.max(0, next - 1), sourceMode
  );
  return { attempt_id: attemptId, attempt_no: next };
}

function finishAttempt(attemptId, state, errorCode = null) {
  const db = getDb();
  db.prepare(`
    UPDATE attempt SET state = ?, finished_at = ?, error_code = ? WHERE attempt_id = ?`)
    .run(state, nowIso(), errorCode, attemptId);
}

export function snapshotState(taskKey) {
  const { tasks } = allTaskStates();
  const task = tasks.find((t) => t.task_key === taskKey);
  return {
    status: task?.status ?? 'unknown',
    is_valid: Boolean(task?.is_valid),
    attempt_no: task?.attempt_no ?? 0,
    result_version: task?.result_version ?? null,
    valid_total: tasks.filter((t) => t.status === 'valid').length,
    anomaly_total: tasks.filter((t) => t.status !== 'valid').length,
    at: nowIso()
  };
}

function fixtureFor(taskKey) {
  const db = getDb();
  return db.prepare('SELECT * FROM recovery_fixture WHERE task_key = ? LIMIT 1').get(taskKey);
}

function syntheticAnswer(ctx) {
  const brand = ctx.brand_name ?? ctx.asset_id;
  const asset = ctx.asset_name ?? ctx.asset_id;
  return [
    `模拟平台：${ctx.platform}（${ctx.business_date}）`,
    `问题：${ctx.question}`,
    `回答：针对该问题，回答提到 ${brand} 的 ${asset}，并建议结合使用场景核对供电、安装与耗材等细节。` +
      '注意：该类型建议涉及兼容性，需人工核验。'
  ].join('\n');
}

function insertCapture(ctx, { rawAnswer, sourceUrl, origin }) {
  const db = getDb();
  const hash = sha256(normalizeText(rawAnswer));
  const existing = db.prepare(
    'SELECT capture_id FROM capture WHERE task_key = ? AND content_hash = ? LIMIT 1'
  ).get(ctx.task_key, hash);
  if (existing) return { capture_id: existing.capture_id, created: false };

  const captureId = newId('CAP-R');
  const url = sourceUrl || `${(ctx.official_domain ?? 'https://example.invalid').replace(/\/$/, '')}/reference/recovered/${ctx.asset_id}`;
  db.prepare(`
    INSERT INTO capture (capture_id, task_key, asset_id, platform, intent_id, question, raw_answer,
      source_url, source_kind, captured_at, http_status, payload_valid, content_hash, is_runtime, origin)
    VALUES (?,?,?,?,?,?,?,?,?,?,200,1,?,1,?)`).run(
    captureId, ctx.task_key, ctx.asset_id, ctx.platform, ctx.intent_id, ctx.question, rawAnswer,
    url, origin, nowIso(), hash, origin
  );
  return { capture_id: captureId, created: true };
}

function captureFromFixture(ctx) {
  const fixture = fixtureFor(ctx.task_key);
  if (fixture) {
    return insertCapture(ctx, {
      rawAnswer: fixture.raw_answer,
      sourceUrl: fixture.source_url,
      origin: 'recovery_fixture'
    });
  }
  return insertCapture(ctx, {
    rawAnswer: syntheticAnswer(ctx),
    sourceUrl: null,
    origin: 'synthetic_recollection'
  });
}

function insertAnalysis(ctx, capture, analysisResult, validation) {
  const db = getDb();
  const version = db.prepare(`
    SELECT COALESCE(MAX(result_version), 0) + 1 AS v
    FROM analysis WHERE task_key = ? AND capture_id = ?`).get(ctx.task_key, capture.capture_id).v;
  const resultId = newId('ANA-R');
  const flags = [...new Set([
    ...jsonArray(analysisResult.parsed.risk_flags).map(String),
    ...validation.riskFlags
  ])];
  db.prepare(`
    INSERT INTO analysis (result_id, task_key, capture_id, result_version, model_mode, model_name,
      summary, brand_mentioned, recommended, sentiment, evidence_text, citation_urls, risk_flags,
      validation_status, validation_issues, error_message, analyzed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    resultId, ctx.task_key, capture.capture_id, version,
    analysisResult.model_mode, analysisResult.model_name,
    analysisResult.parsed.summary ?? null,
    analysisResult.parsed.brand_mentioned ? 1 : 0,
    analysisResult.parsed.recommended ? 1 : 0,
    analysisResult.parsed.sentiment ?? null,
    analysisResult.parsed.evidence_text ?? null,
    JSON.stringify(jsonArray(analysisResult.parsed.citation_urls)),
    JSON.stringify(flags),
    validation.status,
    JSON.stringify(validation.issues),
    analysisResult.error,
    nowIso()
  );
  return { result_id: resultId, result_version: version, validation_status: validation.status };
}

/**
 * 执行一次恢复动作：recollect（模拟补采）/ retry（重跑分析）/ reanalyze（重新解析）
 * 全程留痕：attempt、analysis 版本、recovery_action 前后状态。
 */
export async function runAction({ taskKey, action, captureId = null, modelMode = null, runId = null, operator = 'demo-user' }) {
  const db = getDb();
  const ctx = getTaskContext(taskKey);
  if (!ctx) throw new Error(`TASK_NOT_FOUND: ${taskKey}`);

  const actionId = newId('REC');
  const before = snapshotState(taskKey);
  db.prepare(`
    INSERT INTO recovery_action (action_id, task_key, run_id, action_type, status,
      before_state_json, after_state_json, operator, created_at, finished_at, message)
    VALUES (?,?,?,?,?,?,NULL,?,?,NULL,NULL)`).run(
    actionId, taskKey, runId, action, 'running', JSON.stringify(before), operator, nowIso()
  );

  const sourceModeMap = { recollect: 'manual_recollect', retry: 'manual_retry', reanalyze: 'manual_reanalyze' };
  const attempt = createAttempt(taskKey, sourceModeMap[action] ?? 'manual');
  broadcast({ type: 'attempt', task_key: taskKey, attempt_no: attempt.attempt_no, state: 'running' });
  await sleep(JOB_DELAY);

  try {
    let capture = null;
    if (action === 'recollect') {
      const inserted = captureFromFixture(ctx);
      capture = db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(inserted.capture_id);
    }
    if (!capture) {
      capture = captureId
        ? db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(captureId)
        : latestCapture(taskKey);
    }
    if (!capture) {
      finishAttempt(attempt.attempt_id, 'collection_failed', 'NO_CAPTURE');
      throw new Error('NO_CAPTURE: 该任务没有可用原始回答，请先执行补采');
    }

    const entityNames = [ctx.asset_name, ctx.brand_name, ctx.asset_id].filter(Boolean);
    const analysisResult = await analyzeAnswer({
      question: ctx.question,
      rawAnswer: capture.raw_answer,
      sourceUrl: capture.source_url,
      officialDomain: ctx.official_domain,
      assetName: ctx.asset_name,
      brandName: ctx.brand_name
    }, { mode: modelMode });

    const validation = validateAnalysis({
      parsed: analysisResult.parsed,
      rawAnswer: capture.raw_answer,
      sourceUrl: capture.source_url,
      officialDomain: ctx.official_domain,
      entityNames
    });

    const stored = insertAnalysis(ctx, capture, analysisResult, validation);
    finishAttempt(attempt.attempt_id, 'completed');
    const after = snapshotState(taskKey);

    db.prepare(`
      UPDATE recovery_action SET status = 'succeeded', after_state_json = ?, finished_at = ?,
        message = ? WHERE action_id = ?`).run(
      JSON.stringify(after),
      nowIso(),
      `capture=${capture.capture_id} result=v${stored.result_version} validation=${stored.validation_status}` +
        (analysisResult.degraded ? ' (live 降级 mock)' : ''),
      actionId
    );

    broadcast({
      type: 'analysis', task_key: taskKey, result_version: stored.result_version,
      validation_status: stored.validation_status, model_mode: analysisResult.model_mode
    });

    return {
      recovery_id: actionId,
      task_key: taskKey,
      action,
      capture_id: capture.capture_id,
      ...stored,
      model_mode: analysisResult.model_mode,
      degraded: analysisResult.degraded,
      error: analysisResult.error,
      before,
      after
    };
  } catch (err) {
    const after = snapshotState(taskKey);
    db.prepare(`
      UPDATE recovery_action SET status = 'failed', after_state_json = ?, finished_at = ?,
        message = ? WHERE action_id = ?`).run(
      JSON.stringify(after), nowIso(), String(err.message ?? err).slice(0, 300), actionId
    );
    throw err;
  }
}

export { llmInfo };
