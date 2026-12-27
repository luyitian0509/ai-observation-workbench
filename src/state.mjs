import { addDays, nowIso } from './util.mjs';

/** 巡检基准时钟：max(business_date) + 2 天 12:00；历史数据必须用它判超时，否则会全部误判 */
export function computeAsOf(rows = []) {
  const dates = rows.map((r) => r.business_date).filter(Boolean).sort();
  if (dates.length === 0) return nowIso();
  return `${addDays(dates[dates.length - 1], 2)}T12:00`;
}

export const STATUS_META = {
  valid: { label: '有效完成', tone: 'ok', severity: 'none' },
  missing: { label: '缺失任务', tone: 'danger', severity: 'high' },
  collection_failed: { label: '采集失败', tone: 'danger', severity: 'high' },
  stale_queued: { label: '排队卡住', tone: 'warn', severity: 'medium' },
  stale_running: { label: '运行卡住', tone: 'warn', severity: 'medium' },
  analysis_failed: { label: '分析失败', tone: 'danger', severity: 'high' },
  completed_without_result: { label: '完成无结果', tone: 'danger', severity: 'high' },
  schema_error: { label: '结构错误', tone: 'danger', severity: 'high' },
  invalid_evidence: { label: '证据不一致', tone: 'danger', severity: 'high' },
  invalid_citation: { label: '引用不支持', tone: 'danger', severity: 'high' },
  pending: { label: '进行中', tone: 'info', severity: 'low' }
};

const QUEUE_STALE_MS = 2 * 60 * 60 * 1000;
const RUNNING_STALE_MS = 30 * 60 * 1000;

/**
 * 把 task 的归并行映射成一个业务状态。
 * 优先级：有效 > 缺失 > 采集失败 > 卡住 > 分析失败 > 完成无结果 > 结果不可信 > 进行中
 */
export function deriveStatus(row, asOf) {
  if (row.is_valid === 1 || row.is_valid === true) return 'valid';

  const state = row.attempt_state;
  if (!state) return 'missing';

  if (state === 'collection_failed') return 'collection_failed';

  const age = row.queued_at && asOf ? Date.parse(asOf) - Date.parse(row.queued_at) : null;
  if (state === 'queued') {
    return age !== null && age > QUEUE_STALE_MS ? 'stale_queued' : 'pending';
  }
  if (state === 'running') {
    return age !== null && age > RUNNING_STALE_MS ? 'stale_running' : 'pending';
  }
  if (state === 'analysis_failed') return 'analysis_failed';

  if (row.result_id) {
    if (row.validation_status === 'invalid_evidence') return 'invalid_evidence';
    if (row.validation_status === 'invalid_citation') return 'invalid_citation';
    if (row.validation_status === 'schema_error') return 'schema_error';
  }

  if (state === 'completed') return 'completed_without_result';
  return 'pending';
}

export function statusMeta(code) {
  return STATUS_META[code] ?? { label: code, tone: 'info', severity: 'low' };
}
