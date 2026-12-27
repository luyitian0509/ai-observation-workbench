import { getDb } from './db.mjs';
import { importSeed } from './importer.mjs';
import { resetDatabase } from './db.mjs';
import { getMeta, getOverview, listTasks, getTaskDetail, getReportCompare, getLatestAudit, getAudit } from './repo.mjs';
import { enqueue, getJob, queueSize } from './jobs.mjs';
import { runAudit } from './audit.mjs';
import { llmInfo } from './analyzer.mjs';
import { nowIso } from './util.mjs';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { ...JSON_HEADERS, 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function fail(res, status, code, message) {
  send(res, status, { data: null, error: { code, message } });
}

function ok(res, data, meta = {}) {
  send(res, 200, { data, error: null, meta: { request_id: `req_${Date.now().toString(36)}`, ...meta } });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

const ACTIONS = new Set(['reanalyze', 'recollect', 'retry']);

export async function handleApi(req, res, url) {
  const { pathname, searchParams } = url;
  if (!pathname.startsWith('/api/')) return false;

  try {
    if (req.method === 'GET' && pathname === '/api/health') {
      const db = getDb();
      db.prepare('SELECT 1 AS ok').get();
      return ok(res, {
        db: 'ok',
        now: nowIso(),
        queue: queueSize(),
        llm: llmInfo(),
        as_of: getMeta().as_of
      }), true;
    }

    if (req.method === 'GET' && pathname === '/api/meta') {
      return ok(res, getMeta()), true;
    }

    if (req.method === 'POST' && pathname === '/api/admin/import') {
      const body = await readBody(req);
      const result = importSeed({ source: body.source ?? 'seed_all.json' });
      return ok(res, result, { idempotent: result.idempotent }), true;
    }

    if (req.method === 'POST' && pathname === '/api/admin/reset') {
      resetDatabase();
      const imp = importSeed();
      const audit = runAudit();
      return ok(res, { import: imp, audit: audit.summary, run_id: audit.run_id }), true;
    }

    if (req.method === 'GET' && pathname === '/api/overview') {
      const filters = {
        tenant_id: searchParams.get('tenant_id') ?? undefined,
        brand_id: searchParams.get('brand_id') ?? undefined,
        asset_id: searchParams.get('asset_id') ?? undefined,
        platform: searchParams.get('platform') ?? undefined,
        date: searchParams.get('date') ?? undefined
      };
      return ok(res, getOverview(filters), { as_of: getMeta().as_of }), true;
    }

    if (req.method === 'GET' && pathname === '/api/tasks') {
      const filters = {
        tenant_id: searchParams.get('tenant_id') ?? undefined,
        brand_id: searchParams.get('brand_id') ?? undefined,
        asset_id: searchParams.get('asset_id') ?? undefined,
        platform: searchParams.get('platform') ?? undefined,
        date: searchParams.get('date') ?? undefined,
        status: searchParams.get('status') ?? undefined,
        q: searchParams.get('q') ?? undefined,
        page: searchParams.get('page') ?? 1,
        page_size: searchParams.get('page_size') ?? 20
      };
      return ok(res, listTasks(filters)), true;
    }

    const taskMatch = pathname.match(/^\/api\/tasks\/(.+?)(?:\/([a-z]+))?$/);
    if (taskMatch) {
      const taskKey = decodeURIComponent(taskMatch[1]);
      const action = taskMatch[2];
      if (req.method === 'GET' && !action) {
        const detail = getTaskDetail(taskKey);
        if (!detail) return fail(res, 404, 'TASK_NOT_FOUND', `未找到任务：${taskKey}`), true;
        return ok(res, detail), true;
      }
      if (req.method === 'POST' && action) {
        if (!ACTIONS.has(action)) {
          return fail(res, 400, 'ACTION_NOT_SUPPORTED', `不支持的动作：${action}`), true;
        }
        if (!getTaskDetail(taskKey)) {
          return fail(res, 404, 'TASK_NOT_FOUND', `未找到任务：${taskKey}`), true;
        }
        const body = await readBody(req);
        const { job, deduped } = enqueue({
          taskKey,
          action,
          captureId: body.capture_id ?? null,
          modelMode: body.model_mode ?? null,
          runId: body.run_id ?? null,
          operator: body.operator ?? 'demo-user'
        });
        return send(res, 202, {
          data: {
            job_id: job.job_id,
            status: job.status,
            deduped,
            task_key: taskKey,
            action
          },
          error: null,
          meta: { request_id: `req_${Date.now().toString(36)}` }
        }), true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/jobs') {
      return ok(res, { queue: queueSize() }), true;
    }

    const jobMatch = pathname.match(/^\/api\/jobs\/(.+)$/);
    if (req.method === 'GET' && jobMatch) {
      const job = getJob(decodeURIComponent(jobMatch[1]));
      if (!job) return fail(res, 404, 'JOB_NOT_FOUND', '未找到任务作业'), true;
      return ok(res, job), true;
    }

    if (req.method === 'POST' && pathname === '/api/audits/run') {
      const body = await readBody(req);
      const audit = runAudit({ asOf: body.as_of ?? null, requestedBy: body.operator ?? 'demo-user' });
      return send(res, 202, {
        data: { run_id: audit.run_id, as_of: audit.as_of, summary: audit.summary },
        error: null,
        meta: { request_id: `req_${Date.now().toString(36)}` }
      }), true;
    }

    if (req.method === 'GET' && pathname === '/api/audits/latest') {
      const audit = getLatestAudit();
      if (!audit) return ok(res, { run_id: null, findings: [], grouped: [], summary: {} }), true;
      return ok(res, audit), true;
    }

    const auditMatch = pathname.match(/^\/api\/audits\/(.+)$/);
    if (req.method === 'GET' && auditMatch) {
      const audit = getAudit(decodeURIComponent(auditMatch[1]));
      if (!audit) return fail(res, 404, 'AUDIT_NOT_FOUND', '未找到巡检记录'), true;
      return ok(res, audit), true;
    }

    if (req.method === 'GET' && pathname === '/api/reports/compare') {
      return ok(res, getReportCompare()), true;
    }

    if (pathname === '/api/events') {
      return false;
    }

    return fail(res, 404, 'NOT_FOUND', `未知接口：${req.method} ${pathname}`), true;
  } catch (err) {
    console.error('[api] error', err);
    return fail(res, 500, 'INTERNAL_ERROR', String(err.message ?? err).slice(0, 300)), true;
  }
}
