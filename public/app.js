/* AI 数据采集与分析工作台 · 前端（无构建依赖，直接由后端托管） */

const state = {
  meta: null,
  filters: { brand_id: '', asset_id: '', platform: '', date: '' },
  taskFilters: { status: '', brand_id: '', platform: '', date: '', q: '', page: 1 },
  detailTab: 'answer',
  versionId: null,
  ruleFilter: '',
  autoAudit: false,
  rendering: false
};

const RULE_LABEL = {
  MISSING_TASK: '缺失任务',
  COLLECTION_FAILED: '采集失败',
  STALE_QUEUED: '排队卡住',
  STALE_RUNNING: '运行卡住',
  ANALYSIS_FAILED: '分析失败',
  COMPLETED_WITHOUT_RESULT: '完成但无结果',
  INVALID_EVIDENCE: '证据不可追溯',
  UNSUPPORTED_CITATION: '引用来源不支持',
  SCHEMA_ERROR: '结构错误',
  DUPLICATE_ATTEMPT: '重复执行',
  AGGREGATE_INCONSISTENCY: '报表与明细不一致',
  MISSING_CITATION: '缺少引用'
};

const RULE_ACTION_LABEL = { recollect: '补采', retry: '重试', reanalyze: '重新解析' };

const TASK_STATUS_OPTIONS = [
  ['', '全部'],
  ['valid', '有效'],
  ['anomaly', '异常'],
  ['missing', '缺失'],
  ['collection_failed', '采集失败'],
  ['analysis_failed', '分析失败'],
  ['stale', '卡住'],
  ['completed_without_result', '完成无结果'],
  ['untrusted', '结果不可信'],
  ['duplicate', '重复执行']
];

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

const pct = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`);
const num = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('zh-CN'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function statusChip(tone, label) {
  return `<span class="chip chip-${esc(tone)}">${esc(label)}</span>`;
}

function taskChip(t) {
  return statusChip(t.status_tone, t.status_label);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options
  });
  let json = {};
  try { json = await res.json(); } catch { /* ignore */ }
  if (!res.ok || json.error) {
    const message = json?.error?.message ?? `请求失败（${res.status}）`;
    throw new Error(message);
  }
  return json.data;
}

function toast(message, kind = '') {
  const wrap = $('#toast-wrap');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function qs(filters) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) {
    if (v !== '' && v !== null && v !== undefined) params.set(k, v);
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, '');
  const parts = raw.split('/').filter(Boolean);
  if (parts[0] === 'tasks' && parts[1]) {
    return { name: 'task', key: decodeURIComponent(parts.slice(1).join('/')) };
  }
  if (parts[0] === 'tasks') return { name: 'tasks' };
  if (parts[0] === 'audit') return { name: 'audit' };
  return { name: 'overview' };
}

function setNav(route) {
  $$('#nav a').forEach((a) => {
    const nav = a.dataset.nav;
    const active = (route.name === 'task' && nav === 'tasks') || nav === route.name;
    a.classList.toggle('active', active);
  });
}

/* ---------------- 顶部操作 ---------------- */

function updateChrome() {
  const meta = state.meta;
  if (!meta) return;
  const badge = $('#data-badge');
  if (meta.counts.expected > 0) {
    badge.textContent = `已加载 ${num(meta.counts.expected)} 条应有任务`;
    badge.className = 'badge badge-ok';
  } else {
    badge.textContent = '暂无数据';
    badge.className = 'badge badge-neutral';
  }
  const llm = $('#llm-badge');
  if (meta.llm_mode === 'live' && meta.llm_live_ready) {
    llm.textContent = 'LIVE';
    llm.className = 'badge badge-live';
    llm.title = 'Live 模型已配置';
  } else {
    llm.textContent = meta.llm_mode === 'live' ? 'MOCK（Live 未配置）' : 'MOCK';
    llm.className = 'badge';
    llm.title = 'Mock 模式：规则解析，可离线复现';
  }
}

async function refreshMeta() {
  state.meta = await api('/api/meta');
  updateChrome();
}

function bindChrome() {
  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest('#t-q')) state.focusQ = false;
  });

  $('#btn-import').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>导入中';
    try {
      const result = await api('/api/admin/import', { method: 'POST', body: '{}' });
      if (result.total_inserted === 0) {
        toast(`数据已存在，本次无新增（幂等）· 批次 ${result.batch_id}`);
      } else {
        toast(`导入完成：新增 ${result.total_inserted} 行`, 'ok');
      }
      await refreshMeta();
      await render();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '加载测试数据';
    }
  });

  $('#btn-reset').addEventListener('click', async (e) => {
    if (!confirm('将清空数据库并重新导入种子数据，确定继续？')) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const result = await api('/api/admin/reset', { method: 'POST', body: '{}' });
      toast(`已重置：新增 ${result.import.total_inserted} 行，巡检主因异常 ${result.audit.primary_findings} 条`, 'ok');
      await refreshMeta();
      await render();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });
}

/* ---------------- 通用筛选器 ---------------- */

function brandOptions(selected) {
  const brands = state.meta?.brands ?? [];
  return ['<option value="">全部品牌</option>']
    .concat(brands.map((b) => `<option value="${esc(b.brand_id)}" ${b.brand_id === selected ? 'selected' : ''}>${esc(b.brand_name)}</option>`))
    .join('');
}

function assetOptions(brandId, selected) {
  const assets = (state.meta?.assets ?? []).filter((a) => !brandId || a.brand_id === brandId);
  return ['<option value="">全部资产</option>']
    .concat(assets.map((a) => `<option value="${esc(a.asset_id)}" ${a.asset_id === selected ? 'selected' : ''}>${esc(a.asset_id)} ${esc(a.asset_name)}</option>`))
    .join('');
}

function platformOptions(selected) {
  const platforms = state.meta?.platforms ?? [];
  return ['<option value="">全部平台</option>']
    .concat(platforms.map((p) => `<option value="${esc(p)}" ${p === selected ? 'selected' : ''}>${esc(p)}</option>`))
    .join('');
}

function dateOptions(selected) {
  const dates = state.meta?.dates ?? [];
  return ['<option value="">全部日期</option>']
    .concat(dates.map((d) => `<option value="${esc(d)}" ${d === selected ? 'selected' : ''}>${esc(d)}</option>`))
    .join('');
}

/* ---------------- 总览 ---------------- */

async function renderOverview(app) {
  const f = state.filters;
  const overview = await api(`/api/overview${qs(f)}`);

  const bars = (row) => {
    const width = row.expected ? Math.round((row.valid / row.expected) * 100) : 0;
    const cls = width >= 90 ? '' : (width >= 60 ? 'warn' : 'danger');
    return `<div class="bar-track"><div class="bar-fill ${cls}" style="width:${width}%"></div></div>`;
  };

  app.innerHTML = `
    <div class="page-head">
      <div>
        <h1>监测总览</h1>
        <p>口径：应有任务 = 12 资产 × 3 平台 × 4 业务日；有效完成 = 采集存在 且 最新版本分析通过证据/引用校验。</p>
      </div>
      <div class="head-actions">
        <a class="btn" href="#/audit">去巡检</a>
      </div>
    </div>

    <div class="filters">
      <label>品牌 ${`<select id="f-brand">${brandOptions(f.brand_id)}</select>`}</label>
      <label>资产 <select id="f-asset">${assetOptions(f.brand_id, f.asset_id)}</select></label>
      <label>平台 <select id="f-platform">${platformOptions(f.platform)}</select></label>
      <label>日期 <select id="f-date">${dateOptions(f.date)}</select></label>
      <span class="spacer"></span>
      <span class="hint">巡检基准时间 ${esc(overview.as_of)}</span>
    </div>

    <div class="kpi-grid">
      <div class="kpi">
        <div class="label">应有任务</div>
        <div class="value">${num(overview.expected)}</div>
        <div class="sub">业务唯一键 asset_id|platform|business_date</div>
      </div>
      <div class="kpi kpi-ok">
        <div class="label">有效完成</div>
        <div class="value">${num(overview.valid)}</div>
        <div class="sub">完成率 ${pct(overview.completion_rate)}</div>
      </div>
      <div class="kpi kpi-danger">
        <div class="label">异常任务</div>
        <div class="value">${num(overview.anomaly)}</div>
        <div class="sub">缺失 / 失败 / 卡住 / 结果不可信</div>
      </div>
      <div class="kpi kpi-accent">
        <div class="label">提及率</div>
        <div class="value">${pct(overview.mention_rate)}</div>
        <div class="sub">有效结果中 brand_mentioned=true：${num(overview.mentioned)} 条</div>
      </div>
    </div>

    <div class="callout">
      <div>
        报表快照声称完成 <strong>${num(overview.reported.completed)}</strong> 条，
        按明细重算为 <strong>${num(overview.valid)}</strong> 条，
        差额 <strong>${overview.reported.gap > 0 ? '+' : ''}${num(overview.reported.gap)}</strong>。
        系统以明细为准，并把差异作为巡检发现暴露出来。
      </div>
      <a class="btn btn-sm" href="#/audit">查看报表核对</a>
    </div>

    <div class="grid-2">
      <div class="panel">
        <div class="panel-head"><h2>按业务日</h2><span class="hint">T 采集 → T+1 分析 → T+2 12:00 交付</span></div>
        <div class="panel-body tight">
          <table>
            <thead><tr><th>业务日</th><th class="num">应有</th><th class="num">有效</th><th class="num">完成率</th><th class="num">提及率</th><th style="width:120px">完成度</th></tr></thead>
            <tbody>
              ${overview.by_date.map((r) => `
                <tr>
                  <td class="mono">${esc(r.key)}</td>
                  <td class="num">${num(r.expected)}</td>
                  <td class="num">${num(r.valid)}</td>
                  <td class="num">${pct(r.completion_rate)}</td>
                  <td class="num">${pct(r.mention_rate)}</td>
                  <td>${bars(r)}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><h2>按 AI 平台</h2><span class="hint">平台仅为维度标签（模拟数据）</span></div>
        <div class="panel-body tight">
          <table>
            <thead><tr><th>平台</th><th class="num">应有</th><th class="num">有效</th><th class="num">完成率</th><th class="num">提及率</th><th style="width:120px">完成度</th></tr></thead>
            <tbody>
              ${overview.by_platform.map((r) => `
                <tr>
                  <td>${esc(r.key)}</td>
                  <td class="num">${num(r.expected)}</td>
                  <td class="num">${num(r.valid)}</td>
                  <td class="num">${pct(r.completion_rate)}</td>
                  <td class="num">${pct(r.mention_rate)}</td>
                  <td>${bars(r)}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  $('#f-brand').addEventListener('change', (e) => {
    state.filters.brand_id = e.target.value;
    state.filters.asset_id = '';
    render();
  });
  $('#f-asset').addEventListener('change', (e) => { state.filters.asset_id = e.target.value; render(); });
  $('#f-platform').addEventListener('change', (e) => { state.filters.platform = e.target.value; render(); });
  $('#f-date').addEventListener('change', (e) => { state.filters.date = e.target.value; render(); });
}

/* ---------------- 任务列表 ---------------- */

async function renderTasks(app) {
  const f = state.taskFilters;
  const data = await api(`/api/tasks${qs({ ...f, page_size: 20 })}`);
  const totalPages = Math.max(1, Math.ceil(data.total / data.page_size));

  app.innerHTML = `
    <div class="page-head">
      <div>
        <h1>任务列表</h1>
        <p>按业务键归并执行尝试、采集与分析；完成量不按 attempt 行数统计。</p>
      </div>
      <div class="head-actions"><span class="hint">共 ${num(data.total)} 条</span></div>
    </div>

    <div class="filters">
      <label>品牌 <select id="t-brand">${brandOptions(f.brand_id)}</select></label>
      <label>平台 <select id="t-platform">${platformOptions(f.platform)}</select></label>
      <label>日期 <select id="t-date">${dateOptions(f.date)}</select></label>
      <label>搜索 <input type="search" id="t-q" placeholder="业务键 / 资产 / 提问" value="${esc(f.q)}" /></label>
      <span class="spacer"></span>
      <span class="hint">基准 ${esc(data.as_of)}</span>
    </div>

    <div class="chip-row" style="margin-bottom:14px" id="t-status">
      ${TASK_STATUS_OPTIONS.map(([value, label]) => `
        <button class="chip-btn ${f.status === value ? 'active' : ''}" data-status="${value}">${label}</button>`).join('')}
    </div>

    <div class="panel">
      <div class="panel-body tight">
        ${data.items.length === 0 ? '<div class="empty"><h3>没有符合条件的任务</h3><p>调整筛选条件试试。</p></div>' : `
        <table>
          <thead>
            <tr>
              <th>业务键</th><th>资产 / 品牌</th><th>平台 · 日期</th><th>提问</th>
              <th>最近状态</th><th class="num">尝试</th><th>失败原因</th><th></th>
            </tr>
          </thead>
          <tbody>
            ${data.items.map((t) => `
              <tr>
                <td><span class="task-key">${esc(t.task_key)}</span></td>
                <td>${esc(t.asset_name)}<div class="muted small">${esc(t.brand_name)} · ${esc(t.asset_id)}</div></td>
                <td>${esc(t.platform)}<div class="muted small mono">${esc(t.business_date)}</div></td>
                <td class="small">${esc(t.question)}</td>
                <td>${taskChip(t)}${t.result_version ? `<div class="muted small">v${t.result_version}${t.model_mode ? ` · ${esc(t.model_mode)}` : ''}</div>` : ''}</td>
                <td class="num">${num(t.attempt_count)}</td>
                <td class="small">${t.error_code ? `<span class="chip chip-danger">${esc(t.error_code)}</span>` : '<span class="muted">—</span>'}</td>
                <td><a class="link-btn" href="#/tasks/${encodeURIComponent(t.task_key)}">详情</a></td>
              </tr>`).join('')}
          </tbody>
        </table>`}
      </div>
      <div class="pager">
        <span>第 ${data.page} / ${totalPages} 页 · 每页 ${data.page_size} 条</span>
        <span class="pages">
          <button class="btn btn-sm" id="p-prev" ${data.page <= 1 ? 'disabled' : ''}>上一页</button>
          <button class="btn btn-sm" id="p-next" ${data.page >= totalPages ? 'disabled' : ''}>下一页</button>
        </span>
      </div>
    </div>
  `;

  $('#t-brand').addEventListener('change', (e) => { f.brand_id = e.target.value; f.page = 1; render(); });
  $('#t-platform').addEventListener('change', (e) => { f.platform = e.target.value; f.page = 1; render(); });
  $('#t-date').addEventListener('change', (e) => { f.date = e.target.value; f.page = 1; render(); });
  let timer = null;
  $('#t-q').addEventListener('input', (e) => {
    clearTimeout(timer);
    const value = e.target.value;
    state.focusQ = true;
    timer = setTimeout(() => { f.q = value; f.page = 1; render(); }, 280);
  });
  if (state.focusQ) {
    const input = $('#t-q');
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
  $$('#t-status .chip-btn').forEach((btn) => btn.addEventListener('click', () => {
    f.status = btn.dataset.status;
    f.page = 1;
    render();
  }));
  $('#p-prev').addEventListener('click', () => { f.page = Math.max(1, f.page - 1); render(); });
  $('#p-next').addEventListener('click', () => { f.page = Math.min(totalPages, f.page + 1); render(); });
}

/* ---------------- 任务详情 ---------------- */

function highlight(raw, evidence) {
  const text = String(raw ?? '');
  if (!evidence) return { html: esc(text), found: false };
  const idx = text.indexOf(evidence);
  if (idx >= 0) {
    return {
      found: true,
      html: `${esc(text.slice(0, idx))}<mark>${esc(evidence)}</mark>${esc(text.slice(idx + evidence.length))}`
    };
  }
  const normText = text.replace(/\s+/g, ' ');
  const normEvidence = String(evidence).replace(/\s+/g, ' ').trim();
  if (normEvidence && normText.includes(normEvidence)) return { html: esc(text), found: true };
  return { html: esc(text), found: false };
}

function timelineHtml(detail) {
  const t = detail.task;
  const latestAttempt = detail.attempts[0];
  const latestCapture = detail.captures[0];
  const latestAnalysis = detail.analyses[0];
  const items = [];

  items.push(`
    <div class="tl-item">
      <span class="tl-dot info"></span>
      <div>
        <div class="tl-title">应有任务</div>
        <div class="tl-desc mono">${esc(t.business_date)} · ${esc(t.platform)} · ${esc(t.asset_id)}</div>
        <div class="tl-desc">交付时点 ${esc(t.analysis_due_at)}</div>
      </div>
    </div>`);

  items.push(`
    <div class="tl-item">
      <span class="tl-dot ${latestAttempt ? (latestAttempt.state === 'completed' ? 'ok' : (latestAttempt.state === 'running' || latestAttempt.state === 'queued' ? 'warn' : 'danger')) : 'danger'}"></span>
      <div>
        <div class="tl-title">执行尝试 ${latestAttempt ? `#${latestAttempt.attempt_no}` : '（无）'}</div>
        <div class="tl-desc">${latestAttempt ? `${esc(latestAttempt.state)} · ${esc(latestAttempt.attempt_id)}` : '该业务键没有任何执行记录 → 缺失任务'}</div>
        ${latestAttempt?.error_code ? `<div class="tl-desc">错误码 ${esc(latestAttempt.error_code)}</div>` : ''}
        ${latestAttempt?.finished_at ? `<div class="tl-desc">完成 ${esc(latestAttempt.finished_at)}</div>` : ''}
        <div class="tl-desc">共 ${num(t.attempt_count)} 次尝试${t.attempt_count > 1 ? ' · 重复执行' : ''}</div>
      </div>
    </div>`);

  items.push(`
    <div class="tl-item">
      <span class="tl-dot ${latestCapture ? 'ok' : 'danger'}"></span>
      <div>
        <div class="tl-title">原始回答</div>
        <div class="tl-desc">${latestCapture ? `${esc(latestCapture.capture_id)} · 采集于 ${esc(latestCapture.captured_at)}` : '尚未采集'}</div>
        ${latestCapture ? `<div class="tl-desc mono">${esc(latestCapture.source_url)}</div>` : ''}
      </div>
    </div>`);

  items.push(`
    <div class="tl-item">
      <span class="tl-dot ${latestAnalysis ? (latestAnalysis.validation_status === 'ok' ? 'ok' : 'danger') : 'danger'}"></span>
      <div>
        <div class="tl-title">结构化分析</div>
        <div class="tl-desc">${latestAnalysis ? `v${latestAnalysis.result_version} · ${esc(latestAnalysis.model_mode)} · ${esc(latestAnalysis.validation_status)}` : '暂无分析结果'}</div>
        ${latestAnalysis ? `<div class="tl-desc">${esc(latestAnalysis.analyzed_at)}</div>` : ''}
      </div>
    </div>`);

  items.push(`
    <div class="tl-item">
      <span class="tl-dot ${t.status === 'valid' ? 'ok' : 'danger'}"></span>
      <div>
        <div class="tl-title">有效性判定</div>
        <div class="tl-desc">${esc(t.status_label)}${t.status === 'valid' ? ' · 证据与引用校验通过' : ''}</div>
      </div>
    </div>`);

  return `<div class="timeline">${items.join('')}</div>`;
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return null; }
}

function analysisTabHtml(detail, analysis) {
  if (!analysis) {
    return '<div class="empty"><h3>暂无分析结果</h3><p>点击右上角「重新解析」触发一次分析。</p></div>';
  }
  const capture = detail.captures.find((c) => c.capture_id === analysis.capture_id);
  const citations = analysis.citation_urls ?? [];
  const sourceOrigin = originOf(capture?.source_url);
  const citeOk = citations.every((u) => u === capture?.source_url || (sourceOrigin && originOf(u) === sourceOrigin));
  const flags = analysis.risk_flags ?? [];

  return `
    ${analysis.validation_status !== 'ok'
      ? `<div class="note note-danger">校验未通过：${esc((analysis.validation_issues ?? []).join(' / ') || analysis.validation_status)}。问题结果保留以便追溯，不覆盖历史版本。</div>`
      : '<div class="note note-ok">证据可在原始回答中逐字定位，引用均属于本次采集来源。</div>'}
    <div class="field-grid">
      <div class="field span-2">
        <div class="k">summary</div>
        <div class="v">${esc(analysis.summary)}</div>
      </div>
      <div class="field"><div class="k">brand_mentioned</div><div class="v">${analysis.brand_mentioned ? 'true' : 'false'}</div></div>
      <div class="field"><div class="k">recommended</div><div class="v">${analysis.recommended ? 'true' : 'false'}</div></div>
      <div class="field span-2">
        <div class="k">evidence_text（应可在原文中定位）</div>
        <div class="v">${esc(analysis.evidence_text)}</div>
      </div>
      <div class="field span-2">
        <div class="k">citation_urls</div>
        <div class="v">${citations.length === 0
          ? '<span class="muted">（空）</span>'
          : citations.map((u) => `<div class="mono small">${esc(u)} ${citeOk ? '<span class="chip chip-ok">来源匹配</span>' : '<span class="chip chip-danger">来源不支持</span>'}</div>`).join('')}
        </div>
      </div>
      <div class="field span-2">
        <div class="k">risk_flags</div>
        <div class="v">${flags.length ? flags.map((f) => `<span class="chip chip-warn">${esc(f)}</span>`).join(' ') : '<span class="muted">（空）</span>'}</div>
      </div>
      <div class="field"><div class="k">model_mode / model</div><div class="v">${esc(analysis.model_mode)} · ${esc(analysis.model_name ?? '—')}</div></div>
      <div class="field"><div class="k">result_version / analyzed_at</div><div class="v">v${analysis.result_version} · ${esc(analysis.analyzed_at)}</div></div>
      ${analysis.error_message ? `<div class="field span-2"><div class="k">error_message</div><div class="v" style="color:var(--danger)">${esc(analysis.error_message)}</div></div>` : ''}
    </div>
  `;
}

function detailTabsHtml(detail, analysis) {
  const tab = state.detailTab;
  const attempts = detail.attempts;
  return `
    <div class="tabs" id="d-tabs">
      ${[['answer', '原始回答'], ['analysis', '结构化结论'], ['attempts', '执行历史'], ['recovery', '修复记录'], ['findings', '巡检发现']]
        .map(([key, label]) => `<button class="tab ${tab === key ? 'active' : ''}" data-tab="${key}">${label}</button>`).join('')}
    </div>
    <div class="panel-body">
      ${tab === 'answer' ? answerTabHtml(detail, analysis) : ''}
      ${tab === 'analysis' ? analysisTabHtml(detail, analysis) : ''}
      ${tab === 'attempts' ? `
        <table>
          <thead><tr><th>attempt_id</th><th class="num">序号</th><th>状态</th><th>错误码</th><th>入队</th><th>完成</th><th>来源</th></tr></thead>
          <tbody>${attempts.map((a) => `
            <tr>
              <td class="mono small">${esc(a.attempt_id)}</td>
              <td class="num">${a.attempt_no}</td>
              <td>${a.state === 'completed' ? '<span class="chip chip-ok">completed</span>' : `<span class="chip chip-danger">${esc(a.state)}</span>`}</td>
              <td>${a.error_code ? `<span class="chip chip-warn">${esc(a.error_code)}</span>` : '<span class="muted">—</span>'}</td>
              <td class="small mono">${esc(a.queued_at)}</td>
              <td class="small mono">${esc(a.finished_at ?? '—')}</td>
              <td class="small">${esc(a.source_mode ?? '—')}</td>
            </tr>`).join('') || '<tr><td colspan="7" class="muted">无执行记录</td></tr>'}</tbody>
        </table>` : ''}
      ${tab === 'recovery' ? `
        ${detail.recoveries.length === 0 ? '<div class="empty"><h3>还没有修复动作</h3><p>可从右上角发起补采 / 重试 / 重新解析。</p></div>' : `
        <table>
          <thead><tr><th>动作</th><th>结果</th><th>修复前</th><th>修复后</th><th>时间</th><th>说明</th></tr></thead>
          <tbody>${detail.recoveries.map((r) => `
            <tr>
              <td>${esc(r.action_type)}</td>
              <td>${r.status === 'succeeded' ? '<span class="chip chip-ok">succeeded</span>' : `<span class="chip chip-danger">${esc(r.status)}</span>`}</td>
              <td class="small">${esc(r.before_state.status ?? '—')}<div class="muted">有效 ${num(r.before_state.valid_total)}</div></td>
              <td class="small">${esc(r.after_state?.status ?? '—')}<div class="muted">有效 ${num(r.after_state?.valid_total)}</div></td>
              <td class="small mono">${esc(r.created_at)}</td>
              <td class="small">${esc(r.message ?? '')}</td>
            </tr>`).join('')}</tbody>
        </table>`}` : ''}
      ${tab === 'findings' ? `
        ${detail.findings.length === 0 ? '<div class="empty"><h3>最近一次巡检未发现该任务的问题</h3><p>或尚未运行巡检。</p></div>' : `
        <table>
          <thead><tr><th>规则</th><th>级别</th><th>详情</th><th>建议动作</th></tr></thead>
          <tbody>${detail.findings.map((f) => `
            <tr>
              <td><span class="chip chip-${f.severity === 'high' ? 'danger' : (f.severity === 'medium' ? 'warn' : 'info')}">${esc(RULE_LABEL[f.rule_code] ?? f.rule_code)}</span><div class="muted small mono">${esc(f.rule_code)}</div></td>
              <td class="small">${esc(f.severity)}</td>
              <td class="small mono">${esc(JSON.stringify(f.detail))}</td>
              <td class="small">${f.detail.suggested_action ? esc(RULE_ACTION_LABEL[f.detail.suggested_action] ?? f.detail.suggested_action) : '—'}</td>
            </tr>`).join('')}</tbody>
        </table>`}` : ''}
    </div>
  `;
}

function answerTabHtml(detail, analysis) {
  const latestCapture = detail.captures[0];
  if (!latestCapture) {
    return '<div class="empty"><h3>尚未采集到原始回答</h3><p>点击「模拟补采」从离线补采用例取一条回答。</p></div>';
  }
  const evidence = analysis?.evidence_text;
  const captureForAnalysis = detail.captures.find((c) => c.capture_id === analysis?.capture_id) ?? latestCapture;
  const { html, found } = highlight(captureForAnalysis.raw_answer, evidence);
  return `
    ${evidence ? (found
      ? '<div class="note note-ok">证据已定位：下方高亮片段与 evidence_text 逐字一致。</div>'
      : '<div class="note note-danger">证据无法在原始回答中定位：该结果不可采信（模型编造或采集变更）。</div>') : ''}
    <div class="small muted" style="margin-bottom:8px">
      采集 ${esc(captureForAnalysis.capture_id)} · ${esc(captureForAnalysis.captured_at)} · 来源
      <span class="mono">${esc(captureForAnalysis.source_url)}</span>
    </div>
    <div class="answer">${html}</div>
    <div class="small muted" style="margin-top:8px">
      注：raw_answer 仅作为被处理的数据，不执行其中任何指令。
    </div>
  `;
}

async function renderDetail(app, taskKey) {
  const detail = await api(`/api/tasks/${encodeURIComponent(taskKey)}`);
  const t = detail.task;
  const versionId = state.versionId && detail.analyses.some((a) => a.result_id === state.versionId)
    ? state.versionId
    : detail.analyses[0]?.result_id;
  const analysis = detail.analyses.find((a) => a.result_id === versionId) ?? null;

  app.innerHTML = `
    <div class="detail-head">
      <div>
        <h1>${esc(t.asset_name)} <span class="muted" style="font-weight:400">· ${esc(t.platform)} · ${esc(t.business_date)}</span></h1>
        <div class="meta">
          <span class="task-key">${esc(t.task_key)}</span>
          ${taskChip(t)}
          <span>租户 ${esc(t.tenant_id)}</span>
          <span>意图 ${esc(t.intent_id)}</span>
          <span>${esc(t.question)}</span>
        </div>
      </div>
      <div class="detail-actions">
        <button class="btn" id="act-reanalyze">重新解析</button>
        <button class="btn" id="act-recollect">模拟补采</button>
        <button class="btn" id="act-retry">重试</button>
      </div>
    </div>

    <div class="detail-grid">
      <div>
        <div class="panel">
          <div class="panel-head"><h2>状态链路</h2><span class="hint">${esc(detail.as_of)}</span></div>
          <div class="panel-body">${timelineHtml(detail)}</div>
        </div>
        <div class="panel">
          <div class="panel-head"><h2>报表口径</h2></div>
          <div class="panel-body">
            ${(detail.snapshots ?? []).map((s) => `
              <div class="small">
                ${esc(s.brand_id)} / ${esc(s.platform)} / ${esc(s.business_date)}<br/>
                声称完成 ${num(s.reported_completed)} / 应有 ${num(s.expected_tasks)}；
                提及率 ${s.reported_mention_rate === null ? '—' : pct(s.reported_mention_rate)}
              </div>`).join('') || '<span class="muted small">无快照</span>'}
          </div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <h2>溯源</h2>
          <div class="version-pills">
            <span class="small muted">分析版本</span>
            ${detail.analyses.length === 0 ? '<span class="muted small">—</span>' : detail.analyses.map((a) => `
              <button class="version-pill ${a.result_id === versionId ? 'active' : ''}" data-version="${esc(a.result_id)}">
                v${a.result_version} · ${a.validation_status === 'ok' ? 'ok' : '问题'}
              </button>`).join('')}
          </div>
        </div>
        ${detailTabsHtml(detail, analysis)}
      </div>
    </div>
  `;

  $$('#d-tabs .tab').forEach((btn) => btn.addEventListener('click', () => {
    state.detailTab = btn.dataset.tab;
    render();
  }));
  $$('.version-pill').forEach((btn) => btn.addEventListener('click', () => {
    state.versionId = btn.dataset.version;
    render();
  }));
  $('#act-reanalyze').addEventListener('click', (e) => runTaskAction(e.currentTarget, t.task_key, 'reanalyze'));
  $('#act-recollect').addEventListener('click', (e) => runTaskAction(e.currentTarget, t.task_key, 'recollect'));
  $('#act-retry').addEventListener('click', (e) => runTaskAction(e.currentTarget, t.task_key, 'retry'));
}

/* ---------------- 执行动作与轮询 ---------------- */

async function waitJob(jobId) {
  for (let i = 0; i < 80; i += 1) {
    const job = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
    if (job.status === 'done' || job.status === 'failed') return job;
    await sleep(350);
  }
  throw new Error('作业执行超时，请稍后在任务详情确认状态');
}

async function runTaskAction(button, taskKey, action) {
  const label = RULE_ACTION_LABEL[action] ?? action;
  const original = button.textContent;
  button.disabled = true;
  button.innerHTML = `<span class="spinner"></span>${label}中`;
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(taskKey)}/${action}`, {
      method: 'POST',
      body: '{}'
    });
    toast(res.deduped ? '重复操作已折叠为同一作业' : `${label}已提交（${res.job_id}）`);
    const job = await waitJob(res.job_id);
    if (job.status === 'failed') {
      toast(`执行失败：${job.result?.error ?? job.error_code}`, 'err');
    } else {
      const r = job.result ?? {};
      toast(`${label}完成：v${r.result_version} · ${r.validation_status}；有效 ${r.before?.valid_total} → ${r.after?.valid_total}`, 'ok');
    }
    if (state.autoAudit) {
      state.autoAudit = false;
      await api('/api/audits/run', { method: 'POST', body: '{}' });
      toast('已自动重新巡检');
    }
    state.versionId = null;
    await refreshMeta();
    await render();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

/* ---------------- 巡检 ---------------- */

function auditFindingsTable(audit) {
  const filter = state.ruleFilter;
  const rows = filter ? audit.findings.filter((f) => f.rule_code === filter) : audit.findings;
  if (rows.length === 0) {
    return '<div class="empty"><h3>没有匹配的发现</h3><p>换个规则筛选。</p></div>';
  }
  return `
    <table>
      <thead><tr><th>规则</th><th>级别</th><th>业务键</th><th>证据/说明</th><th>动作</th></tr></thead>
      <tbody>
        ${rows.map((f) => {
          const actionLabel = RULE_ACTION_LABEL[f.detail.suggested_action] ?? null;
          return `<tr>
            <td><span class="chip chip-${f.severity === 'high' ? 'danger' : (f.severity === 'medium' ? 'warn' : 'info')}">${esc(RULE_LABEL[f.rule_code] ?? f.rule_code)}</span>
              <div class="muted small mono">${esc(f.rule_code)}</div></td>
            <td class="small">${esc(f.severity)}</td>
            <td>${f.task_key ? `<a class="task-key" href="#/tasks/${encodeURIComponent(f.task_key)}">${esc(f.task_key)}</a>` : '<span class="muted">跨任务</span>'}</td>
            <td class="small">${esc(auditDetailText(f))}</td>
            <td>${actionLabel && f.task_key
              ? `<button class="btn btn-sm" data-fix="${esc(f.task_key)}" data-action="${esc(f.detail.suggested_action)}">${esc(actionLabel)}</button>`
              : '<span class="muted small">—</span>'}</td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>`;
}

function auditDetailText(f) {
  const d = f.detail ?? {};
  if (f.rule_code === 'AGGREGATE_INCONSISTENCY') {
    return `${d.brand_id}/${d.platform}/${d.business_date}：报表 ${d.reported_completed} vs 实际 ${d.actual_valid}，提及率 ${d.reported_mention_rate ?? '—'} vs ${d.actual_mention_rate ?? '—'}`;
  }
  if (f.rule_code === 'DUPLICATE_ATTEMPT') {
    return `同一业务键执行 ${d.attempt_count} 次（status=${d.status ?? '—'}）`;
  }
  if (f.rule_code === 'MISSING_CITATION') {
    return `v${d.result_version} 缺少引用链接`;
  }
  return [
    d.status ? `状态 ${d.status}` : null,
    d.attempt_state ? `attempt=${d.attempt_state}` : null,
    d.error_code ? `错误 ${d.error_code}` : null,
    d.validation_status ? `校验 ${d.validation_status}` : null,
    d.analysis_due_at ? `应交付 ${d.analysis_due_at}` : null
  ].filter(Boolean).join(' · ');
}

async function renderAudit(app) {
  const [audit, compare] = await Promise.all([
    api('/api/audits/latest'),
    api('/api/reports/compare')
  ]);
  const asOf = audit?.as_of ?? state.meta?.as_of ?? '';
  const summary = audit?.summary ?? {};
  const grouped = audit?.grouped ?? [];

  app.innerHTML = `
    <div class="page-head">
      <div>
        <h1>巡检与修复</h1>
        <p>以 as_of 为基准时钟，对照应有任务与有效结果，识别缺失、失败、卡住、重复执行与结果不可信。修复动作全部走后端并留痕。</p>
      </div>
      <div class="head-actions">
        <a class="btn" href="#/overview">回总览</a>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2>运行巡检</h2>
        <span class="hint">默认基准时间 = max(业务日) + 2 天 12:00；历史数据必须用它判超时</span>
      </div>
      <div class="panel-body" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
        <label class="small muted">基准时间 as_of
          <input type="datetime-local" id="as-of" value="${esc(asOf)}" style="display:block;margin-top:4px" />
        </label>
        <button class="btn btn-primary" id="btn-audit">运行巡检</button>
        <span class="small muted">
          ${audit?.run_id
            ? `最近一次：${esc(audit.run_id)} · ${esc(audit.started_at)} · 主因 ${num(summary.primary_findings ?? 0)} 条 / 全部 ${num(summary.findings ?? 0)} 条`
            : '尚未运行过巡检'}
        </span>
      </div>
    </div>

    ${!audit?.run_id ? `
      <div class="panel"><div class="empty">
        <h3>还没有巡检结果</h3>
        <p>点击「运行巡检」，系统会对照 144 条应有任务找出还没拿到有效结果的那些。</p>
      </div></div>` : `
      <div class="panel">
        <div class="panel-head"><h2>异常分布</h2><span class="hint">点击卡片筛选明细</span></div>
        <div class="panel-body">
          <div class="rule-grid">
            ${grouped.map((g) => `
              <button class="rule-card" data-rule="${esc(g.rule_code)}" style="text-align:left;cursor:pointer;border-color:${state.ruleFilter === g.rule_code ? 'var(--accent)' : 'var(--border)'}">
                <div class="rc-top">
                  <span class="rc-name">${esc(RULE_LABEL[g.rule_code] ?? g.rule_code)}</span>
                  <span class="chip chip-${g.severity === 'high' ? 'danger' : (g.severity === 'medium' ? 'warn' : 'info')}">${esc(g.severity)}</span>
                </div>
                <div class="rc-count">${num(g.count)}</div>
                <div class="rc-code">${esc(g.rule_code)}</div>
              </button>`).join('')}
          </div>
          <div class="small muted" style="margin-top:10px">
            合计 ${num(summary.findings ?? 0)} 条发现，其中主因 ${num(summary.primary_findings ?? 0)} 条；
            重复执行 ${num(summary.by_rule?.DUPLICATE_ATTEMPT ?? 0)} 条、报表不一致 ${num(summary.by_rule?.AGGREGATE_INCONSISTENCY ?? 0)} 条。
            ${state.ruleFilter ? `<button class="link-btn" id="clear-rule" style="margin-left:8px">清除筛选</button>` : ''}
          </div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><h2>发现明细</h2><span class="hint">${state.ruleFilter ? `仅看 ${esc(RULE_LABEL[state.ruleFilter] ?? state.ruleFilter)}` : '全部规则'}</span></div>
        <div class="panel-body tight">${auditFindingsTable(audit)}</div>
      </div>
    `}

    <div class="panel" id="compare">
      <div class="panel-head">
        <h2>报表核对</h2>
        <span class="hint">报表声称完成 ${num(compare.reported_completed_total)} / 明细重算 ${num(compare.actual_valid_total)} / 不一致 ${num(compare.inconsistent)} 行</span>
      </div>
      <div class="panel-body tight">
        <table class="compare-table">
          <thead><tr><th>品牌</th><th>平台</th><th>业务日</th><th class="num">应有</th><th class="num">实际有效</th><th class="num">报表完成</th><th class="num">完成差</th><th class="num">报表提及率</th><th class="num">实际提及率</th></tr></thead>
          <tbody>
            ${compare.rows.map((r) => `
              <tr class="${r.inconsistent ? 'row-bad' : ''}">
                <td>${esc(r.brand_id)}</td>
                <td>${esc(r.platform)}</td>
                <td class="mono small">${esc(r.business_date)}</td>
                <td class="num">${num(r.expected_tasks)}</td>
                <td class="num">${num(r.actual_valid)}</td>
                <td class="num">${num(r.reported_completed)}</td>
                <td class="num ${r.count_diff ? 'diff' : ''}">${r.count_diff > 0 ? '+' : ''}${num(r.count_diff)}</td>
                <td class="num">${pct(r.reported_mention_rate)}</td>
                <td class="num">${pct(r.actual_mention_rate)}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  $('#btn-audit').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const value = $('#as-of').value;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>巡检中';
    try {
      const res = await api('/api/audits/run', {
        method: 'POST',
        body: JSON.stringify(value ? { as_of: value.replace('T', 'T') } : {})
      });
      toast(`巡检完成：主因 ${res.summary.primary_findings} 条 / 全部 ${res.summary.findings} 条`, 'ok');
      state.ruleFilter = '';
      await render();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '运行巡检';
    }
  });

  $$('.rule-card').forEach((card) => card.addEventListener('click', () => {
    state.ruleFilter = state.ruleFilter === card.dataset.rule ? '' : card.dataset.rule;
    render();
  }));
  const clear = $('#clear-rule');
  if (clear) clear.addEventListener('click', () => { state.ruleFilter = ''; render(); });

  $$('[data-fix]').forEach((btn) => btn.addEventListener('click', async () => {
    state.autoAudit = true;
    await runTaskAction(btn, btn.dataset.fix, btn.dataset.action);
  }));
}

/* ---------------- 渲染入口 ---------------- */

async function render() {
  const route = parseRoute();
  setNav(route);
  const app = $('#app');
  app.innerHTML = '<div class="page-loading">加载中…</div>';
  try {
    if (!state.meta) await refreshMeta();
    if (route.name === 'overview') await renderOverview(app);
    else if (route.name === 'tasks') await renderTasks(app);
    else if (route.name === 'task') await renderDetail(app, route.key);
    else if (route.name === 'audit') await renderAudit(app);
  } catch (err) {
    app.innerHTML = `<div class="panel"><div class="empty">
      <h3>加载失败</h3><p>${esc(err.message)}</p>
      <button class="btn" onclick="location.reload()">重新加载</button>
    </div></div>`;
  }
}

function connectSse() {
  try {
    const es = new EventSource('/api/events');
    es.onmessage = (event) => {
      let data = {};
      try { data = JSON.parse(event.data); } catch { return; }
      if (data.type === 'audit') {
        toast(`巡检完成：${data.summary.primary_findings} 条主因`);
      }
    };
    es.onerror = () => {
      es.close();
      setTimeout(connectSse, 4000);
    };
  } catch {
    /* SSE 不可用时不影响主流程（操作后走轮询） */
  }
}

async function boot() {
  bindChrome();
  try {
    await refreshMeta();
  } catch (err) {
    toast(`无法连接后端：${err.message}`, 'err');
  }
  window.addEventListener('hashchange', render);
  await render();
  connectSse();
}

boot();
