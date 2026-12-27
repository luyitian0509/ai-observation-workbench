import { normalizeText } from './util.mjs';

export function llmInfo() {
  const mode = (process.env.LLM_MODE ?? 'mock').toLowerCase();
  const ready = Boolean(process.env.LLM_API_KEY && process.env.LLM_BASE_URL);
  return {
    mode,
    effective: mode === 'live' && ready ? 'live' : 'mock',
    live_ready: ready,
    model: process.env.LLM_MODEL ?? (mode === 'live' ? 'unknown' : 'mock-parser-v1')
  };
}

const SENTENCE_SPLIT = /(?<=[。！？；\n])/;
const NEGATIVE = /不推荐|不建议|风险较高|不符合|无法满足/;
const RECOMMEND = /推荐|建议|适合|优选|首选|可以选/;
const VERIFY = /需人工核验|注意|以.{0,6}为准|确认|核对/;

function splitSentences(text) {
  return String(text)
    .split(SENTENCE_SPLIT)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);
}

/** 确定性 Mock 解析：规则可复现，且证据一定取自原文，便于离线演示 */
export function mockAnalyze({ rawAnswer, sourceUrl, assetName, brandName, question }) {
  const raw = String(rawAnswer ?? '');
  const names = [assetName, brandName].filter(Boolean);
  const sentences = splitSentences(raw);
  const mentionSentence = sentences.find((s) => names.some((n) => s.includes(n)));
  const brandMentioned = Boolean(mentionSentence);
  const evidence = mentionSentence ?? sentences[0] ?? raw.slice(0, 40);
  const recommended = brandMentioned && RECOMMEND.test(evidence);
  const sentiment = !brandMentioned
    ? 'not_mentioned'
    : (NEGATIVE.test(evidence) ? 'negative' : 'positive');

  const riskFlags = [];
  if (VERIFY.test(raw)) riskFlags.push('needs_verification');
  if (/未点名|通用采购标准/.test(raw)) riskFlags.push('no_specific_candidate');

  const summary = brandMentioned
    ? `回答提及 ${assetName ?? brandName}，依据为原文中的该句表述；结论仅覆盖单条回答。`
    : `回答未点名 ${assetName ?? brandName}，仅给出通用建议（问题：${question ?? '—'}）。`;

  return {
    summary,
    brand_mentioned: brandMentioned,
    recommended,
    evidence_text: evidence,
    citation_urls: [sourceUrl],
    risk_flags: riskFlags,
    sentiment
  };
}

function stripFence(text) {
  const t = String(text ?? '').trim();
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return m ? m[1].trim() : t;
}

function buildPrompt({ question, rawAnswer, assetName, brandName, sourceUrl, officialDomain }) {
  const system = [
    '你是严谨的 AI 回答分析器。只输出 JSON 对象，不要输出解释或 markdown。',
    '要求：',
    '1) summary 为一句中文摘要；brand_mentioned / recommended 为布尔值；',
    '2) evidence_text 必须从 raw_answer 中逐字摘录一段连续文字，不得改写；',
    '3) citation_urls 只能使用 allowed_citations 中的链接；',
    '4) risk_flags 为字符串数组，可为空。',
    'JSON 结构：{"summary":string,"brand_mentioned":boolean,"recommended":boolean,',
    '"evidence_text":string,"citation_urls":string[],"risk_flags":string[]}'
  ].join('\n');
  const user = JSON.stringify({
    question,
    asset_name: assetName,
    brand_name: brandName,
    raw_answer: rawAnswer,
    allowed_citations: [sourceUrl, officialDomain].filter(Boolean)
  }, null, 2);
  return { system, user };
}

async function liveAnalyze(payload) {
  const base = (process.env.LLM_BASE_URL ?? '').replace(/\/$/, '');
  const key = process.env.LLM_API_KEY;
  const model = process.env.LLM_MODEL ?? 'gpt-4o-mini';
  const timeout = Number(process.env.LLM_TIMEOUT_MS ?? 8000);
  const { system, user } = buildPrompt(payload);

  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ]
    }),
    signal: AbortSignal.timeout(timeout)
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`LLM_HTTP_${res.status}:${text.slice(0, 160)}`);
  }
  const json = await res.json();
  const content = json?.choices?.[0]?.message?.content ?? '';
  const parsed = JSON.parse(stripFence(content));
  return { parsed, model_name: model };
}

/**
 * 分析一条原始回答：live 优先，失败或无密钥时降级 mock，并明确标注模式。
 */
export async function analyzeAnswer(payload, { mode } = {}) {
  const info = llmInfo();
  const preferred = mode ?? info.mode;
  if (preferred === 'live' && info.live_ready) {
    try {
      const { parsed, model_name } = await liveAnalyze(payload);
      return { parsed, model_mode: 'live', model_name, degraded: false, error: null };
    } catch (err) {
      return {
        parsed: mockAnalyze(payload),
        model_mode: 'mock',
        model_name: 'mock-parser-v1 (live 失败降级)',
        degraded: true,
        error: String(err.message ?? err).slice(0, 300)
      };
    }
  }
  return {
    parsed: mockAnalyze(payload),
    model_mode: 'mock',
    model_name: 'mock-parser-v1',
    degraded: false,
    error: null
  };
}

export { normalizeText };
