import fs from 'node:fs';
import path from 'node:path';
import { getDb, ROOT_DIR, tx } from './db.mjs';
import { newId, nowIso, toBoolInt, toInt, normalizeText, sha256, jsonArray } from './util.mjs';
import { validateAnalysis } from './validator.mjs';

// 数据包由题目提供，放在工程根目录；DB 单独落在 data/ 下
const SEED_FILE = process.env.SEED_FILE
  ? path.resolve(process.env.SEED_FILE)
  : path.join(ROOT_DIR, 'seed_all.json');

function loadSeed() {
  if (!fs.existsSync(SEED_FILE)) {
    throw new Error(`未找到数据包：${SEED_FILE}`);
  }
  return JSON.parse(fs.readFileSync(SEED_FILE, 'utf8'));
}

function pushReject(rejected, collection, id, reason) {
  if (rejected.length < 200) rejected.push({ collection, id, reason });
}

/**
 * 一键导入 seed_all.json：
 * 结构 → 引用完整性 → 类型转换 → 重复丢弃（幂等），全过程在单个事务里。
 */
export function importSeed({ source = 'seed_all.json' } = {}) {
  const seed = loadSeed();
  const db = getDb();
  const batchId = newId('IMP');
  const rejected = [];
  const counts = {};
  const bump = (key, field) => {
    counts[key] ??= { inserted: 0, skipped: 0 };
    counts[key][field] += 1;
  };

  const assets = seed.assets ?? [];
  const intents = seed.intents ?? [];
  const tasks = seed.expected_tasks ?? [];
  const attempts = seed.task_attempts ?? [];
  const captures = seed.collection_records ?? [];
  const analyses = seed.analysis_results ?? [];
  const snapshots = seed.metric_snapshots ?? [];
  const fixtures = seed.recovery_fixtures ?? [];
  const connectors = seed.connectors ?? [];

  const assetMap = new Map(assets.map((a) => [a.asset_id, a]));
  const intentMap = new Map(intents.map((i) => [i.intent_id, i]));
  const taskKeys = new Set(tasks.map((t) => t.task_key));
  const captureMap = new Map(captures.map((c) => [c.capture_id, c]));

  const inserted = {};

  tx((conn) => {
    // 1) connectors
    const insConnector = conn.prepare(`
      INSERT INTO connector (connector_id, platform, connector_type, collection_mode, endpoint,
        auth_mode, rate_limit_per_minute, enabled, note)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(connector_id) DO NOTHING`);
    for (const c of connectors) {
      if (!c.connector_id || !c.platform) {
        pushReject(rejected, 'connectors', c.connector_id, '缺少 connector_id/platform');
        continue;
      }
      const r = insConnector.run(
        c.connector_id, c.platform, c.connector_type ?? null, c.collection_mode ?? null,
        c.endpoint ?? null, c.auth_mode ?? null, toInt(c.rate_limit_per_minute, null),
        toBoolInt(c.enabled) ?? 1, c.note ?? null
      );
      bump('connectors', r.changes ? 'inserted' : 'skipped');
    }

    // 2) assets
    const insAsset = conn.prepare(`
      INSERT INTO asset (asset_id, asset_type, asset_name, brand_id, brand_name, industry,
        official_domain, reference_claim, active, tenant_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(asset_id) DO NOTHING`);
    for (const a of assets) {
      if (!a.asset_id || !a.asset_name || !a.brand_id || !a.tenant_id) {
        pushReject(rejected, 'assets', a.asset_id, '缺少 asset_id/asset_name/brand_id/tenant_id');
        continue;
      }
      const r = insAsset.run(
        a.asset_id, a.asset_type ?? 'product', a.asset_name, a.brand_id, a.brand_name ?? a.brand_id,
        a.industry ?? null, a.official_domain ?? null, a.reference_claim ?? null,
        toBoolInt(a.active) ?? 1, a.tenant_id
      );
      bump('assets', r.changes ? 'inserted' : 'skipped');
    }

    // 3) intents
    const insIntent = conn.prepare(`
      INSERT INTO intent (intent_id, asset_id, intent_type, question, scenario, language)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(intent_id) DO NOTHING`);
    for (const i of intents) {
      if (!i.intent_id || !i.asset_id || !i.question) {
        pushReject(rejected, 'intents', i.intent_id, '缺少 intent_id/asset_id/question');
        continue;
      }
      if (!assetMap.has(i.asset_id)) {
        pushReject(rejected, 'intents', i.intent_id, `asset_id 不存在：${i.asset_id}`);
        continue;
      }
      const r = insIntent.run(
        i.intent_id, i.asset_id, i.intent_type ?? null, i.question,
        i.scenario ?? null, i.language ?? 'zh-CN'
      );
      bump('intents', r.changes ? 'inserted' : 'skipped');
    }

    // 4) expected tasks
    const insTask = conn.prepare(`
      INSERT INTO task (task_key, tenant_id, asset_id, brand_id, intent_id, platform,
        business_date, question, analysis_due_at, priority)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(task_key) DO NOTHING`);
    for (const t of tasks) {
      const expectedKey = `${t.asset_id}|${t.platform}|${t.business_date}`;
      if (!t.asset_id || !t.platform || !t.business_date || !t.intent_id) {
        pushReject(rejected, 'expected_tasks', t.task_key, '缺少业务键字段');
        continue;
      }
      if (t.task_key && t.task_key !== expectedKey) {
        pushReject(rejected, 'expected_tasks', t.task_key, `task_key 与业务键不一致：${expectedKey}`);
        continue;
      }
      const asset = assetMap.get(t.asset_id);
      if (!asset) {
        pushReject(rejected, 'expected_tasks', t.task_key, `asset_id 不存在：${t.asset_id}`);
        continue;
      }
      if (!intentMap.has(t.intent_id)) {
        pushReject(rejected, 'expected_tasks', t.task_key, `intent_id 不存在：${t.intent_id}`);
        continue;
      }
      if (t.brand_id && t.brand_id !== asset.brand_id) {
        pushReject(rejected, 'expected_tasks', t.task_key, 'brand_id 与资产不一致');
        continue;
      }
      if (t.tenant_id && t.tenant_id !== asset.tenant_id) {
        pushReject(rejected, 'expected_tasks', t.task_key, 'tenant_id 与资产不一致');
        continue;
      }
      const intent = intentMap.get(t.intent_id);
      const r = insTask.run(
        expectedKey, t.tenant_id ?? asset.tenant_id, t.asset_id, asset.brand_id, t.intent_id,
        t.platform, t.business_date, t.question ?? intent?.question ?? '',
        t.analysis_due_at ?? null, t.priority ?? 'normal'
      );
      bump('expected_tasks', r.changes ? 'inserted' : 'skipped');
    }

    // 5) attempts（同一 task_key 可以多条；attempt 不是任务主键）
    const insAttempt = conn.prepare(`
      INSERT INTO attempt (attempt_id, task_key, attempt_no, state, queued_at, finished_at,
        retry_count, error_code, worker_id, source_mode)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(attempt_id) DO NOTHING`);
    for (const a of attempts) {
      if (!a.attempt_id || !a.task_key) {
        pushReject(rejected, 'task_attempts', a.attempt_id, '缺少 attempt_id/task_key');
        continue;
      }
      if (!taskKeys.has(a.task_key)) {
        pushReject(rejected, 'task_attempts', a.attempt_id, `task_key 不在应有任务内：${a.task_key}`);
        continue;
      }
      const r = insAttempt.run(
        a.attempt_id, a.task_key, toInt(a.attempt_no, 1), a.state ?? 'queued',
        a.queued_at ?? nowIso(), a.finished_at || null, toInt(a.retry_count, 0),
        a.error_code || null, a.worker_id || null, a.source_mode || null
      );
      bump('task_attempts', r.changes ? 'inserted' : 'skipped');
    }

    // 6) captures（按 capture_id 去重；内容哈希只用于运行时补采）
    const insCapture = conn.prepare(`
      INSERT INTO capture (capture_id, task_key, asset_id, platform, intent_id, question,
        raw_answer, source_url, source_kind, captured_at, http_status, payload_valid,
        content_hash, is_runtime, origin)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,'seed')
      ON CONFLICT(capture_id) DO NOTHING`);
    for (const c of captures) {
      if (!c.capture_id || !c.task_key || !c.raw_answer || !c.source_url) {
        pushReject(rejected, 'collection_records', c.capture_id, '缺少 capture_id/task_key/raw_answer/source_url');
        continue;
      }
      if (!taskKeys.has(c.task_key)) {
        pushReject(rejected, 'collection_records', c.capture_id, `task_key 不在应有任务内：${c.task_key}`);
        continue;
      }
      const r = insCapture.run(
        c.capture_id, c.task_key, c.asset_id ?? null, c.platform ?? null, c.intent_id ?? null,
        c.question ?? null, c.raw_answer, c.source_url, c.source_kind ?? null,
        c.captured_at ?? nowIso(), toInt(c.http_status, 200),
        toBoolInt(c.payload_valid) ?? 1, sha256(normalizeText(c.raw_answer))
      );
      bump('collection_records', r.changes ? 'inserted' : 'skipped');
    }

    // 7) analyses（导入时即做证据/引用校验，结果留痕）
    const insAnalysis = conn.prepare(`
      INSERT INTO analysis (result_id, task_key, capture_id, result_version, model_mode, model_name,
        summary, brand_mentioned, recommended, sentiment, evidence_text, citation_urls,
        risk_flags, validation_status, validation_issues, error_message, analyzed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)
      ON CONFLICT(result_id) DO NOTHING`);
    for (const a of analyses) {
      if (!a.result_id || !a.task_key || !a.capture_id) {
        pushReject(rejected, 'analysis_results', a.result_id, '缺少 result_id/task_key/capture_id');
        continue;
      }
      const cap = captureMap.get(a.capture_id);
      if (!taskKeys.has(a.task_key)) {
        pushReject(rejected, 'analysis_results', a.result_id, `task_key 不在应有任务内：${a.task_key}`);
        continue;
      }
      if (!cap) {
        pushReject(rejected, 'analysis_results', a.result_id, `capture_id 不存在：${a.capture_id}`);
        continue;
      }
      if (cap.task_key !== a.task_key) {
        pushReject(rejected, 'analysis_results', a.result_id, 'capture 与 task_key 不对应');
        continue;
      }
      const asset = assetMap.get(cap.asset_id ?? '');
      const entityNames = [asset?.asset_name, asset?.brand_name, cap.asset_id].filter(Boolean);
      const validation = validateAnalysis({
        parsed: a,
        rawAnswer: cap.raw_answer,
        sourceUrl: cap.source_url,
        officialDomain: asset?.official_domain,
        entityNames
      });
      const r = insAnalysis.run(
        a.result_id, a.task_key, a.capture_id, toInt(a.result_version, 1),
        a.model_mode ?? 'seed_mock', a.model_name ?? null, a.summary ?? null,
        toBoolInt(a.brand_mentioned) ?? 0, toBoolInt(a.recommended) ?? 0, a.sentiment ?? null,
        a.evidence_text ?? null, JSON.stringify(jsonArray(a.citation_urls)),
        JSON.stringify(validation.riskFlags), validation.status,
        JSON.stringify(validation.issues), a.analyzed_at ?? nowIso()
      );
      bump('analysis_results', r.changes ? 'inserted' : 'skipped');
    }

    // 8) metric snapshots（原样入库，作为“报表口径”，不修正历史）
    const insSnapshot = conn.prepare(`
      INSERT INTO metric_snapshot (brand_id, platform, business_date, expected_tasks,
        reported_completed, reported_mention_rate, generated_at)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(brand_id, platform, business_date) DO NOTHING`);
    for (const s of snapshots) {
      if (!s.brand_id || !s.platform || !s.business_date) {
        pushReject(rejected, 'metric_snapshots', `${s.brand_id}/${s.platform}/${s.business_date}`, '缺少分组键');
        continue;
      }
      const r = insSnapshot.run(
        s.brand_id, s.platform, s.business_date, toInt(s.expected_tasks, null),
        toInt(s.reported_completed, null),
        s.reported_mention_rate === '' || s.reported_mention_rate === undefined || s.reported_mention_rate === null
          ? null
          : Number(s.reported_mention_rate),
        s.generated_at ?? null
      );
      bump('metric_snapshots', r.changes ? 'inserted' : 'skipped');
    }

    // 9) recovery fixtures（仅用于模拟补采，不是真实平台数据）
    const insFixture = conn.prepare(`
      INSERT INTO recovery_fixture (task_key, recovery_mode, raw_answer, source_url, expected_mentioned, notes)
      VALUES (?,?,?,?,?,?)`);
    const fixtureCount = conn.prepare('SELECT COUNT(*) AS c FROM recovery_fixture').get().c;
    if (fixtureCount === 0) {
      for (const f of fixtures) {
        if (!f.task_key || !f.raw_answer || !f.source_url) {
          pushReject(rejected, 'recovery_fixtures', f.task_key, '缺少 task_key/raw_answer/source_url');
          continue;
        }
        insFixture.run(
          f.task_key, f.recovery_mode ?? 'simulated_recollection', f.raw_answer, f.source_url,
          toBoolInt(f.expected_mentioned), f.notes ?? null
        );
        bump('recovery_fixtures', 'inserted');
      }
    } else {
      counts.recovery_fixtures = { inserted: 0, skipped: fixtures.length };
    }

    conn.prepare(`
      INSERT INTO import_batch (batch_id, source, imported_at, counts_json, rejected_json)
      VALUES (?,?,?,?,?)`).run(
      batchId, source, nowIso(), JSON.stringify(counts), JSON.stringify(rejected)
    );
  });

  const totalInserted = Object.values(counts).reduce((s, c) => s + c.inserted, 0);
  inserted.total = totalInserted;

  return {
    batch_id: batchId,
    source,
    counts,
    rejected,
    total_inserted: totalInserted,
    idempotent: totalInserted === 0
  };
}

/** 单独导出一条补采用例，供测试或调试使用 */
export function importFixtures() {
  const seed = loadSeed();
  return (seed.recovery_fixtures ?? []).length;
}
