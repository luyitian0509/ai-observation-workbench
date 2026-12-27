import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.DB_PATH = path.join(os.tmpdir(), `wb-golden-${process.pid}-${Date.now()}.db`);
process.env.JOB_DELAY_MS = '5';

const { getDb } = await import('../src/db.mjs');
const { importSeed } = await import('../src/importer.mjs');
const { getOverview, getTaskDetail, getReportCompare } = await import('../src/repo.mjs');
const { runAudit } = await import('../src/audit.mjs');

const count = (table) => getDb().prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;

test('导入：数据量与幂等', () => {
  const first = importSeed();
  assert.ok(first.total_inserted > 0, '首次导入应有新增');
  assert.equal(count('task'), 144);
  assert.equal(count('attempt'), 140);
  assert.equal(count('capture'), 123);
  assert.equal(count('analysis'), 106);
  assert.equal(count('metric_snapshot'), 36);

  const second = importSeed();
  assert.equal(second.total_inserted, 0, '重复导入不应产生新行');
  assert.equal(count('capture'), 123, '重复导入不能吃掉历史采集');
  assert.equal(second.rejected.length, 0);
});

test('总览：144 应有 / 100 有效 / 44 异常', () => {
  const o = getOverview();
  assert.equal(o.expected, 144);
  assert.equal(o.valid, 100);
  assert.equal(o.anomaly, 44);
  assert.equal(o.completion_rate, 0.6944);
  assert.equal(o.mention_rate, 0.68);
  assert.equal(o.reported.completed, 103);
  assert.equal(o.reported.gap, 3);
});

test('总量口径：按 task_key 归并且以最新版本判定', () => {
  const detail = getTaskDetail('P007|ChatGPT|2026-10-10');
  assert.ok(detail, '应能查到任务');
  assert.equal(detail.attempts.length, 2, '同一任务有两次执行尝试');
  assert.equal(detail.captures.length, 2, '同一任务有两条采集');
  const v1 = detail.analyses.find((a) => a.result_version === 1);
  const v2 = detail.analyses.find((a) => a.result_version === 2);
  assert.equal(v1.validation_status, 'invalid_evidence', 'v1 证据为伪造');
  assert.equal(v2.validation_status, 'ok', 'v2 证据可追溯');
  assert.equal(detail.task.status, 'valid');
});

test('巡检：44 条主因 + 质量类，连续两次一致', () => {
  const first = runAudit();
  const s = first.summary;
  assert.equal(s.primary_findings, 44);
  assert.equal(s.primary_by_rule.MISSING_TASK, 12);
  assert.equal(s.primary_by_rule.COLLECTION_FAILED, 8);
  assert.equal(s.primary_by_rule.STALE_QUEUED, 6);
  assert.equal(s.primary_by_rule.STALE_RUNNING, 6);
  assert.equal(s.primary_by_rule.ANALYSIS_FAILED, 8);
  assert.equal(s.primary_by_rule.COMPLETED_WITHOUT_RESULT, 3);
  assert.equal(s.primary_by_rule.UNSUPPORTED_CITATION, 1);
  assert.equal(s.by_rule.DUPLICATE_ATTEMPT, 8);
  assert.equal(s.by_rule.AGGREGATE_INCONSISTENCY, 5);

  const second = runAudit();
  assert.equal(second.summary.primary_findings, 44);
  assert.deepEqual(second.summary.primary_by_rule, s.primary_by_rule);
});

test('报表核对：5 行与明细不一致', () => {
  const compare = getReportCompare();
  assert.equal(compare.rows.length, 36);
  assert.equal(compare.inconsistent, 5);
  assert.equal(compare.reported_completed_total, 103);
  assert.equal(compare.actual_valid_total, 100);
});

test('修复：重新解析后有效数 101、异常 43，引用类 finding 消失', async () => {
  const { runAction } = await import('../src/actions.mjs');
  const before = getTaskDetail('B002|Gemini|2026-10-10');
  assert.equal(before.task.status, 'invalid_citation');

  const result = await runAction({
    taskKey: 'B002|Gemini|2026-10-10',
    action: 'reanalyze'
  });
  assert.equal(result.validation_status, 'ok');
  assert.equal(result.after.valid_total, 101);
  assert.equal(result.after.anomaly_total, 43);
  assert.equal(result.before.valid_total, 100);

  const detail = getTaskDetail('B002|Gemini|2026-10-10');
  assert.equal(detail.task.status, 'valid');
  assert.ok(detail.recoveries.length >= 1, '应有修复留痕');

  const audit = runAudit();
  assert.equal(audit.summary.primary_findings, 43);
  assert.equal(audit.summary.primary_by_rule.UNSUPPORTED_CITATION ?? 0, 0);
  assert.equal(getOverview().valid, 101);
});
