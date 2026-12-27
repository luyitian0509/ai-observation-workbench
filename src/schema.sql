-- AI 数据采集与分析工作台 · 数据库结构（SQLite）
-- 设计要点：业务唯一键 task_key 贯穿全部表；执行尝试/采集/分析均为多对一，不能按行数统计完成量。

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS connector (
  connector_id   TEXT PRIMARY KEY,
  platform       TEXT NOT NULL,
  connector_type TEXT,
  collection_mode TEXT,
  endpoint       TEXT,
  auth_mode      TEXT,
  rate_limit_per_minute INTEGER,
  enabled        INTEGER DEFAULT 1,
  note           TEXT
);

CREATE TABLE IF NOT EXISTS asset (
  asset_id        TEXT PRIMARY KEY,
  asset_type      TEXT NOT NULL,
  asset_name      TEXT NOT NULL,
  brand_id        TEXT NOT NULL,
  brand_name      TEXT NOT NULL,
  industry        TEXT,
  official_domain TEXT,
  reference_claim TEXT,
  active          INTEGER DEFAULT 1,
  tenant_id       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS intent (
  intent_id   TEXT PRIMARY KEY,
  asset_id    TEXT NOT NULL,
  intent_type TEXT,
  question    TEXT NOT NULL,
  scenario    TEXT,
  language    TEXT
);

-- 应有任务：业务唯一键 (asset_id, platform, business_date)
CREATE TABLE IF NOT EXISTS task (
  task_key       TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  asset_id       TEXT NOT NULL,
  brand_id       TEXT NOT NULL,
  intent_id      TEXT NOT NULL,
  platform       TEXT NOT NULL,
  business_date  TEXT NOT NULL,
  question       TEXT NOT NULL,
  analysis_due_at TEXT NOT NULL,
  priority       TEXT DEFAULT 'normal'
);

-- 执行尝试：attempt_id 是执行主键，不是任务主键
CREATE TABLE IF NOT EXISTS attempt (
  attempt_id  TEXT PRIMARY KEY,
  task_key    TEXT NOT NULL,
  attempt_no  INTEGER NOT NULL,
  state       TEXT NOT NULL,
  queued_at   TEXT NOT NULL,
  finished_at TEXT,
  retry_count INTEGER DEFAULT 0,
  error_code  TEXT,
  worker_id   TEXT,
  source_mode TEXT,
  UNIQUE (task_key, attempt_no)
);

-- 原始回答：seed 数据按 capture_id 唯一；运行时补采另用内容哈希去重（见 is_runtime 部分唯一索引）
CREATE TABLE IF NOT EXISTS capture (
  capture_id   TEXT PRIMARY KEY,
  task_key     TEXT NOT NULL,
  asset_id     TEXT,
  platform     TEXT,
  intent_id    TEXT,
  question     TEXT,
  raw_answer   TEXT NOT NULL,
  source_url   TEXT NOT NULL,
  source_kind  TEXT,
  captured_at  TEXT NOT NULL,
  http_status  INTEGER,
  payload_valid INTEGER DEFAULT 1,
  content_hash TEXT,
  is_runtime   INTEGER DEFAULT 0,
  origin       TEXT DEFAULT 'seed'
);

-- 分析结果：版本化，永不覆盖历史
CREATE TABLE IF NOT EXISTS analysis (
  result_id     TEXT PRIMARY KEY,
  task_key      TEXT NOT NULL,
  capture_id    TEXT NOT NULL,
  result_version INTEGER NOT NULL,
  model_mode    TEXT NOT NULL,
  model_name    TEXT,
  summary       TEXT,
  brand_mentioned INTEGER,
  recommended   INTEGER,
  sentiment     TEXT,
  evidence_text TEXT,
  citation_urls TEXT,
  risk_flags    TEXT,
  validation_status TEXT NOT NULL DEFAULT 'ok',
  validation_issues TEXT,
  error_message TEXT,
  analyzed_at   TEXT NOT NULL,
  UNIQUE (task_key, capture_id, result_version)
);

-- 异步任务队列：入口唯一键保证重复点击不产生重复业务结果
CREATE TABLE IF NOT EXISTS job (
  job_id     TEXT PRIMARY KEY,
  task_key   TEXT NOT NULL,
  job_type   TEXT NOT NULL,
  idem_key   TEXT NOT NULL,
  status     TEXT NOT NULL,
  attempts   INTEGER DEFAULT 1,
  locked_by  TEXT,
  lease_until TEXT,
  error_code TEXT,
  payload_json TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (task_key, job_type, idem_key)
);

CREATE TABLE IF NOT EXISTS audit_run (
  run_id     TEXT PRIMARY KEY,
  as_of      TEXT NOT NULL,
  rules_version TEXT,
  status     TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  summary_json TEXT
);

CREATE TABLE IF NOT EXISTS audit_finding (
  finding_id TEXT PRIMARY KEY,
  run_id     TEXT NOT NULL,
  task_key   TEXT,
  rule_code  TEXT NOT NULL,
  severity   TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS recovery_action (
  action_id  TEXT PRIMARY KEY,
  task_key   TEXT NOT NULL,
  run_id     TEXT,
  action_type TEXT NOT NULL,
  status     TEXT NOT NULL,
  before_state_json TEXT,
  after_state_json  TEXT,
  operator   TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  message    TEXT
);

CREATE TABLE IF NOT EXISTS metric_snapshot (
  brand_id   TEXT NOT NULL,
  platform   TEXT NOT NULL,
  business_date TEXT NOT NULL,
  expected_tasks INTEGER,
  reported_completed INTEGER,
  reported_mention_rate REAL,
  generated_at TEXT,
  PRIMARY KEY (brand_id, platform, business_date)
);

CREATE TABLE IF NOT EXISTS recovery_fixture (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_key   TEXT NOT NULL,
  recovery_mode TEXT,
  raw_answer TEXT NOT NULL,
  source_url TEXT NOT NULL,
  expected_mentioned INTEGER,
  notes      TEXT
);

CREATE TABLE IF NOT EXISTS import_batch (
  batch_id   TEXT PRIMARY KEY,
  source     TEXT,
  imported_at TEXT,
  counts_json TEXT,
  rejected_json TEXT
);

CREATE INDEX IF NOT EXISTS ix_task_filter ON task (tenant_id, brand_id, platform, business_date);
CREATE INDEX IF NOT EXISTS ix_attempt_task ON attempt (task_key, attempt_no DESC);
CREATE INDEX IF NOT EXISTS ix_capture_task ON capture (task_key, captured_at DESC);
CREATE INDEX IF NOT EXISTS ix_analysis_task ON analysis (task_key, result_version DESC);
CREATE INDEX IF NOT EXISTS ix_job_status ON job (status, created_at);
CREATE INDEX IF NOT EXISTS ix_finding_run ON audit_finding (run_id, rule_code);

-- 仅对“运行时补采”做内容去重，避免影响 seed 数据中同文多采的历史事实
CREATE UNIQUE INDEX IF NOT EXISTS ux_capture_runtime_dedupe
  ON capture (task_key, content_hash) WHERE is_runtime = 1;

-- 任务状态归并视图：最新一次执行 + 最新一条采集 + 最新版本分析
DROP VIEW IF EXISTS v_task_state;
CREATE VIEW v_task_state AS
WITH la AS (
  SELECT * FROM (
    SELECT a.*, ROW_NUMBER() OVER (PARTITION BY task_key ORDER BY attempt_no DESC) AS rn
    FROM attempt a
  ) WHERE rn = 1
),
lc AS (
  SELECT * FROM (
    SELECT c.*, ROW_NUMBER() OVER (PARTITION BY task_key ORDER BY captured_at DESC, capture_id DESC) AS rn
    FROM capture c WHERE c.payload_valid = 1 AND (c.http_status IS NULL OR c.http_status = 200)
  ) WHERE rn = 1
),
lr AS (
  SELECT * FROM (
    SELECT r.*, ROW_NUMBER() OVER (PARTITION BY task_key ORDER BY result_version DESC) AS rn
    FROM analysis r
  ) WHERE rn = 1
)
SELECT
  t.task_key, t.tenant_id, t.asset_id, t.brand_id, t.intent_id, t.platform,
  t.business_date, t.question, t.analysis_due_at, t.priority,
  la.attempt_id, la.attempt_no, la.state AS attempt_state, la.error_code,
  la.queued_at, la.finished_at,
  (SELECT COUNT(*) FROM attempt x WHERE x.task_key = t.task_key) AS attempt_count,
  lc.capture_id AS latest_capture_id, lc.captured_at, lc.source_url, lc.raw_answer,
  lr.result_id, lr.result_version, lr.model_mode, lr.validation_status,
  lr.brand_mentioned, lr.recommended, lr.sentiment, lr.evidence_text,
  lr.citation_urls, lr.risk_flags, lr.analyzed_at,
  CASE
    WHEN lr.result_id IS NOT NULL AND lr.validation_status = 'ok'
         AND ac.raw_answer IS NOT NULL THEN 1
    ELSE 0
  END AS is_valid
FROM task t
LEFT JOIN la ON la.task_key = t.task_key
LEFT JOIN lc ON lc.task_key = t.task_key
LEFT JOIN lr ON lr.task_key = t.task_key
LEFT JOIN capture ac ON ac.capture_id = lr.capture_id;
