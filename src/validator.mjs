import { normalizeText, jsonArray, originOf } from './util.mjs';

export const ANALYSIS_FIELDS = [
  'summary', 'brand_mentioned', 'recommended', 'evidence_text', 'citation_urls', 'risk_flags'
];

/**
 * 校验结构化分析结果：结构 → 证据可追溯 → 引用来源匹配。
 * 永不信任模型输出，任何一项不过都落库为可追查的状态。
 */
export function validateAnalysis({ parsed, rawAnswer, sourceUrl, officialDomain, entityNames = [] }) {
  const issues = [];
  const riskFlags = new Set(jsonArray(parsed?.risk_flags).map(String));

  // 1) 结构校验
  if (!parsed || typeof parsed !== 'object') {
    return { status: 'schema_error', issues: ['NOT_AN_OBJECT'], riskFlags: [...riskFlags] };
  }
  if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) issues.push('SUMMARY_MISSING');
  if (typeof parsed.brand_mentioned !== 'boolean' && ![0, 1].includes(parsed.brand_mentioned)) {
    issues.push('BRAND_MENTIONED_INVALID');
  }
  if (typeof parsed.recommended !== 'boolean' && ![0, 1].includes(parsed.recommended)) {
    issues.push('RECOMMENDED_INVALID');
  }
  if (typeof parsed.evidence_text !== 'string' || !parsed.evidence_text.trim()) {
    issues.push('EVIDENCE_MISSING');
  }
  if (!Array.isArray(parsed.citation_urls)) issues.push('CITATION_INVALID');
  if (!Array.isArray(parsed.risk_flags)) issues.push('RISK_FLAGS_INVALID');

  if (issues.length > 0) {
    return { status: 'schema_error', issues, riskFlags: [...riskFlags] };
  }

  // 2) 证据必须能在本条原始回答中找到（归一化空白后做子串比对）
  const haystack = normalizeText(rawAnswer);
  const evidence = normalizeText(parsed.evidence_text);
  if (!haystack.includes(evidence)) {
    issues.push('EVIDENCE_NOT_SUBSTRING');
  }

  // 3) 引用只能是本次采集来源或该资产官方域名，不允许模型凭空补出新来源
  const allowedOrigins = new Set();
  const allowedUrls = new Set();
  if (sourceUrl) {
    allowedUrls.add(sourceUrl);
    const o = originOf(sourceUrl);
    if (o) allowedOrigins.add(o);
  }
  if (officialDomain) {
    const o = originOf(officialDomain);
    if (o) allowedOrigins.add(o);
  }
  const citations = parsed.citation_urls.map(String).filter(Boolean);
  const badCitations = citations.filter((url) => {
    if (allowedUrls.has(url)) return false;
    const o = originOf(url);
    return !(o && allowedOrigins.has(o));
  });
  if (badCitations.length > 0) {
    issues.push('CITATION_NOT_ALLOWED');
  }

  // 4) 软性问题：只加风险标记，不直接判无效
  const mentioned = parsed.brand_mentioned === true || parsed.brand_mentioned === 1;
  if (mentioned && citations.length === 0) {
    issues.push('MISSING_CITATION');
    riskFlags.add('missing_citation');
  }
  if (mentioned) {
    const evidenceNorm = evidence.toLowerCase();
    const hit = entityNames.some((n) => n && evidenceNorm.includes(String(n).toLowerCase()));
    if (!hit) {
      issues.push('CLAIM_CONFLICT');
      riskFlags.add('claim_conflict');
    }
  }

  const hardFail = issues.some((i) =>
    ['EVIDENCE_NOT_SUBSTRING', 'CITATION_NOT_ALLOWED'].includes(i));

  let status = 'ok';
  if (issues.includes('EVIDENCE_NOT_SUBSTRING')) status = 'invalid_evidence';
  else if (issues.includes('CITATION_NOT_ALLOWED')) status = 'invalid_citation';
  else if (hardFail) status = 'schema_error';

  return { status, issues, riskFlags: [...riskFlags] };
}
