# ARTEX 任务详情全维度对齐设计

- 日期：2026-11-29
- 状态：待用户审阅
- 目标版本：0.6.0
- 关联：`docs/REVIEW-vs-ARTEX.md`、`docs/DESIGN.md` §17

## 1. 背景与目标

当前插件只复刻了 ARTEX 任务详情的「探索链路」一个维度。ARTEX 有 10 个 tab：会话、总览、探索链路、播报板、发现、复测、测试资产、资产覆盖图、拦截审批、报告。

目标：在现有「探索」一级视图内补齐其余 9 个维度，复用现有数据（tasks/nodes/entities/edges/activities），同时修掉头部「历史」按钮与暂停/继续/停止不在同一基线的问题。

## 2. 范围

### 做

- 10 个二级 tab（探索链路保持现状）。
- finding 的复核（verification）与审批（approval）两维状态。
- 会话台账（planner/worker sessionRef、状态、耗时、关联意图）。
- 播报板（activities 时间流）。
- 测试资产表与资产覆盖图（实体节点图）。
- 总览（健康概览 + 基础指标 + 每轮耗时）。
- 报告过滤（默认只含 approved 且非 refuted）。
- 头部按钮行对齐修复。

### 不做

- ARTEX 的资产库/漏洞库/攻击执行器。
- 消息总线、token/成本计量（已移除 token 预算）。
- 单 worker steer/kill 的强制实现：仅在宿主 `subagents` 暴露对应能力时启用，否则只读降级。
- 多任务创建表单、任务列表页（已有 `/api/tasks` 与历史浮层）。

## 3. 决策记录

| # | 决策 | 结论 |
|---|---|---|
| D1 | 范围 | 全量 10 个 tab，含「复测」「拦截审批」的通用化改造 |
| D2 | 复测语义 | 自动复核意图：finding 派生 retest intent，worker 写 verdict |
| D3 | 审批语义 | 发现确认闸门：pending → approved/rejected，报告默认只收 approved |
| D4 | 会话 | 台账 + 能力探测下的 steer/kill；不支持则只读并说明 |
| D5 | 播报板 | 活动时间流，按类型筛选，不做人工广播 |
| D6 | 覆盖图 | 实体节点图，按 kind 分组，覆盖/未覆盖着色 |
| D7 | 布局 | 「探索」视图内二级 tab，顶部共享状态/控制条 |
| D8 | 数据层 | 混合：snapshot 保留；新增分 tab 只读路由；客户端按需懒加载 |
| D9 | 总览 | 健康概览 + 基础指标 + 监控仪表盘（每轮耗时、并发、失败率） |
| D10 | finding 状态 | 两维正交：verification 与 approval |

## 4. 数据模型

### 4.1 finding payload 扩展

| 字段 | 取值 | 默认 | 写入方 |
|---|---|---|---|
| `verification` | `unverified` / `verified` / `refuted` | `unverified` | `explore_record_verdict` |
| `approval` | `pending` / `approved` / `rejected` | `pending` | `/explore approve|reject` |
| `verifiedBy` | retest intent id | 空 | verdict 工具 |
| `verifiedAt` | ISO 时间 | 空 | verdict 工具 |
| `approvedAt` | ISO 时间 | 空 | 审批命令 |
| `note` | 备注 | 空 | 审批命令/复核 |

读时归一：旧 finding 缺字段按 `unverified` / `pending` 处理，不批量改写存储。所有 finding 默认 `pending`；高/严重度只在审批队列中置顶，不改变默认值。审批是显式人工动作，不会因为复核通过而自动批准。

### 4.2 复核意图

- intent `payload.retestOf = findingId`，`parents=[findingId]`，`derived_from` 边由现有 create 路径写入。
- 命令 `/explore retest <findingId> [note]` 创建该意图（task 会话或 planner 均可触发；命令面仅 task 会话）。
- worker prompt 检测到 `retestOf` 时，结束前必须调用 `explore_record_verdict`。

### 4.3 会话台账

- `activities` 增加 `sessionRef`（`startActivation` 的 childId）与 `round`。
- `/api/sessions` 从 activities 聚合：角色（planner/worker）、sessionRef、关联 intent、开始/结束、耗时、最近状态。
- 不新增存储表。

## 5. 只读 API

| 路由 | 参数 | 返回 |
|---|---|---|
| `GET /api/overview` | `sessionId` | 状态、目标、覆盖、图计数、时长/轮次/worker 次数/失败数/审批计数、每轮耗时、最近活动 |
| `GET /api/findings` | `sessionId`, `severity`, `verification`, `approval` | findings 列表（含两维状态、证据、时间） |
| `GET /api/assets` | `sessionId`, `kind`, `coverage=covered|uncovered` | 实体列表、锚定证据数、是否覆盖、更新时间 |
| `GET /api/sessions` | `sessionId` | 会话台账 |
| `GET /api/activities` | `sessionId`, `since`, `limit` | 活动流（默认 100，最大 500） |
| `GET /api/report` | `sessionId`, `format=md|csv|json`, `includeUnapproved` | 报告/导出；默认过滤未批准与 refuted |
| `GET /api/tasks` | `limit` | 任务摘要（已有） |
| `GET /api/snapshot` | `sessionId` | 图/面板快照（已有） |

错误约定：未知 session/task → 404；参数非法 → 400；方法非 GET → 405。

## 6. UI 信息架构

### 6.1 布局

```
┌ 状态 · profile · 目标目录 · 轮次/意图/事实/发现/覆盖 ─────────────┐
│ [暂停] [继续] [停止] [历史]                 报告路径…              │  ← 单一 flex 行，统一高度
├ 会话 | 总览 | 探索链路 | 播报板 | 发现 | 复测 | 测试资产 | 覆盖图 | 审批 | 报告 ┤
│                         当前 tab 内容                             │
└──────────────────────────────────────────────────────────────────┘
```

- 一级 tab 仍是「探索」，二级 tab 横排、可横向滚动。
- `controlButtons()` 去掉自带 `marginBottom`；父行 `alignItems:center`；所有按钮 `height:28px; padding:0 10px`。

### 6.2 各 tab

| tab | 内容 |
|---|---|
| 会话 | planner/worker 台账表；行展开最近活动；宿主支持时显示 steer/kill |
| 总览 | 健康卡（状态/目标/覆盖）+ 指标网格（时长、轮次、worker 次数、失败、审批）+ 每轮耗时条 + 最近活动 + 报告入口 |
| 探索链路 | 现有卡片图，不变 |
| 播报板 | 类型筛选的活动时间流，点击展开 |
| 发现 | 表格：severity / verification / approval / 标题；展开证据；操作复核、批准、驳回；导出 md/csv/json |
| 复测 | 按 finding 分组的复核批次：intent、worker session、状态、verdict、证据；发起复核 |
| 测试资产 | 实体表：kind/key、锚定证据数、覆盖、更新时间；筛选；点击看锚定事实 |
| 资产覆盖图 | 实体节点按 kind 分组，覆盖/未覆盖着色，缩放/拖拽，点击详情 |
| 拦截审批 | approval=pending 队列，按 severity 排序；批准/驳回 + 备注 |
| 报告 | 现渲染 markdown、复制/下载、includeUnapproved 开关 |

### 6.3 刷新与状态

- 探索链路 2s；播报板 3s；总览 5s；其余进入时加载 + 手动刷新。
- 每个 tab 独立「加载中 / 空态 / 错误+重试」，互不影响。
- 切换 tab 保留图的位置与缩放。

## 7. 引擎与工具改动

1. engine：`dispatchWorker`/`activatePlan` 记录 `sessionRef` 与 `round` 到 activity。
2. tools：新增 `explore_record_verdict`（worker-only）；`explore_start`/命令预算不变。
3. commands：新增 `retest`、`approve`、`reject` 子命令；审批仅 task 会话。
4. 报告：主报告过滤 `approved && verification!='refuted'`，附录其余；`includeUnapproved` 全量。
5. 图：finding 卡片副标题显示 `verified/refuted/approved` 状态。
6. 兼容：旧数据读时归一。

## 8. 降级与边界

- 宿主无 steer/kill：会话 tab 只读，显示「当前宿主不支持单 worker 控制」。
- 会话无 sessionRef 的旧活动：台账按轮次归组，标注「未知会话」。
- 审批/复核不改变任务收敛（goal 证明与覆盖仍以节点为准）。

## 9. 测试与验收

1. 回归：chain-demo 现有流程（图、digest、报告）不退化。
2. 复核：对 finding 发 retest → 新 intent + worker verdict → 复测 tab 与 finding 状态一致。
3. 审批：approve/reject → 报告主/附录、CSV/JSON 一致。
4. API：6 个新路由 200/400/404/空态。
5. 会话：planner 与 worker 都出现在台账，sessionRef 可追溯到 activity。
6. UI：10 tab 切换、空态/错误、刷新策略、按钮行对齐；浏览器手工验收。
7. 兼容：旧任务无新字段可正常打开各 tab。

## 10. 风险

- steer/kill 依赖宿主能力，无法保证；已设计降级。
- 10 个 tab 的前端工作量较大，按「数据层 → 简单 tab（总览/资产/审批/报告）→ 会话/播报/覆盖图」分阶段实施。
- 审批状态与报告过滤可能让旧报告数量变少；附录与 `includeUnapproved` 缓解。
