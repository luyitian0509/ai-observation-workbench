import { getDb } from './db.mjs';
import { runAction } from './actions.mjs';
import { broadcast } from './events.mjs';
import { newId, nowIso } from './util.mjs';

const WORKER_ID = `worker-${process.pid}`;
const LEASE_MS = 5 * 60 * 1000;
let timer = null;
let busy = false;

/**
 * 入队：以 (task_key, job_type, idem_key) 唯一键挡重复点击。
 * idem_key 里带上“当前最新分析版本”，所以同一个状态下的连点只会产生一个 job。
 */
export function enqueue({ taskKey, action, captureId = null, runId = null, modelMode = null, operator = 'demo-user' }) {
  const db = getDb();
  const version = db.prepare(
    'SELECT COALESCE(MAX(result_version), 0) AS v FROM analysis WHERE task_key = ?'
  ).get(taskKey).v;
  const idemKey = `${action}:${captureId ?? 'latest'}:v${version}`;
  const jobId = newId('JOB');
  const payload = { taskKey, action, captureId, runId, modelMode, operator };

  const inserted = db.prepare(`
    INSERT INTO job (job_id, task_key, job_type, idem_key, status, attempts, payload_json, created_at, updated_at)
    VALUES (?,?,?,?, 'queued', 1, ?, ?, ?)
    ON CONFLICT(task_key, job_type, idem_key) DO NOTHING`).run(
    jobId, taskKey, action, idemKey, JSON.stringify(payload), nowIso(), nowIso()
  );

  const job = inserted.changes === 1
    ? db.prepare('SELECT * FROM job WHERE job_id = ?').get(jobId)
    : db.prepare('SELECT * FROM job WHERE task_key = ? AND job_type = ? AND idem_key = ?')
      .get(taskKey, action, idemKey);

  const deduped = inserted.changes === 0;
  if (!deduped) {
    broadcast({ type: 'job', job_id: job.job_id, task_key: taskKey, job_type: action, status: 'queued' });
  }
  return { job, deduped };
}

export function getJob(jobId) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM job WHERE job_id = ?').get(jobId);
  if (!row) return null;
  return {
    ...row,
    payload: row.payload_json ? JSON.parse(row.payload_json) : null,
    result: row.result_json ? JSON.parse(row.result_json) : null
  };
}

async function claim(jobId) {
  const db = getDb();
  const lease = new Date(Date.now() + LEASE_MS)
    .toISOString().slice(0, 19).replace('T', ' ');
  const res = db.prepare(`
    UPDATE job SET status = 'running', locked_by = ?, lease_until = ?, updated_at = ?
    WHERE job_id = ? AND status = 'queued'`).run(WORKER_ID, lease, nowIso(), jobId);
  return res.changes === 1;
}

/** 实际执行一个 job；测试里可直接调用，绕过轮询 */
export async function processJob(jobId) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM job WHERE job_id = ?').get(jobId);
  if (!row) return null;
  if (row.status !== 'queued' && row.status !== 'running') return getJob(jobId);
  if (row.status === 'queued' && !(await claim(jobId))) return getJob(jobId);

  broadcast({ type: 'job', job_id: jobId, task_key: row.task_key, job_type: row.job_type, status: 'running' });
  const payload = row.payload_json ? JSON.parse(row.payload_json) : {};

  try {
    const result = await runAction({
      taskKey: row.task_key,
      action: row.job_type,
      captureId: payload.captureId ?? null,
      runId: payload.runId ?? null,
      modelMode: payload.modelMode ?? null,
      operator: payload.operator ?? 'demo-user'
    });
    db.prepare(`
      UPDATE job SET status = 'done', result_json = ?, updated_at = ?, lease_until = NULL
      WHERE job_id = ?`).run(JSON.stringify(result), nowIso(), jobId);
    broadcast({ type: 'job', job_id: jobId, task_key: row.task_key, job_type: row.job_type, status: 'done', result });
    return getJob(jobId);
  } catch (err) {
    const message = String(err.message ?? err).slice(0, 300);
    const code = message.split(':')[0] || 'JOB_FAILED';
    db.prepare(`
      UPDATE job SET status = 'failed', error_code = ?, result_json = ?, updated_at = ?, lease_until = NULL
      WHERE job_id = ?`).run(code, JSON.stringify({ error: message }), nowIso(), jobId);
    broadcast({ type: 'job', job_id: jobId, task_key: row.task_key, job_type: row.job_type, status: 'failed', error: message });
    return getJob(jobId);
  }
}

async function tick() {
  if (busy) return;
  const db = getDb();
  const candidate = db.prepare(`
    SELECT job_id FROM job WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1`).get();
  if (!candidate) return;
  busy = true;
  try {
    await processJob(candidate.job_id);
  } finally {
    busy = false;
  }
}

export function startWorker(intervalMs = 250) {
  if (timer) return;
  timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
  timer.unref?.();
  tick().catch(() => {});
}

export function stopWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

export function queueSize() {
  const db = getDb();
  return db.prepare("SELECT COUNT(*) AS c FROM job WHERE status IN ('queued','running')").get().c;
}
