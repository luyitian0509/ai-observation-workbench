import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.DB_PATH = path.join(os.tmpdir(), `wb-idem-${process.pid}-${Date.now()}.db`);
process.env.JOB_DELAY_MS = '5';

const { getDb } = await import('../src/db.mjs');
const { importSeed } = await import('../src/importer.mjs');
const { enqueue, processJob } = await import('../src/jobs.mjs');
const { getOverview, getTaskDetail } = await import('../src/repo.mjs');

const analysisCount = () => getDb().prepare('SELECT COUNT(*) AS c FROM analysis').get().c;
const jobCount = () => getDb().prepare('SELECT COUNT(*) AS c FROM job').get().c;

test('连点 5 次只产生 1 个作业、1 个新版本', async () => {
  importSeed();
  const base = analysisCount();

  const jobs = [];
  for (let i = 0; i < 5; i += 1) {
    jobs.push(enqueue({ taskKey: 'P007|ChatGPT|2026-10-10', action: 'reanalyze' }));
  }
  const jobIds = new Set(jobs.map((j) => j.job.job_id));
  assert.equal(jobIds.size, 1, '同一状态下的重复点击应命中同一作业');
  assert.equal(jobs.filter((j) => j.deduped).length, 4);
  assert.equal(jobCount(), 1);

  const jobId = [...jobIds][0];
  await processJob(jobId);
  await processJob(jobId);
  assert.equal(analysisCount(), base + 1, '重复执行同一作业不应产生第二个版本');

  const detail = getTaskDetail('P007|ChatGPT|2026-10-10');
  const versions = detail.analyses.map((a) => a.result_version).sort((a, b) => b - a);
  assert.equal(versions[0], 3);
  assert.equal(detail.analyses.length, 3, '历史版本必须保留');
  assert.equal(detail.recoveries.length, 1);
});

test('补采缺失任务后变为有效，且同内容不重复入库', async () => {
  const before = getOverview();
  const jobs = enqueue({ taskKey: 'P001|ChatGPT|2026-10-10', action: 'recollect' });
  assert.equal(jobs.deduped, false);
  await processJob(jobs.job.job_id);

  const detail = getTaskDetail('P001|ChatGPT|2026-10-10');
  assert.equal(detail.task.status, 'valid');
  assert.equal(detail.captures.length, 1);
  assert.equal(getOverview().valid, before.valid + 1);

  // 再次补采：内容相同 → 采集不新增，只新增分析版本
  const again = enqueue({ taskKey: 'P001|ChatGPT|2026-10-10', action: 'recollect' });
  await processJob(again.job.job_id);
  const after = getTaskDetail('P001|ChatGPT|2026-10-10');
  assert.equal(after.captures.length, 1, '同内容补采不应重复创建采集记录');
  assert.ok(after.analyses.length >= 2);
});

test('失败可追查：无采集时重试记录失败原因', async () => {
  const jobs = enqueue({ taskKey: 'P001|Gemini|2026-10-10', action: 'retry' });
  const job = await processJob(jobs.job.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.error_code, 'NO_CAPTURE');
  const detail = getTaskDetail('P001|Gemini|2026-10-10');
  assert.equal(detail.attempts[0].state, 'collection_failed');
  assert.equal(detail.recoveries[0].status, 'failed');
});
