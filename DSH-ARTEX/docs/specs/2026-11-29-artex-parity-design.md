# ARTEX 任务详情全维度保真设计（v2）

- 日期：2026-11-29
- 状态：待用户审阅
- 目标版本：0.6.0
- 取代：同目录 v1（两维 finding 模型作废）
- 取证：[artex-backend-concepts.md](../research/artex-backend-concepts.md)、[artex-tabs-ui.md](../research/artex-tabs-ui.md)、[artex-ui-system.md](../research/artex-ui-system.md)

## 0. 判定标准

一个用过 ARTEX 的人打开我们的任务详情，应当在 10 秒内认出：**同样的 10 个 tab、同样的状态词、同样的表格/时间轴/抽屉/徽标、同样的按钮位置**。底层对象（task/intent/finding/retest/approval/asset/session）按 ARTEX 的语义建模；渗透专属字段做等价替换，不改变形状。

## 1. 决策记录

| # | 决策 | 结论 |
|---|---|---|
| D1 | 范围 | 10 个 tab 全做；探索链路保持现状 |
| D2 | finding | 完全照 ARTEX 双层：节点层 confirmed/dismissed + 业务层 9 处置态 |
| D3 | 复测 | 独立复测记录 + 独立复测会话（不是 intent）；status 5 态 + verdict 3 值 |
| D4 | 审批 | 独立审批记录，审“finding 确认”；决策 4 态 + 执行 6 态 |
| D5 | 会话 | 4 类 session + 真实 transcript；宿主 `sessionQuery` 已验证可用 |
| D6 | 播报板 | 节点分页读模型（items+edges+refs+assets），不是活动流 |
| D7 | 资产 | 6 类资产 → profile 的 entity kind；scope 作为覆盖分母 |
| D8 | 任务状态 | 派生状态（created/queued/running/paused/done/failed/timeout） |
| D9 | intent | 8 状态 + CAS：open/running/paused/done/blocked/exhausted/stopped/deleted |
| D10 | 根节点 | 每任务一个 origin fact，goal 通过 spawns 挂根 |
| D11 | 继承 | 不做；隐藏 inherited/来源任务徽标 |
| D12 | token/流量证据 | 无数据则不显示或显示 `—`，不伪造 |

## 2. 领域模型

### 2.1 任务

- 持久化：`status ∈ created|done|failed|timeout`；`paused`、`queued` 是独立布尔位；`running` 由引擎态派生。
- 派生展示状态：`created|queued|running|paused|done|failed|timeout`。
- 字段：target、description、goals、constraints、scope、budget、reportPath、createdAt/updatedAt/finishedAt。
- 控制：暂停（abort + paused=true）、恢复（paused=false，按队列/引擎决定 running/queued）、终止（写终态）、删除（不可逆）。
- 目标管理：新增/编辑/删除；新增与编辑会**复活终态任务**并通知 planner，删除只通知不复活。

### 2.2 节点与状态

| kind | 状态 | 说明 |
|---|---|---|
| origin | origin | 任务根 fact，唯一 |
| goal | open / met / abandoned | abandoned 保留但无写入路径 |
| intent | open / running / paused / done / blocked / exhausted / stopped / deleted | 全部 CAS；deleted 为假删除，保留血缘与产出 |
| fact | confirmed / dismissed / origin | worker 写入即 confirmed |
| finding（节点） | confirmed / dismissed | 图上的“漏洞/已排除” |
| hint | active / consumed | consumed 预留 |
| digest | active / superseded | 大压缩时 supersede |

关系：`spawns`（origin→goal）、`derived_from`、`yields`、`proves`、`covers`；anchors 独立表。

### 2.3 finding 业务层

- 业务状态 9 值：`pending`（待处理）、`in_progress`（处理中）、`confirmed`（已确认）、`triaged`（已处理）、`fixed`（已修复）、`false_positive`（误报）、`ignored`（忽略）、`duplicate`（重复）、`risk_accepted`（风险接受）。中文标签在实现时以 ARTEX `db/findings.go` 的白名单为准；本表是通用审计下的等价命名。
- 字段：name、vulnclass、severity（critical/high/medium/low）、summary、evidence、report（Markdown，仅详情）、assetIds、worker、reportStale、createdAt/updatedAt。
- 写入：`report_finding` 单事务写节点+业务行；人工 `PATCH status/severity`；复测 `fixed && completed → status=fixed`。
- 状态之间无转移约束（与 ARTEX 一致），但 UI 只提供合法动作。

### 2.4 复测

- 记录：findingId、sessionRef（复测会话）、status（pending/running/completed/failed/stopped）、verdict（''/reproduced/fixed/inconclusive）、notes、snapshot、summary/evidence/error、created/started/finished。
- 约束：同一 finding 同时只能有一个 pending/running。
- 唯一写回：`completed && fixed → finding.status=fixed`。
- 发起：创建记录 + 启动独立复测子会话（verifier prompt），首条消息要求读证据、验证、保存结论。
- 工具：`explore_get_retest_context`、`explore_record_retest_result(verdict, summary, evidence)`。

### 2.5 审批

- 记录：findingId、status（pending/allowed/denied/timeout）、decisionSource（human）、reason、executionStatus（not_started/awaiting_result/not_executed/succeeded/failed/unknown）、created/decidedAt、audit。
- 语义：高危（high/critical）finding 从 pending 进入 confirmed 前生成审批请求；allowed → confirmed，denied → false_positive/ignored；timeout → 审批记录 status=timeout，finding 仍保持 pending（不静默放行）。
- 执行态映射：审批刚建 = `not_started`；allowed 且 finding 状态已写入 = `succeeded`；denied = `not_executed`；allowed 但写入失败 = `failed`；无法关联 = `unknown`。
- 入口：发现 tab 的状态变更按钮；拦截审批 tab 列表与详情。

### 2.6 会话与活动

- session 类型：mainagent（任务会话）、planner、worker（intent:<id>）、system。
- 引擎在激活时记录 childId 到节点/活动：intent.workerSessionRef、activity.sessionRef。
- transcript：`sessionQuery.listEvents(childId)` 归一化为 `{kind: text|tool_use|tool_result|result|round|user|system, tool, toolUseId, summary, detail, isError, tokens?}`。
- 步骤详情懒加载；无 token 数据时 token 字段缺省。
- steer/kill：`subagents.sendMessage` / `interrupt` / `interruptByUser`；仅运行中/暂停中的子会话可用，UI 按状态显示。

### 2.7 资产与覆盖

- 资产 = profile entity：kind（file/doc/module/dependency/section…）+ key + attrs + updatedAt。
- scope：target + 显式登记的范围实体；覆盖分母 = 命中 scope 的实体；分子 = 被 fact 锚定的实体；`scopeRows=0` → pct=null。
- 覆盖图：实体节点按 kind 分组、边为包含/引用关系（profile 可提供 parentOf）；组内折叠“还有 N 个”；未在 scope 内的连接节点灰色。
- 新增范围：登记实体/路径；移出只解除 scope 关联，保留实体。

### 2.8 播报

- 接口返回 `{items, total, page, size, edges, refs, assets}`。
- 前端映射：KIND_META（origin/task/goal/intent/fact/finding/hint/digest）、REL_LABEL（spawns/derived_from/yields/proves/covers）、STATE_META（fact/finding/hint/digest 专用）、SUMMARY_FIELDS。
- 时间轴：日期分组、HH:MM:SS、相对时间、类型圆点；第 1 页且最新在前时轮询 8s，离开后累计未读并提供“N 条新播报 · 回到最新”。

## 3. 只读 / 动作 API

| 路由 | 说明 |
|---|---|
| `GET /api/overview` | 状态、目标、约束、范围、覆盖、计数、时长/轮次/worker/失败、最近活动 |
| `GET /api/nodes?page&size&kind&state&q&order` | 播报/图分页；返回 items+edges+refs+assets |
| `GET /api/findings?severity&status&q` | 业务 finding 列表/分页 |
| `GET /api/findings/:id` | 详情（report、证据、资产、血缘） |
| `PATCH /api/findings/:id` | 改 status/severity/name（高危转 confirmed 时建审批） |
| `POST /api/findings/:id/retests` | 发起复测（去重活跃） |
| `GET /api/findings/:id/retests` | 复测历史 |
| `GET /api/retests/active` | 活跃复测轮询 |
| `GET /api/approvals?status&source` | 审批记录分页 |
| `POST /api/approvals/:id/decide` | allowed/denied + note |
| `GET /api/sessions` | planner/worker/system 台账 |
| `GET /api/sessions/:ref/events?before&limit` | transcript 反向分页 |
| `POST /api/sessions/:ref/message` | steer（仅 paused/running） |
| `POST /api/sessions/:ref/interrupt` | kill |
| `GET /api/assets?kind&coverage` | 实体清单 |
| `POST /api/assets` / `DELETE /api/assets/:id` | 登记/移出 scope |
| `GET /api/coverage` | 分母/分子/pct/byType/scopeRows |
| `GET /api/coverage-graph` | 节点+边+分组+折叠 |
| `GET /api/report?format=md|csv|json&includeAll` | 任务报告 |
| `GET /api/findings/export?format=md-single|md-zip|csv|json` | 发现导出 |
| `GET /api/tasks` | 历史任务摘要（已有） |
| `GET /api/snapshot` | 图/面板（已有） |

所有写操作需 commander 或显式角色；未知 id → 404；非法输入（非法状态值、缺字段、多余字段）→ 400。状态码只有两档：400（非法输入）/404（未知）。实现上 `webServer.register` 使用固定路径 + query 参数（如 `/api/findings?id=`），避免动态路由；上表的 `:id` 只是语义写法。

## 4. UI 信息架构

### 4.1 详情页外壳

- full-bleed：顶部 sticky 三行（标题行：任务名/ID chip/状态徽标/暂停/归档；goal 行：目标进度；tabs 行）。LLM 配置链与归档在本插件未实现，对应位置留空或隐藏，不伪造按钮。
- 10 个 tab：会话、总览、探索链路、播报板、发现、复测、测试资产、资产覆盖图、拦截审批、报告；tab 条 `h-8 rounded-lg bg-muted p-[3px]`，激活白底浮起；拦截审批待办角标（amber，99+ 封顶）。
- 内容区 `p-4 lg:p-6`，tab 之间不重置图。

### 4.2 各 tab

**会话**：左 18rem 会话列表（主 Agent/Planner/Workers/系统审计四组），右 transcript；工具调用折叠行（`工具名 + 命令 + ✓/✕`），展开看输入/输出；worker 意图右对齐气泡；内联审批卡；实时徽标；暂停/恢复/删除/重跑按钮按状态启用；无 token 显示 `—`。

**总览**：任务描述与目标（置顶）→ 目标管理（新增/编辑/删除，改动会通知并复活）→ 操作约束（allow/deny，注入 planner/worker）→ 测试范围（target + 登记实体）→ 健康统计卡 → 指标网格（时长/轮次/worker/失败/审批）→ 每轮耗时 → 最近活动。

**播报板**：日期分组时间轴；类型/关系/状态徽标；点击行展开上游/下游；8s 轮询；“回到最新”。

**发现**：列表列 = 严重度徽标、处置状态下拉（行内改）、标题、来源、证据数、发现时间；点击打开右侧 Sheet（报告、证据/PoC、资产、复测/审批记录、血缘）；按时间排序、筛选 severity/status；导出入口。

**复测**：左侧 finding 选择列表（分页），右侧该 finding 的复测记录；发起复测（notes）；状态/verdict 徽标；“查看会话”跳转 transcript；同一 finding 活跃复测防重复。

**测试资产**：按 entity kind 内嵌 tab（带计数）；表格按类型不同列；sticky 表头；新增范围 Sheet；行操作“移出”；分页；详情 Sheet。

**资产覆盖图**：按 kind 分组力导向图；节点大小/颜色按 kind；覆盖/未覆盖/范围外；折叠节点“还有 N 个 X”；图例；详情 Sheet；手动刷新。

**拦截审批**：表格（状态、finding、严重度、来源、理由、决策来源、执行状态、时间）；行展开详情（finding 证据、审批上下文）；允许/拒绝 + 备注；分页；待办角标；4 态筛选。

**报告**：任务报告 Markdown 渲染（标题“审计报告（Markdown）”），复制/下载；发现导出四格式；`includeAll` 开关；只读单卡。

### 4.3 共用 UI 构件

- `status` 单一语义源：8 tone（neutral/blue/green/amber/red/rose/violet/slate），rose 实心只给 critical；StatusBadge = 圆点 + 文字。
- 表格：sticky 表头、右侧 sticky 操作列、hover 同步、数字 tabular-nums、空值 `—`。
- 分页：左“条/页 + 区间/总数”，右 7 窗页码。
- Sheet：右侧 45vw、三段式（头/滚动体/底栏）。
- AlertDialog：破坏性操作二次确认，进行中文案，pending 禁用。
- Toast：成功“已+动词”，失败“动作失败：原因”。
- 相对时间 + 日期分组；ID/token 等宽 chip。
- 轮询：按 tab 分级（会话 SSE、总览 3s、发现 3s、播报 8s、覆盖图手动、图 20s）；JSON 签名去重；失败静默保旧值。

## 5. 引擎改动

1. 任务：派生状态、paused/queued 位、终态守卫；description/constraints/scope 字段与 CRUD；目标 CRUD 复活；约束/范围注入。
2. 意图：queued→open；失败→blocked；超时→exhausted；用户停止→stopped；删除→deleted；CAS 领取。
3. 根节点：创建 origin fact，goal 挂 spawns。
4. finding：报告 finding 时写节点+业务行；状态变更 API；高危确认建审批。
5. 复测：独立记录 + verifier 子会话；结果工具；fixed+completed 写回。
6. 审批：记录、决策、执行状态；与发现状态联动。
7. 会话：记录 childId；transcript 归一化；steer/kill 路由。
8. 资产/覆盖：scope 模型、覆盖计算、覆盖图数据。
9. 报告/导出：只收 finding；四格式。
10. 删除：软删除意图保留血缘；任务删除级联。

## 6. 通用化替换表

| ARTEX | 本插件 |
|---|---|
| 6 类资产类型 | profile 的 entity kind（code-audit: file/module/dependency；doc-research: doc/section） |
| scope 7 种（企业/域名/CIDR/ICP） | target + 登记实体/路径 |
| 流量证据（HTTP 报文） | 证据 = 锚定 fact/finding + evidence 文本 |
| retester 渗透 Agent | verifier 通用复核 Agent |
| 危险工具调用审批 | finding 确认审批（保留记录形状） |
| 继承只读 | 不做，隐藏来源任务徽标 |
| token/成本 | 无数据则 `—`；不伪造 |
| 深度利用（deepen） | 派生“深入调查”意图（parent=finding） |

## 7. 非目标

- 不复制 ARTEX 的资产库/漏洞库/攻击执行器。
- 不做任务继承、归档包、LLM 故障转移链。
- 不重复 DSH 自带工具审批。
- 不做多任务列表页改版（保留历史浮层）。

## 8. 分阶段实施

1. **P1 数据与状态**：任务派生状态、intent 8 态/CAS、origin、finding 双层、retest/approval 模型、scope；迁移旧数据读时归一。
2. **P2 UI 骨架**：status/StatusBadge、full-bleed header、tab 条、Card/Table/Pagination/Sheet/Dialog/Toast 手写等价物；修「历史」按钮基线。
3. **P3 简单 tab**：总览、发现、测试资产、资产覆盖图、报告。
4. **P4 复杂 tab**：会话 transcript、播报板、复测、拦截审批。
5. **P5 验收**：chain-demo 全链路 + 旧任务兼容 + 浏览器逐 tab 对照 ARTEX。

## 9. 验收测试

1. chain-demo 跑完：10 tab 均可打开，无报错。
2. 发现：severity 排序、状态行内改、详情 Sheet、导出四格式。
3. 复测：发起→running→completed+verdict；fixed 写回；重复发起返回既有活跃；会话可跳转。
4. 审批：高危 confirmed 触发 pending；allowed/denied 联动 finding；执行状态正确。
5. 会话：planner/worker 真实 transcript、工具折叠行、steer/kill 按状态可用。
6. 播报：日期时间轴、边/refs、未读回最新。
7. 资产/覆盖：scope 分母、未覆盖清单、覆盖图折叠节点。
8. 总览：目标增删改复活、约束注入、范围登记。
9. 报告：只收 finding、四格式、空态文案。
10. 旧任务：缺字段读时归一，不崩。

## 10. 风险

- 宿主 `sessionQuery` 事件形状与 token 字段需在 P4 首日按真实返回适配；不可用时 transcript 降级为引擎步骤，并在页面标注。
- 任务派生状态与现有 engine 直接落 running 的改造面较大，需先做兼容层。
- 9 处置态与审批联动的产品规则需在实现前用小样例确认（高危=high+critical）。
- 10 个 tab 的前端工作量大；按 P2→P3→P4 顺序，避免一次改爆。
