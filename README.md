# AI 数据采集与分析工作台（MVP）

一个可在浏览器实际操作的全栈 Demo：**数据接入 → 任务状态 → AI 分析 → 结果展示 → 巡检/恢复**，全部由真实后端 API 与 SQLite 持久化跑通。数据为预置的合成数据，可完全离线复现；`ChatGPT / Gemini / Perplexity` 仅作平台维度标签，不调用真实平台。

**[▶ 演示录屏](docs/demo.mp4)** ｜ **[架构说明](docs/架构说明.md)**

## 1. 快速开始

环境要求：**Node.js ≥ 22.5**（本项目使用内置 `node:sqlite`，无需安装任何 npm 依赖，也无需 Python/数据库服务）。

```bash
npm start
# 打开 http://localhost:3000
```

首次启动会自动导入 `seed_all.json`。也可以手动执行：

```bash
npm run db:init     # 建库 + 建表 + 视图
npm run db:seed     # 导入测试数据（幂等）
npm run db:reset    # 清库 + 重新导入 + 跑一次巡检
npm test            # 9 条自动化断言（golden + 幂等）
```

页面右上角另有「加载测试数据」与「重置」按钮，效果与 CLI 一致。

## 2. 环境变量

复制 `.env.example` 为 `.env`（本项目不自动加载 `.env`，演示时请用环境变量注入，避免把密钥写进仓库）：

| 变量 | 说明 | 默认 |
|---|---|---|
| `PORT` | 服务端口 | `3000` |
| `DB_PATH` | SQLite 文件路径 | `data/app.db` |
| `LLM_MODE` | `mock` / `live` | `mock` |
| `LLM_BASE_URL` | 兼容 OpenAI 的接口地址 | — |
| `LLM_API_KEY` | 密钥（**不要提交**） | 空 → 自动降级 mock |
| `LLM_MODEL` | 模型名 | `gpt-4o-mini` |
| `LLM_TIMEOUT_MS` | 单次调用超时 | `8000` |

PowerShell 示例：

```powershell
$env:LLM_MODE='live'; $env:LLM_BASE_URL='https://api.openai.com/v1'; $env:LLM_API_KEY='sk-...'; npm start
```

## 3. 数据与口径

4 个业务日（2026-10-10 ~ 10-13）× 12 个资产 × 3 个平台 = **144 条应有任务**，业务唯一键 `task_key = asset_id|platform|business_date`。

| 口径 | 判定 | 本数据集 |
|---|---|---|
| 应有任务 | `task` 表行数 | 144 |
| 已执行 | 存在 `attempt`（attempt 是执行日志，**不是**任务主键） | 132 个 task_key / 140 条尝试 |
| 已采集 | 存在 `capture` 且 `payload_valid=1` | 118 个 task_key / 123 条采集 |
| 已分析 | 存在 `analysis` 且结构通过 | 101 个 task_key / 106 条结果 |
| **有效完成** | 已采集 + **最新版本**分析通过 4 项校验 | **100（69.44%）** |
| 异常任务 | 应有 − 有效 | **44** |

有效完成的 4 项校验：业务键存在、原始回答存在、`evidence_text` 归一化后是 `raw_answer` 的子串、`citation_urls` 属于 `{本次采集 source_url, 资产官方域名}`（引用为空只记 warning，不判无效）。

**为什么必须按 `task_key` 归并**：同一业务键可能有多次执行、多条采集、多个分析版本（本数据集：8 个 task_key 重复执行、5 个 task_key 双采集、5 组 v1/v2 分析）。按行数统计会得到虚高的完成量——这也是 `metric_snapshots` 声称完成 103、实际只有 100 的原因。

**巡检基准时钟 `as_of`**：数据是历史业务日，用系统当前时间判超时会让 144 条全部"超时"。系统默认取 `max(business_date) + 2 天 12:00`（= `2026-10-15T12:00`），页面与 API 均可传 `as_of` 做时间旅行。

## 4. 功能与 P0 需求对照

| P0 模块 | 实现 |
|---|---|
| A 数据接入 | `POST /api/admin/import` 一键导入 `seed_all.json`；结构/引用完整性/类型/租户校验，逐条 `rejected` 记录；`ON CONFLICT DO NOTHING` 保证重复导入幂等 |
| B 前端总览 | 应有/有效/异常/完成率 + 提及率；品牌/资产/平台/日期筛选；按日/按平台对比；报表口径差额提示 |
| C 任务列表与详情 | 业务键、提问、最近状态、失败原因、尝试次数；详情含原始回答、结构化结论、证据高亮、引用核验、执行历史、版本对比、修复留痕 |
| D AI 分析 | `POST /api/tasks/{key}/reanalyze` 异步重解析；输出 summary / brand_mentioned / recommended / evidence_text / citation_urls / risk_flags；JSON 结构与证据/引用双重校验；失败结果保留并标注 |
| E 巡检与修复 | 12 条规则（缺失/采集失败/排队卡住/运行卡住/分析失败/完成无结果/证据不可追溯/引用来源不支持/结构错误/重复执行/报表不一致/缺少引用）；`recollect`/`retry`/`reanalyze` 三种补偿，记录修复前后状态 |
| F API 与可靠性 | 所有按钮调用后端；Job 队列 + SSE + 轮询；入口唯一键 + 事务内版本号 + worker 租约 + 采集内容哈希四层幂等 |

## 5. 已验证数字（`npm test` 会断言）

```
应有 144 ｜ 尝试 140（132 个 task_key）｜ 采集 123（118）｜ 分析 106（101）
有效 100（69.44%）｜ 异常 44
  = 缺失 12 + 采集失败 8 + 排队卡住 6 + 运行卡住 6 + 分析失败 8 + 完成无结果 3 + 引用不支持 1
质量类：重复执行 8、缺少引用 24、报表不一致 5（报表合计 103 vs 实际 100）
修复 B002|Gemini|2026-10-10 → 有效 101 / 异常 43，引用类 finding 归零
```

## 6. API

统一响应 `{ data, error, meta }`；任务键需 URL 编码（`|` → `%7C`）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 存活、队列长度、模型模式、as_of |
| GET | `/api/meta` | 品牌/资产/平台/日期/租户与筛选元数据 |
| POST | `/api/admin/import` | 一键导入（幂等） |
| POST | `/api/admin/reset` | 清库重导 + 巡检 |
| GET | `/api/overview?brand_id&asset_id&platform&date` | 总览指标与分组 |
| GET | `/api/tasks?status&brand_id&platform&date&q&page` | 任务列表（状态已归并） |
| GET | `/api/tasks/{taskKey}` | 详情：attempts / captures / analyses / findings / recoveries |
| POST | `/api/tasks/{taskKey}/reanalyze` | 重新解析（202 + job_id） |
| POST | `/api/tasks/{taskKey}/recollect` | 模拟补采（离线 fixture） |
| POST | `/api/tasks/{taskKey}/retry` | 重跑分析 |
| POST | `/api/audits/run` | 运行巡检（可传 `as_of`） |
| GET | `/api/audits/latest` | 最近一次巡检 + 规则分组 |
| GET | `/api/reports/compare` | 报表快照 vs 明细重算（36 行） |
| GET | `/api/jobs/{jobId}` | 作业状态（轮询兜底） |
| GET | `/api/events` | SSE：job/attempt/analysis/audit 事件 |

示例：

```http
POST /api/tasks/B002%7CGemini%7C2026-10-10/reanalyze
Content-Type: application/json

{}
```

```json
{ "data": { "job_id": "JOB-...", "status": "queued", "deduped": false,
            "task_key": "B002|Gemini|2026-10-10", "action": "reanalyze" },
  "error": null }
```

## 7. Mock / Live

- `mock`（默认）：确定性规则解析——命中品牌/产品名 → `brand_mentioned=true`，并从原文切出证据句；引用取本次采集 `source_url`。完全离线、可复现。
- `live`：调用兼容 OpenAI 的 `/chat/completions`，强制 JSON 输出；超时或失败自动降级 mock 并在结果的 `model_name` 标注 `(live 失败降级)`。
- 界面右上角常显 `MOCK / LIVE` 徽标；种子结果 `model_mode=seed_mock`，重新解析生成的新版本才标 `mock/live`，**不会把种子结果冒充成实时模型输出**。
- 交付说明：本次演示环境未配置真实模型密钥，因此录屏使用 `mock` 模式跑通全链路；`live` 代码路径已实现（含降级与超时），配置三个环境变量即可切换。

## 8. 演示路径（5–7 分钟）

配套录屏：[docs/demo.mp4](docs/demo.mp4)（约 80 秒，浏览器真实操作录制：筛选 → 任务 → 详情/版本 → 重新解析 → 巡检 → 修复 → 复跑巡检，底部带字幕）。现场可按下面 7 步展开到 5–7 分钟。

1. 打开首页，点「加载测试数据」→ 提示幂等（无新增）。
2. 筛选 `伏能电池 + Gemini + 2026-10-12` → 应有 4 / 有效 3 / 提及率 66.7%；页面提示报表声称 4，虚高。
3. 进入 `P007|ChatGPT|2026-10-10` 详情：v1 证据伪造（红框），切 v2 证据可在原文高亮命中。
4. 对 `P007|ChatGPT|2026-10-10` 点「重新解析」→ 状态 queued→running→done，生成 v3，历史版本保留，有效数不变。
5. 点「巡检与修复」→「运行巡检」：12 缺失 / 8 采集失败 / 6 排队卡住 / 6 运行卡住 / 8 分析失败 / 3 完成无结果 / 1 引用越权；解释 `as_of` 与"9 条 running 只是 6 个任务"。
6. 对 `B002|Gemini|2026-10-10` 点「重新解析」修复 → 有效 100→101、异常 44→43；F5 刷新仍在；自动重新巡检后该 finding 消失。
7. 展示「报表核对」：报表 103 / 实际 100 / 5 行不一致（补偿是重算并暴露差异，不篡改历史）。

## 9. 目录结构

```
├─ src/
│  ├─ server.mjs        # HTTP 服务、静态资源、SSE
│  ├─ api.mjs           # REST 路由
│  ├─ schema.sql        # 表 + 状态归并视图
│  ├─ db.mjs            # SQLite 连接/事务
│  ├─ importer.mjs      # 一键导入 + 校验 + 幂等
│  ├─ repo.mjs          # 查询与状态归并
│  ├─ state.mjs         # 业务状态与 as_of
│  ├─ analyzer.mjs      # Mock / Live 解析
│  ├─ validator.mjs     # 证据与引用校验
│  ├─ actions.mjs       # 补采/重试/重解析 + 留痕
│  ├─ jobs.mjs          # 队列、租约、worker
│  ├─ audit.mjs         # 12 条巡检规则
│  └─ cli.mjs           # init / seed / reset
├─ public/              # 无构建前端（原生 ES 模块 + CSS）
├─ tests/               # golden + 幂等断言
├─ docs/架构说明.md      # 2 页设计说明
└─ seed_all.json 等      # 预置数据包
```

## 10. AI 工具使用说明

- AI 参与：脚手架、SQL/索引、巡检规则草稿、前端页面与样式、README 初稿、测试用例骨架。
- 人工负责并逐项核对：业务口径（四层状态与有效完成的 4 项校验）、异常主因优先级、`as_of` 基准时钟、四层幂等方案、`capture` 导入去重与运行时去重的区别、golden 数字核对、代码走查与失败用例修正（如补采时 capture 行未回填导致证据为空的问题）。
- 未完成 / 取舍：未接入真实 AI 平台采集（用离线回放替代真实调用）、未实现完整 RBAC（仅做多租户字段与设计说明）、未做 K8s/MQ/ES（10 万/天扩展仅设计，见 `docs/架构说明.md`）、前端为原生实现而非 React（换取零构建、一条命令可跑）。

## 11. 技术选型与取舍

| 选择 | 理由 | 放弃了什么 |
|---|---|---|
| Node.js 24 + 内置 `node:sqlite` | 零 npm 依赖、零原生编译、零迁移工具，`npm start` 一条命令可跑；SQLite 单文件即持久化，重启/刷新数据仍在 | 没上 PostgreSQL：10 万/天级别的分区与并发写方案写在 `docs/架构说明.md`，Demo 阶段用不到 |
| 手写 SQL + 显式索引/事务 | 唯一键约束、事务内版本号、租约抢占都能直接讲清楚，便于验证"重复点击不产生重复业务结果" | 没上 ORM：避免隐式行为掩盖幂等与状态归并逻辑 |
| 原生 ES 模块前端（无构建） | 无需 `npm i`、无打包链路，交付方解压即跑；四个页面 + SSE + 轮询足够覆盖交互评分点 | 没上 React/Vite：牺牲部分组件化收益，换取零构建与更低的演示故障率 |
| 进程内 Job 队列 + SSE | 轻量后台任务足够覆盖场景；异步状态、失败原因、重试都走同一张 `job` 表，可审计 | 没上 Kafka/Redis：队列扩展方案写在架构说明，避免为 Demo 引入运维成本 |
| 版本化分析结果（不覆盖） | 才能演示"v1 证据伪造 → v2 可追溯"和修复前后对比，且变更可追责 | 表会随重跑增长：生产按日期分区 + 归档，见架构说明 |
| 巡检基准时钟 `as_of` | 历史业务日必须用 `max(business_date)+2天12:00` 判超时，否则 144 条全部误判 | 不做真实时间调度：本项目为离线回放，不需要常驻定时器 |
| `node:test` + golden 断言 | 把 144/100/44、巡检分布、报表差异写成回归用例，评审可一条命令复现 | 没上 Jest/Vitest：Node 内置足够，减少依赖 |
