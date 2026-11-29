# ARTEX 后端（Go）概念模型 · 状态机 · 接口 — 逆向记录

> 读取对象：`E:\ARTEX`（`db/` · `server/` · `agent/` · `report/` 为主，前端仅用于确认「播报板」数据来源）
> 方式：**纯静态只读**（未运行、未构建；除本文件外未修改任何文件）
> 路径前缀约定：下文 `db/...`、`server/...`、`agent/...`、`report/...`、`web/...` 均相对 `E:\ARTEX\`；行号取自当前工作树快照
> 记录时间：2026-11-29

---

## 0. 结论速览

1. **权威状态在 SQL CHECK 里，业务白名单在 Go 里**：`exploration_nodes` 的 `ck_node_state` 用一条 CHECK 同时约束 7 种 kind 的状态集合（`db/schema.sql:185-193`），而 `findings.status`/`severity`/渠道 `kind` 刻意**不加** DB 约束，只在 server 侧白名单校验（`db/schema.sql:1094-1096`、`db/findings.go:53-60`）。复刻时必须把两处合并成一张真源表，否则会出现「DB 允许、UI 有词条、后端写入拒绝」的三方漂移。
2. **任务生命周期是 `status` + 三个正交布尔/时间字段**：`status(created|running|paused|done|failed|timeout)` × `paused` × `queued`，UI 展示的是**派生状态** `resolvedTaskStatus`（多出 `queued`），不是 DB 的 `status`（`server/server.go:1070-1091`）。更反直觉的是：这一列**实际只落 `created` 与终态**，普通任务跑完整个探索期仍是 `created`，「运行中」由引擎态派生；只有「终态任务被复活」才会真的写入 `running`（`server/goals.go:184-193`、`server/server.go:1086-1087`）。
3. **意图（intent）是唯一有 8 个状态、且带 CAS 边界的东西**：`open/running/paused/done/blocked/exhausted/stopped/deleted`，所有迁移都走 `CompareAndSetIntentState`（`db/exploration.go:363-373`、`server/engine.go:479-488`），`deleted` 是**假删除**（保留节点与血缘），真删除是另一条 `CancelIntent` 路径（`db/exploration.go:434`）。
4. **审批有双层状态**：`intercept_pending.status(pending|allowed|denied|timeout)` 是**决策层**，`audit.execution_status` 是**执行层**（`not_started|awaiting_result|succeeded|failed|unknown|not_executed`）；两者分开是因为「批准了但工具还没跑/跑失败/根本没执行」必须能区分（`db/intercept_detail.go:76-97`、`intercept/trace.go:125-180`）。
5. **播报板不是独立表/接口**：它就是 `/api/exploration/nodes` 的分页（`items+total+edges+refs+assets`），语义全靠前端 `KIND_META / STATE_META / REL_LABEL / SUMMARY_FIELDS` 四张映射表 + `viewKind` 重映射（`server/server.go:2532-2604`、`web/src/app/(main)/function/tasks/detail/_tabs/broadcast-tab.tsx:44-142`）。
6. **继承是只读快照，不是实时视图**：`task_relations` 只在创建时写入（`server/server.go:1452,1481-1499`），读取端一律打 `inherited=true` + `source_task_id`，且**只有终态（done/blocked/exhausted/stopped）的源意图**可见（`db/exploration_sources.go:74-81,161-183`）。

---

## 1. 代码分层与权威数据源

| 层 | 目录 | 职责 | 权威性 |
|---|---|---|---|
| Schema | `db/schema.sql` | 单文件幂等 DDL（建表 + `ALTER ... IF NOT EXISTS` 补列 + 约束重建 DO 块），启动时整份执行 | **表结构唯一真源** |
| 存储层 | `db/*.go` | `DB`（全局）+ `ExplorationStore`（按 exploration 分域）两套入口；状态常量与 CAS 原语在这里 | **状态转移唯一真源** |
| 编排层 | `server/engine.go` `manager.go` `goals.go` | 并发准入、planner/worker 循环、意图状态落库、超时收尾 | 运行时状态机 |
| 协议层 | `server/server.go`（主路由表 `:655-933`）+ 各 `*_api.go` / `*_workflow.go` / `finding_traffic.go` / `side_questions.go`（子路由注册） | HTTP（Go 1.22 `mux` pattern routing）、DTO 转换 | 对外契约 |
| 提示/工具层 | `agent/*.go` | 提示词模板、`CoreTool` 定义、写图谱的具体 payload 形状 | 概念语义（payload 键名） |
| 渲染层 | `report/*.go` | Markdown / CSV 渲染（无 IO，纯函数） | 报告格式 |
| 前端语义层 | `web/src/lib/status.ts` `types.ts` | 状态 → 中文标签/色调的唯一映射 | **UI 语义真源** |

两个必须记住的域划分：

- **`tasks` 1:1 `explorations`**：任务即一次探索，`tasks.exploration_id UNIQUE → explorations(id) ON DELETE RESTRICT`（`db/schema.sql:511-512`）。任务的所有图数据挂在 `exploration_id` 上，`task_id` 只是注册表。
- **`activity`（任务内）vs `conversation_activities`（会话内）**：两张**结构几乎相同**的表（`db/schema.sql:298-315` vs `970-985`），区别是前者多 `node_id / metadata / main_seg`，后者多 `conversation_id`。前端用同一个渲染器（`server/conversations.go:303-305,343`）。

---

## 2. 任务（Task）生命周期

### 2.1 一句话定义

**任务 = 一个用户可见的渗透作业单元，1:1 绑定一个探索图（exploration），状态由「持久化 status + 暂停位 + 排队位」三者共同表达，UI 只信派生结果。**

### 2.2 关键字段

| 字段 | 取值/类型 | 语义 | 证据 |
|---|---|---|---|
| `status` | `created\|running\|paused\|done\|failed\|timeout` | 持久化生命周期；**只有终态 3 值**算结束 | `db/schema.sql:513-514`、`db/tasks.go:72-76` |
| `paused` | bool | 用户暂停位；暂停**不改** `status` | `db/schema.sql:515`、`server/manager.go:1235-1265` |
| `queued` / `queued_at` / `queue_mode` | bool / ts / `bootstrap\|resume\|''` | 并发上限排队；`queued_at` 决定 FIFO 次序 | `db/schema.sql:516-518,552-553` |
| `timeout_seconds` / `first_run_at` / `deadline_at` | int / ts / ts | 任务级墙钟；`deadline = first_run_at + timeout`，**首次真正运行才盖戳** | `db/schema.sql:524,528-529`、`server/manager.go:1345-1377` |
| `plan_heartbeat_seconds` | int，下限 600 | planner 静置心跳 | `db/tasks.go:83`、`db/tasks.go:127`（注意见 §12.3 矛盾） |
| `coverage_enabled` | bool 默认 true | 覆盖度功能总开关（关掉后工具都不可见） | `db/schema.sql:526`、`db/task_scope.go:291-300` |
| `archived_at` / `deleted_at` / `completed_at` | ts / ts / ts | 冷归档戳 / 软删戳 / 终态完成戳 | `db/schema.sql:530-532` |
| `pinned_at` / `category_id` / `name` | ts / fk / text | 列表展示元数据（`name` 空则回退 description） | `db/schema.sql:527,508,507` |
| `llm_profile_id` / `active_llm_profile_id` / `llm_chain_revision` | fk / fk / bigint | 任务级 LLM 故障转移链 | `db/schema.sql:519-521`、`db/task_context.go:69-104` |
| `company_id`（遗留）+ `task_scope(kind=company)` | fk / 关系表 | 企业归属：**新语义走 `task_scope`**，列保留兼容 | `db/schema.sql:522,742` |

`Task` 的 Go 结构体见 `db/tasks.go:13-53`（含 `LLMFailoverState`、`SourceTaskIDs`、`CoverageEnabled`）。

### 2.3 状态转移表（持久化 `status`）

> **关键反直觉点（务必先读）**：`tasks.status` 实际只会被写成 **`created` / 终态 / `running`（仅复活后的任务）**。全新任务跑完整个探索期，DB 里仍是 `created`——「运行中」是**引擎态派生**出来的（`Started && ReadyFor`），不是落库值。
> 证据：`server/goals.go:184-193`（`status := lifecycle.Status; if wasTerminal { status = "running" }`）、`server/server.go:1086-1087`；全仓只有 `ApplyTaskAdmission`（`server/manager.go:1167`）与 `SetStatus`（`db/tasks.go:480`，实参只有 done/timeout）写这一列。

| 从（持久化） | 到（持久化） | 触发 | 证据 |
|---|---|---|---|
| — | `created` | `CreateTaskWithOptions` 建行（默认值） | `db/schema.sql:513`、`db/tasks.go:218-233` |
| `created` | `created`（**不变**） | 首次启动：`ApplyTaskAdmission` 原样回写；UI 靠引擎 `Started+Ready` 派生为 `running` | `server/goals.go:184-193`、`server/server.go:1086-1087` |
| `created` | `created` + `queued=true, queue_mode=bootstrap\|resume` | 并发满 / 无可用 LLM / 已有更早的排队任务 | `server/goals.go:172-174,200-212`、`server/manager.go:1166-1193` |
| `any(非终态)` | 同 status + `paused=true, queued=false, queued_at=NULL` | 用户暂停（`ApplyTaskPause`，**不写 status**）；解除排队另有 `Dequeue`（`server/manager.go:1316`） | `server/manager.go:1243-1247`、`db/tasks.go:458-467` |
| 终态 | `running` | **复活**（唯一真正写 `running` 的路径）：加/改目标、重跑 blocked、漏洞深入利用 | `server/goals.go:179-187`、`server/goals.go:355-362` |
| `created` \| `running` | `done` | ①planner 判定 met ②goalless 分支 frontier 抽干 ③超时收尾时终局判定 met | `server/engine.go:886-890,845-856`、`server/engine_timeout.go:214-217` |
| `created` \| `running` | `timeout` | deadline 协调器收尾且终局判定未 met | `server/engine_timeout.go:205-218` |
| — | `created` + `archived_at` | 冷归档（只打戳，不改 status） | `db/schema.sql:560`、`server/task_archives.go:117` |
| `created` \| `running` | `failed` / `paused` | **无写入点**（`failed` 被 `IsTerminal` 认可但无生产写入；`paused` 仅存在于 CHECK 与派生层，见 §12.3） | `db/tasks.go:74-76`、`db/schema.sql:513-515` |

**终态守卫**：终态只能被「第一个写者」占用——`SetTerminalStatusGuarded` 带 `WHERE status NOT IN ('done','failed','timeout')`，用于 done↔timeout 竞态（`db/tasks.go:489-499`、`server/manager.go:1379-1404`）。`ApplyTaskAdmission` 同样用 `WHERE ... AND status=$6`（期望状态）做 CAS，防止复活踩到并发终态（`server/manager.go:1192-1197`）。

**UI 派生状态**（`server/server.go:1070-1091`）：终态原样；`queued→"queued"`；`paused→"paused"`；`LLM 链耗尽但引擎仍在→"running"`；就绪且已启动→`"running"`；否则 `"created"`。前端的 7 个任务状态词条见 `web/src/lib/status.ts:49-57`。

### 2.4 启动/暂停/恢复/停止 —— 接口

| 动作 | 接口 | 实现要点 | 证据 |
|---|---|---|---|
| 启动/复活/续跑 | `POST /api/tasks` → `launchTask` → `admitTask("bootstrap")` | 先 seed 根资产 + 可选种子意图，再异步拆目标、最后 `engine.Run` | `server/server.go:1462`、`server/goals.go:28-66` |
| 暂停 | `POST /api/tasks/{id}/control {action:"pause"}` | 终态拒绝；已暂停拒绝；先 `engine.Pause`（取消在跑 run）再原子落库；顺带取消主 Agent 当前回合 | `server/task_control.go:102-137` |
| 恢复 | 同上 `{action:"resume"}` | 仅 `paused` 可恢复；返回 `queued` 或 `running`；超时复活要清 settling 门 | `server/task_control.go:138-144`、`server/goals.go:194-199` |
| 批量暂停/恢复 | `POST /api/tasks/control/batch` | 1–100 个，逐项返回 ok/error | `server/task_control.go:246-287` |
| 停止 | 无独立「停止任务」：**暂停**即停止运行；**删除**走 delete barrier（先栅栏、再取消 planner/worker/主 Agent、最后删库） | 删除是不可逆的强制终止，不是状态迁移 | `agent/cancelcause.go:34-35`、`server/manager.go:1442-1449` |
| 设为活跃 | `POST /api/active` | 排队中的任务只切换查看，不启动引擎 | `server/server.go:1093-1109` |

并发准入是**单一入口**：`admitTask → admitTaskWhen`，在 `concMu` 下重解析 handle、安装执行栅栏、CAS 提交、再决定排队或启动（`server/goals.go:110-215`）。FIFO 补位在 `reconcileConcurrency`（`server/goals.go:253-347`）。

### 2.5 超时收尾（settle）

`deadlineCoordinator` 轮询 `deadline_at`（绝对墙钟，暂停期间照走），到点进 `settleTask`：标记 settling → 等在跑 run drain（宽限后硬取消）→ **终局一轮 planner**（注入超时词、只判定不产新意图）→ 带守卫落 `done|timeout`（`server/engine_timeout.go:151-227`）。被收尾打断的意图归 `exhausted` 而非 `blocked`（`server/engine.go:1100-1108`）。

### 2.6 归档 / 还原 / 删除

表 `task_archives`（1:1 任务，`task_id UNIQUE`）只存**冷元数据**，完整载荷是 `data/archives/tasks/task-<id>-<archive>.tar.zst`（`db/schema.sql:568-602`、`server/task_archive_package.go:88-89`）。

| 状态 | 含义 | 证据 |
|---|---|---|
| `archive_queued → archiving → ready` | 归档队列/执行/就绪 | `db/task_archives.go:29-32,371-396` |
| `archive_failed` | 归档失败（可重试：只会从 failed 重排） | `db/task_archives.go:293-298` |
| `ready → restore_queued → restoring → (任务复活)` | 还原 | `db/task_archives.go:314-322`、`db/task_archives_restore.go:143-161` |
| `ready → delete_queued → deleting → (行删除)` | 删包 | `db/task_archives.go:324-356` |
| 崩溃恢复 | `archiving→archive_failed`、`restoring→restore_queued`、`deleting→delete_queued` | `db/task_archives.go:358-366` |

配套字段：`phase/progress(0-100)/error/warnings[]/format_version(默认2)/sha256/original_size/compressed_size/remaining_timeout_seconds/data_counts/aggregate_stats/source_task_ids[]`（`db/schema.sql:579-597`）。

**归档前置条件**：任务必须 `paused` 或终态；排队中的任务必须先暂停；被下游任务继承时会被阻塞（`ArchiveBlockedBy`）（`db/task_archives.go:43-46,83-90`、`server/dto.go:74-85`）。接口：`/api/tasks/{id}/archive`、`/api/task-archives/{id}/restore|DELETE`、三个 `batch`（`server/server.go:694-701`）。

### 2.7 目标管理（goal CRUD）与「复活任务」

| 动作 | 接口 | 是否复活 | 是否通知 planner | 证据 |
|---|---|---|---|---|
| 列出 | `GET /api/tasks/{id}/goals` | — | — | `server/goals_api.go:18-30` |
| 新增 | `POST .../goals {text, vulnclass}` | **是**（`reviveTask`） | 是（`NotifyGoal`） | `server/goals_api.go:34-79` |
| 编辑 | `PATCH .../goals/{gid}` | **是** | 是（`NotifyGoalEdited`） | `server/goals_api.go:83-135` |
| 删除 | `DELETE .../goals/{gid}` | **否**（产品决策） | 是（`NotifyGoalDeleted`） | `server/goals_api.go:137-172` |

目标节点挂在任务根（`state=origin` 的 fact）下，关系 `spawns`；`UpdateGoalPayload`/`DeleteGoal` 都**限定 `kind='goal'`**，无法误改意图/事实（`db/exploration.go:276-305`、`server/goals_api.go:68-70`）。

「复活」的机制本质：终态任务的 planner/worker 循环已被终态门短路，单纯 `Notify` 唤不醒，必须 `SetStatus(running)` + 解除暂停 + 必要时排队（`server/goals.go:349-362`）。

### 2.8 约束（constraints）

**一句话**：运维/模型共同维护的**自由文本 allow/deny 操作边界**，每轮注入 planner/worker 系统提示，本身不是硬闸门。

| 字段 | 取值 | 证据 |
|---|---|---|
| `kind` | `allow\|deny`（CHECK） | `db/schema.sql:290` |
| `text` | 自由文本 | `db/schema.sql:291` |
| `origin` | `goals\|human\|system`（拆解器 / UI / 系统） | `db/constraints.go:15` |

- 排序固定：`ORDER BY (kind='deny'), id` → allow 在前（`db/constraints.go:21-25`）。
- 注入开关两个 settings：`constraints_inject_planner` / `constraints_inject_worker`，默认开（`server/constraints_api.go:18-31`）。
- 接口：`GET/POST/PATCH/DELETE /api/tasks/{id}/constraints[/{cid}]`，**增删改都不通知 planner**（下一轮自然读库）（`server/constraints_api.go:12-15,33-153`）。
- 表键是 `exploration_id` 而非 `task_id`（`db/schema.sql:289`）——重测时注意跨层键不一致。

### 2.9 范围（scope：授权边界 = 覆盖度分母）

见 §7.4（与资产强耦合），此处只记任务侧语义：`task_scope` 行 3 个来源 `auto|agent|manual`（`db/schema.sql:746`）、7 种 kind `company|root_domain|subdomain|ip|cidr|icp|keyword`（`db/schema.sql:741`）；接口 `GET/POST/DELETE /api/tasks/{id}/scope[/{sid}]`（`server/server.go:717-719`）。

---

## 3. 探索图：节点与状态机

### 3.1 图原语

| 表 | 主键/约束 | 语义 | 证据 |
|---|---|---|---|
| `explorations` | `id`；`status open\|achieved\|failed`；`round_no` | 一次探索的根，任务 1:1 | `db/schema.sql:153-165` |
| `exploration_nodes` | `id`；`kind`+`state` 由 `ck_node_state` 约束 | 黑板节点，7 种 kind | `db/schema.sql:170-193` |
| `exploration_edges` | `(exploration_id,src,rel,dst)` 主键、禁自环 | 5 种语义关系 | `db/schema.sql:248-257` |
| `exploration_anchors` | `(node_id,asset_id)` | 节点 ↔ 资产的血缘 | `db/schema.sql:276-280` |
| `activity` | 自增 id 作游标 | 执行步骤流水 | `db/schema.sql:298-339` |

**关系语义（复刻时最容易错的一处）**：`spawns`(派生/父子)、`derived_from`(意图链)、`yields`(意图产出事实/漏洞)、`proves`(事实证明目标)、`covers`(digest 折叠成员)。定义在 `db/constants.go:34-39`，中文标签在前端 `web/.../broadcast-tab.tsx:98-104`。

### 3.2 节点类型（kind）

| kind | 中文（播报/图） | 语义 | payload 关键键 | 证据 |
|---|---|---|---|---|
| `fact` | 事实 | worker 探索结论（含**否定结论**）；`state=origin` 是任务起点 | `summary, detail?, evidence, confidence`（origin 额外带 `description, goal`） | `db/constants.go:8,26`、`agent/tools.go:1321-1330`、`db/tasks.go:186-190` |
| `goal` | 目标 | 任务目标；LLM 拆解或人工追加 | `text, vulnclass` | `db/exploration.go:276-290`、`server/dto.go:212-244` |
| `intent` | 意图 | 一条探索方向，worker 领取执行 | `summary, asset_ids?`（`priority` 是**列**不是 payload；`parent_ids` 只决定边） | `db/exploration.go:220-226`、`agent/tools.go:1021-1069` |
| `finding` | 漏洞 | 确认漏洞的**节点镜像**（真源在 `findings` 表） | `vulnclass, name, severity, summary, evidence{by,poc}` | `db/finding_traffic.go:364-369` |
| `hint` | 提示 | 人类/主 Agent 的战略提示 | `text, asset_ids?, traffic_refs?` | `agent/tools.go:1415-1438,1617-1620` |
| `digest` | 压缩 | 冷节点无损折叠（成员保留，可按 id 展开） | `body, member_ids, generation, signature` | `db/constants.go:11,17-20`、`db/digest.go:122-147` |
| `begin` | 起点（**已废弃**） | 旧版任务根，新任务改用 `fact+state=origin` | — | `db/constants.go:5`、`db/tasks.go:181-185` |

**两条图不变量（复刻时不能只搬表结构）**：

1. **意图只能锚在「已确认知识」上**：`parent_ids` 里的每个 id 必须是本任务或直接源任务的 `fact`/`finding`，挂到 intent/goal/hint 上直接报错；留空则兜底连 `origin` fact（`agent/tools.go:1028-1046`）。
2. **意图的资产绑定要过资产拦截**：`asset_ids` 命中拦截规则时该意图**禁止下发**（不是运行时再拦）（`agent/tools.go:1051-1065`）。

### 3.3 逐类型状态机（DB 层约束）

| kind | 合法状态（CHECK 原文） | 证据 |
|---|---|---|
| `begin` | `open` | `db/schema.sql:186` |
| `intent` | `open, running, paused, done, blocked, exhausted, stopped, deleted` | `db/schema.sql:187,232` |
| `goal` | `open, met, abandoned` | `db/schema.sql:188,233` |
| `fact` | `confirmed, dismissed, origin` | `db/schema.sql:189,234` |
| `finding` | `confirmed, dismissed` | `db/schema.sql:190,235` |
| `hint` | `active, consumed` | `db/schema.sql:191,236` |
| `digest` | `active, superseded` | `db/schema.sql:192,237` |

### 3.4 转移表

**goal**

| 从 | 到 | 触发 | 证据 |
|---|---|---|---|
| `open` | `met` | `prove_goal(goal_id, evidence_id)`：连 `proves` 边 + 置 met；全部 met 时自动判任务完成 | `agent/tools.go:1157-1203` |
| `open` | `met`（全局收口） | `goal_met`：绕过逐条证明直接收官 | `agent/tools.go:1205-1215` |
| * | （行删除） | `DELETE /goals/{gid}` 硬删（边/锚点 CASCADE，activity 置 NULL） | `db/exploration.go:296-305` |
| — | `abandoned` | 只有库约束允许，**无写入路径**（见 §12.3） | `db/schema.sql:188` |

**intent**（完整表见 §3.5）

**fact**

| 从 | 到 | 触发 | 证据 |
|---|---|---|---|
| — | `origin` | 建任务时唯一一条根事实 | `db/tasks.go:191-194` |
| — | `confirmed` | worker `record_fact`：`AddNode(fact, payload, 5, "confirmed", worker, asset_ids)`，并连 `intent --yields--> fact` | `agent/tools.go:1342-1348,1354` |
| `confirmed` | `dismissed` | 只能由通用 `SetNodeState` 改（无专用接口/UI 入口） | `db/exploration.go:268-271` |

**finding（节点侧）**

| 从 | 到 | 触发 | 证据 |
|---|---|---|---|
| — | `confirmed` | `report_finding` 落库即 confirmed | `db/finding_traffic.go:366-367` |
| `confirmed` | `dismissed` | 通用 `SetNodeState`（未接 UI；处置状态改的是 `findings.status`） | `db/exploration.go:268-271` |

**hint**

只有 `active` 有写入路径；`consumed` 在 schema/TS/UI 有词条但**后端无任何写入点**（grep `consumed` 仅命中 schema、`types.ts:411`、mock、`broadcast-tab.tsx:120`）。

**digest**

| 从 | 到 | 触发 | 证据 |
|---|---|---|---|
| — | `active` | `AddDigest`（同时写 `covers` 边） | `db/digest.go:122-147` |
| `active` | `superseded` | 大压缩：`SupersedeDigests` 原子「删 covers 边 + 置 superseded」 | `db/digest.go:201-221` |

digest 的驱动量：`explorations.round_no`（每轮 planner +1）、`cold_since_round`（去抖）、`content_version`（成员变更使缓存失效）（`db/schema.sql:165,198-202`、`db/digest.go:17-105`）。

### 3.5 intent 全生命周期（最复杂的一个）

**一句话**：意图是「一条待执行/在执行/已结束的探索方向」，是 planner→worker 之间唯一的工作单元，也是 8 个状态里唯一需要 CAS 的地方。

| 状态 | UI 标签/tone | 含义 | 证据 |
|---|---|---|---|
| `open` | 待领 / slate | 在 frontier，等 worker 领取 | `web/src/lib/status.ts:35` |
| `running` | 执行中 / blue | 已被某个 `work#N` 领取（`owner` 写入） | `db/exploration.go:1173-1181` |
| `paused` | 已暂停 / amber | 用户中断；可从 transcript 续跑 | `web/src/lib/status.ts:37` |
| `done` | 已完成 / green | 正常结束 | `server/engine.go:1135` |
| `blocked` | 执行出错 / red | 模型/API/网络故障重试用尽（**不是**目标拦截） | `server/engine.go:1137-1138` |
| `exhausted` | 预算耗尽 / violet | 撞步数上限或运行超时，只写回部分结果 | `server/engine.go:1139-1145` |
| `stopped` | 已停止 / slate | planner `kill_work`、任务判完成、或历史软删 | `server/engine.go:1112-1129` |
| `deleted` | 已删除 / slate | **用户假删除**，保留节点与全部产出，原因入 `delete_reason` | `db/exploration.go:389-426` |

转移表（每条都经 `CompareAndSetIntentState(expected→next)`）：

| 从 | 到 | 触发（代码路径） | 证据 |
|---|---|---|---|
| `open` | `running` | `ClaimIntent`（`WHERE state='open'` 原子领取） | `db/exploration.go:1173-1181` |
| `running` | `paused` | 用户暂停意图（`AbortWorkPausedByUser`）/ 取消前的栅栏 | `server/engine.go:1068-1077,1078-1089` |
| `running` | `open` | ①任务被用户暂停（回退 frontier，续跑从 transcript）②领取后立即发现 ctx 已取消 | `server/engine.go:989,1094-1098`、`agent/cancelcause.go:46-53` |
| `running` | `exhausted` | ①`ReasonMaxTurns` ②`ReasonTimeout` ③超时收尾硬取消 | `server/engine.go:1139-1145,1102-1108` |
| `running` | `stopped` | ①planner `kill_work` ②任务已判 done 时被 `cancelExec` | `server/engine.go:1112-1129`、`agent/cancelcause.go:38-39,44-45` |
| `running` | `blocked` | 执行返回 err（LLM 配额耗尽时额外写 `blocked_reason='llm_quota_exhausted'`） | `server/engine.go:1136-1148`、`db/task_context.go:11,562-567` |
| `running` | `done` | 正常结束 | `server/engine.go:1135,1149` |
| `paused` | `running` | 用户在会话里发消息 → `runDetachedIntent`（**不经 open**，避免与 pool 抢） | `server/engine.go:1159-1171`、`server/intent_intervention.go:127-138` |
| `paused` | `open` | 用户点「恢复」 | `server/task_control.go:190-202` |
| `open\|running\|paused` | `deleted` | 软删除（必须填原因；同时删除该意图的旁路问答会话） | `db/exploration.go:405-417` |
| `blocked\|exhausted\|stopped` | `open` | 「重跑」`ReopenIntent` / 批量 `ReopenBlockedIntents` | `db/exploration.go:326-349` |
| *（任意态） | 行删除 | 硬删除 `CancelIntent`：连带「仅由它支撑」的独占子孙，goal 与 origin fact 永不删 | `db/exploration.go:428-434` |

**取消的两种模式**（`POST /api/tasks/{id}/intents/{iid}/control {action:"cancel", reason, mode}`）：

- `mode="soft"`（默认）→ `SoftDeleteIntent`，返回 `state:"deleted"`；
- `mode="hard"` → `CancelIntent`（真删，含 token rollup 保留不可逆计量）→ 返回 `state:""` + `deleted:{intents,facts,findings,activities}`（`server/task_control.go:203-239`、`db/exploration.go:378-383`）。

**worker 侧干预接口**

| 动作 | 接口 / 函数 | 前置条件 | 证据 |
|---|---|---|---|
| 暂停/恢复/删除意图 | `POST /api/tasks/{id}/intents/{iid}/control` | 继承意图 → 409 只读；pause 仅 running；resume 仅 paused；cancel 需 reason | `server/task_control.go:166-243` |
| 向暂停的 worker 注入消息 | `POST /api/tasks/{id}/intents/{iid}/messages {message, request_id}` | 意图必须 `paused`；任务不能 paused/queued/终态/settling；≤4000 字 | `server/intent_intervention.go:38-146` |
| 重跑单条 | `POST .../intents/{iid}/rerun` | 仅 blocked/exhausted/stopped；失败会回滚 | `server/server.go:1194-1234` |
| 批量重跑 blocked | `POST .../intents/rerun-blocked` | 同上，批量回滚 | `server/server.go:1238-1285` |
| planner 中途纠偏（非 HTTP） | `engine.SteerWork(intentID, msg)` | 必须有该意图在跑 | `server/engine.go:490-507` |

守护关系：`owner` 记录领取者；`blocked_reason` 只在 blocked 时有值；`delete_reason` 只在 deleted 时有值；`completed_at` 由 `SetIntentState` 对 4 个终态盖戳、回到 open/running 时清空（`db/exploration.go:351-358`）。

---

## 4. finding（漏洞）

### 4.1 一句话定义

**finding 是「已确认漏洞」的双层表示：`exploration_nodes(kind='finding')` 提供图上的位置与血缘，`findings` 表提供可检索/可处置的业务实体与详细报告。**

两层各有自己的状态，**互不同步**：

- 节点层：`confirmed|dismissed`（图里「漏洞/已排除」）。
- 业务层：`findings.status` 9 值（列表页「待处理/处理中/已确认/已处理/已修复/误报/忽略/重复/风险接受」）。

### 4.2 关键字段（`findings`）

| 字段 | 取值 | 说明 | 证据 |
|---|---|---|---|
| `task_id` / `node_id` | fk，可空 / fk，可空 | 来源任务与图谱节点（删任务置 NULL） | `db/schema.sql:1083-1084` |
| `vulnclass` / `name` | text | 类别 / 可读标题（`name` 空则 UI 回退 `vulnclass`） | `db/schema.sql:1085,1088`、`report/findings.go:31-33` |
| `severity` | `critical\|high\|medium\|low`（无 CHECK，白名单校验） | 严重等级 | `db/schema.sql:1087-1089`、`db/findings.go:62-77` |
| `status` | 9 值（无 CHECK，白名单校验） | 处置状态 | `db/schema.sql:1094-1097`、`db/findings.go:39-60` |
| `summary` / `evidence` | text | 摘要 / 一行证据或 PoC | `db/schema.sql:1090-1091` |
| `worker` | text | 上报者（`work#N` / `mainagent` / `system`） | `db/schema.sql:1092` |
| `asset_ids` | JSONB array | 受影响资产（GIN 索引支撑「按资产看漏洞」） | `db/schema.sql:1093,1109` |
| `report` | text(Markdown) | **详细报告，只在详情接口返回**，列表不带 | `db/schema.sql:1098-1099`、`db/findings.go:633-651` |
| `evidence_version` / `report_evidence_version` | bigint | 证据变更使报告「待更新」（`report_stale`） | `db/schema.sql:1143-1144`、`server/dto.go:305-310` |

### 4.3 状态转移

`findings.status` 的 9 个值之间**没有合法转移约束**（任何值 → 任何值，白名单校验即可），这是刻意的（`db/schema.sql:1094-1096` 注释）。真正有约束的是**旁路**：

| 从 | 到 | 触发 | 证据 |
|---|---|---|---|
| `*` | 任意 9 值 | `PATCH /api/exploration/findings/{id} {status}`（同事务登记 `finding_status_changed` 推送事件；值未变则不登记） | `server/server.go:2278-2298`、`db/notification.go:483-522` |
| `*` | `fixed` | **复测结论为 fixed 且会话正常结束**（与人工改状态共用同一事务语义） | `db/finding_retests.go:239-252` |
| 任意 | （行删除） | `DELETE /api/exploration/findings/{id}`：先删 findings 行再删节点 | `server/server.go:2350-2366`、`db/findings.go:653-680` |

上报链（`report_finding`）在**单事务**内完成：写 finding 节点(`confirmed`)+锚点+`yields` 边 → 写 `findings` 行 → 登记 `finding_created` 推送事件 → 绑流量证据（`db/finding_traffic.go:342-408`）。工具侧 payload 与 `evidence_hint_id`/`traffic_refs` 见 `agent/tools.go:1219-1290`。

### 4.4 接口一览

| 接口 | 用途 | 证据 |
|---|---|---|
| `GET /api/exploration/findings` | 分页/筛选列表（按任务、严重度、状态、类别…） | `server/server.go:1913`、`db/findings.go:236` |
| `GET .../findings/{id}` | 详情（含 `report`、流量绑定） | `server/server.go:2060` |
| `GET .../findings/{id}/lineage` | 「怎么走到这个漏洞」子图（节点+祖先+边） | `server/server.go:2217-2230`、`db/exploration.go:1032` |
| `PATCH .../findings/{id}` | 改 status / severity / name / vulnclass | `server/server.go:2258-2346` |
| `DELETE .../findings/{id}` | 删除 | `server/server.go:2350` |
| `GET .../findings/groups` | 按任务分组的计数视图 | `server/findings_groups.go`、`db/findings.go:299` |
| `GET .../findings/asset-tree` | 按资产组织的漏洞树 | `server/server.go:758` |
| `GET .../findings/stats` | 全局统计（含冷归档聚合） | `db/findings.go:550-628` |
| `GET .../findings/export` | 导出（见 §10） | `server/server.go:2101-2196` |
| `GET .../findings/retests/active` | 列表页「复测中」轮询 | `server/finding_retests.go:21-32` |
| `POST .../findings/{id}/deepen` | 深入利用：产出一条高优 intent 并复活任务 | `server/findings_groups.go:92-186` |

**深入利用（deepen）**的实现很能说明「finding 是图的一部分」：它要求 finding 的 `task_id`/`node_id` 都还在 → `AddFindingFollowUpIntent` 在**原任务**下建 intent（关联 finding 节点）→ 走同一套 `admitTask` 复活/排队 → 失败则回滚并丢弃该 intent（`server/findings_groups.go:121-186`、`db/findings.go:374`、`db/intent_admission.go:9-31`）。

### 4.5 流量证据绑定

| 表 | 作用 | 证据 |
|---|---|---|
| `traffic_evidence_snapshots` | 抓包快照（req/resp 头、hash、长度；body 落在 `evidence/` 目录） | `db/schema.sql:1146-1162` |
| `finding_traffic_bindings` | finding ↔ 快照，`role`(baseline/proof/verification/supporting)、`note`、`position` | `db/schema.sql:1163-1174` |

`role` 枚举来自工具 schema（`agent/tools.go:1226`）；补绑工具 `bind_finding_traffic`（`server/finding_workflow.go:145-171`），继承漏洞只读（`server/finding_workflow.go:134-140`）。

页面侧接口（`server/finding_traffic.go:82-91`，base=`/api/exploration/findings/{id}/traffic`）：`GET` 列表、`POST` 绑定、`PATCH/DELETE /{binding_id}` 改/删、`PUT /order` 调序、`GET /{binding_id}` 明细、`GET /{binding_id}/body` 取原始报文（受 `evidence/` 目录与 hash 校验约束）。

---

## 5. 复测（retest）

### 5.1 一句话定义

**复测 = 为某个 finding 单独开一个会话，由内置 `retester` Agent 读原证据做最小针对性验证，最后落一个「仍可复现/已修复/无法确认」的结论；结论与漏洞处置状态分开存。**

### 5.2 表结构

`finding_retests`（`db/schema.sql:1112-1129`）：

| 字段 | 取值 | 说明 |
|---|---|---|
| `finding_id` | fk CASCADE | 归属漏洞（一个漏洞可有多轮，历史保留） |
| `conversation_id` | fk UNIQUE，可空（删会话置 NULL） | 承载执行过程的独立会话 |
| `status` | `pending\|running\|completed\|failed\|stopped`（CHECK） | 执行状态 |
| `verdict` | `''\|reproduced\|fixed\|inconclusive`（CHECK） | 结论；**空表示未保存** |
| `notes` | text | 用户发起时的补充说明（≤4000 字） |
| `snapshot` | JSONB NOT NULL | **发起瞬间的快照**：finding 行 + 资产 + 原任务约束 |
| `summary` / `evidence` / `error` | text | 结论正文 / 证据 Markdown / 失败原因 |
| `created_at` / `started_at` / `finished_at` | ts | 三段计时 |

关键索引：`UNIQUE(finding_id) WHERE status IN ('pending','running')` —— **一个漏洞同时只能有一个活跃复测**（`db/schema.sql:1128-1129`）。

删除会话的收尾触发器：`status IN ('pending','running')` 的复测被置 `stopped` + `error='复测会话已删除'`（`db/schema.sql:1132-1141`）。

### 5.3 状态转移

| 从 | 到 | 触发 | 证据 |
|---|---|---|---|
| — | `pending` | `CreateFindingRetest`（同一事务：锁 finding 行去重 → 建会话 → 建 retest → 落首条用户消息） | `db/finding_retests.go:77-124` |
| `pending` | `running` | `StartFindingRetest`（`WHERE status='pending'`） | `db/finding_retests.go:172-179` |
| `running` | `running`（写 verdict） | `record_finding_retest_result(verdict, summary, evidence)`；幂等：同结论重放可，第二个不同结论被拒（`ErrRetestNotRunning`） | `db/finding_retests.go:181-205` |
| `pending\|running` | `completed` | 会话正常结束且已有 verdict；`completed` 但空 verdict 会**降级成 failed** | `db/finding_retests.go:228-232` |
| `pending\|running` | `failed` | 运行失败 / 未保存结论 / 加载失败兜底 | `db/finding_retests.go:166-170,230-231` |
| `pending\|running` | `stopped` | 用户停止 / 删除会话 / 服务重启（`RecoverFindingRetests`） | `db/schema.sql:1132-1141`、`db/finding_retests.go:256-259` |

**副作用**：仅当 `status='completed' && verdict='fixed'` 时，在同一事务里把 finding 置 `fixed`（走带通知的 `SetFindingStatusTx`）（`db/finding_retests.go:239-252`）。

### 5.4 发起/执行/结果流

1. `POST /api/exploration/findings/{id}/retests {notes}` → 校验：finding 存在、`retester` Agent 存在且启用、两个工具已启用并绑定该 Agent、LLM 可用（`server/finding_retests.go:61-118`）。
2. `CreateFindingRetest` 原子建档（去重：已活跃则直接返回既有记录，`created=false` → HTTP 200；新建 → 202）（`server/finding_retests.go:119-139`）。
3. 新建则 `runConversation(conv, retest.InitialMessage())` 起跑；首条消息明确要求先读上下文、再验证、最后保存结论（`server/finding_retests.go:128-134`、`db/finding_retests.go:126-132`）。
4. Agent 侧两个工具（**入参无法指定 finding**，全部由 server 自己的会话上下文推出）：
   - `get_finding_retest_context` → 快照 + 当前任务约束（`server/finding_retests.go:146-169`）。
   - `record_finding_retest_result(verdict, summary, evidence)`（`server/finding_retests.go:170-188`）。
5. 会话结束时 `finishRetest(id, status, reason)` 收尾（`server/finding_retests.go:243-248`）。
6. `retester` Agent 由 `seedFindingRetester` **一次性**播种（advisory lock + settings flag），之后用户可编辑/删除且不被覆盖（`server/finding_retests.go:192-241`）；默认提示词见 `agent/retester.go:3-15`。

### 5.5 接口

`GET /api/exploration/findings/{id}/retests`（历史）、`GET /api/exploration/findings/retests/active`（活跃轮询）、`POST /api/exploration/findings/{id}/retests`（发起）（`server/server.go:765-767`）。

### 5.6 与 finding 的关系（要点）

- **只读原证据**：结论写在自己的表里，`findings.report`/`evidence` 不变（`agent/retester.go:12`）。
- **唯一的写回**是 `fixed → findings.status='fixed'`，且与人工改状态共用同一事务/推送语义。
- 快照里带**原任务约束**，所以复测受原授权边界约束（`db/finding_retests.go:85-89`、`server/finding_retests.go:155-167`）。

---

## 6. 审批（approval / intercept）

### 6.1 一句话定义

**审批 = 「危险工具调用」的三级决策（规则 → 模型兜底 → 人工）记录，决策结果与工具实际执行结果分开记账。**

它**不是**资产拦截（`asset_intercept_rules` / `task_intercept_rules` 拦的是「目标」，见 §7.6）。

### 6.2 表结构

`intercept_rules`（规则，`db/schema.sql:1033-1048`）：

| 字段 | 取值 | 说明 |
|---|---|---|
| `match_target` | `tool_name\|tool_input` | 匹配对象 |
| `match_type` | `string\|regex` | 匹配方式（regex 编译失败会被**跳过**而非崩） |
| `action` | `allow\|deny\|ask` | 命中后的动作 |
| `priority` / `enabled` | int / bool | `ORDER BY priority DESC, id` 取第一条命中 |
| `message` | text | 判定理由（为空则用内置模板） |
| `timeout_enabled` / `timeout_seconds` / `timeout_action` | bool / int / `deny\|allow` | ask 的等待与超时策略 |

`intercept_pending`（审批记录，`db/schema.sql:1053-1076`）：

| 字段 | 取值 | 说明 |
|---|---|---|
| `rule_id` | fk NULL | **模型兜底判定时为 NULL** |
| `conversation_id` / `task_id` | fk NULL / text NULL | **来源二选一**：会话审批 vs 任务（后台 worker）审批 |
| `agent_name` / `tool_name` / `tool_input` | text / text / JSONB | 被审查的调用 |
| `status` | `pending\|allowed\|denied\|timeout`（CHECK） | 决策状态 |
| `reason` | text | 规则 message 或模型理由（**前缀 `[模型]`**） |
| `decision_source` | `rule\|model\|unknown` | 派生列；旧行按 `rule_id`/`reason` 前缀回填 |
| `decided_at` | ts | 决策时刻 |
| `audit` | JSONB NULL | 懒加载明细（`InterceptAudit`），列表接口不带 |

### 6.3 状态转移

| 从 | 到 | 触发 | 证据 |
|---|---|---|---|
| — | `allowed` / `denied` | `allow`/`deny` 命中（**规则或模型判定**）：不阻塞，直接记一条已决记录（可观测性） | `intercept/intercept.go:567-574`、`guard/guard.go:101-109` |
| — | `pending` | `ask` 命中（规则或模型 `ask`）→ 建 pending 并**阻塞等待** | `intercept/intercept.go:584-596` |
| `pending` | `allowed` / `denied` | `POST /api/intercept/pending/{id}/decide {decision}` 人工裁决 | `server/intercept.go:353-379`、`intercept/intercept.go:671-689` |
| `pending` | `timeout` | 计时器到点：按 `timeout_action` 取 allow/deny 并写 `reason='审批超时，按超时策略处理'` | `intercept/intercept.go:646-660` |
| `pending` | `denied` | 工作被取消（`ctx.Done()`）：写 `reason='工作已取消'` | `intercept/intercept.go:630-634,661-665` |

**并发安全**：`ResolveIntercept` 用 `WHERE id=$1 AND status='pending'` 做 CAS，超时无法覆盖人工决定，重复裁决返回 `ErrAlreadyDecided`（409）（`db/intercept_detail.go:76-97`、`intercept/intercept.go:668-689`、`server/intercept.go:370-377`）。

**决策来源判定**：`rule_id != 0 → "rule"`；否则 `reason` 以 `[模型]` 开头 → `"model"`；否则 `"unknown"`（`db/intercept.go:247-255`，SQL 等价式在 `229-231`）。模型侧强制加前缀（`intercept/intercept.go:479-483`）。

### 6.4 模型判定的规则链路

1. 工具是否进入拦截范围：settings `intercept_enabled_tools`，缺省硬编码 `Bash, WebFetch, web_search, shell_open, shell_send, Write, Edit, MultiEdit`（`intercept/intercept.go:143-147,187-206`；页面开关见 `server/intercept.go:381-389` 与其后的 PUT handler）。
2. 先 `Match` 规则（第一条命中）；未命中才 `Judge` 模型（`guard/guard.go:87-100`）。
3. 模型判定降级策略（settings）：`llm_judge_enabled` / `llm_judge_profile_id` / `llm_judge_prompt` / `llm_judge_timeout_seconds(15)` / `llm_judge_fail_action(allow)` / `llm_judge_ask_timeout_seconds(300)` / `llm_judge_ask_timeout_action(deny)`（`intercept/intercept.go:303-319,336-358`）。
4. **参数不完整 → 强制 ask**（不信任失败策略）；模型报错/输出不可解析 → 按 `fail_action` 降级并标 `ModelFallback`（`intercept/intercept.go:450-466`）。

### 6.5 执行结果状态（`audit.execution_status`）

| 值 | 含义 | 证据 |
|---|---|---|
| `not_started` | 记录创建时 | `intercept/trace.go:164` |
| `awaiting_result` | 已 allow，等工具结果 | `intercept/trace.go:166` |
| `not_executed` | deny / 取消：根本没跑 | `intercept/trace.go:176-178`、`db/intercept_detail.go:77` |
| `succeeded` / `failed` | 工具返回成功/错误 | `intercept/trace.go:133-138` |
| `unknown` | ①批准了但没有可精确关联的调用 ID ②结束时仍未收到结果 | `intercept/trace.go:167-169,143-153` |

配套 `audit.correlation`：`exact|ambiguous|unavailable`（关联不到就**不猜**，`intercept/trace.go:36-47,155-159`）；`audit.run_id`/`tool_use_id` 用于精确回填（`db/intercept_detail.go:101-113`）。

> 语义要点：**「拦截」不等于「执行失败」**。被 deny 的工具调用必须显示为「未执行」，不能伪装成一次工具错误（`db/intercept_detail.go:99-100` 注释）。

### 6.6 接口

| 接口 | 用途 | 证据 |
|---|---|---|
| `GET /api/intercept/pending` | 全部待审 | `server/intercept.go:210-224` |
| `GET /api/intercept/pending/{id}` | 单条 | `server/intercept.go:226-246` |
| `POST /api/intercept/pending/{id}/decide` | 人工裁决（allowed/denied） | `server/intercept.go:353-379` |
| `GET /api/intercept/history?page&size&status&decision_source` | 审批记录（分页；`status` 4 值、`decision_source` 3 值白名单） | `server/intercept.go:288-336` |
| `GET /api/intercept/history/{id}` / `.../execution` | 明细 / 跳转原始执行 | `db/intercept_detail.go:52`、`db/intercept_execution.go:24-106` |
| `GET /api/intercept/task/{taskID}` | 任务维度的审批列表 | `server/intercept.go:248-286` |
| `GET/POST /api/intercept/rules` + `PUT/DELETE/{id}` + `toggle` | 规则 CRUD | `server/server.go:909-913` |
| `GET/PUT /api/intercept/tool-config` | 拦截范围开关 | `server/intercept.go:381-389` |
| `GET/PUT /api/intercept/judge` + `GET /judge/usage` | 模型判定配置 / token 用量 | `server/server.go:931-933` |

`execution` 接口的会话定位：`main:<seg>` / `plan` / `intent:<id>`（`db/intercept_execution.go:90-103`），与 §8 的 session key 同构。

### 6.7 来源（conversation / task）

- 会话审批：`conversation_id` 非空，`task_id` 为空；审批卡片以 `kind='intercept_request'` 写进 `conversation_activities`（`intercept/intercept.go:616-618`）。
- 任务审批：`task_id` 非空（字符串），`conversation_id` 空；以同一 kind 写进 `activity`（worker 会话），`convID==0` 也不影响建记录——引导用户去审批页解除阻塞（`intercept/intercept.go:579-583,619-623`）。

---

## 7. 资产（asset）与覆盖

### 7.1 一句话定义

**资产是全局共享的「被测对象」记录，6 类结构化实体共表；任务通过 `assets.task_ids[]`（兼容路径）+ `task_asset_links`（溯源路径）双向关联；`task_scope` 定义授权边界，也是覆盖度分母。**

### 7.2 资产类型与唯一键

| `type` | 主字段 | 唯一键（部分索引） | 证据 |
|---|---|---|---|
| `root_domain` | `domain` | `uq_av2_root_domain(domain)` | `db/schema.sql:83` |
| `ip` | `ip`, `c_segment`, `bound_domains[]`, `open_ports[]` | `uq_av2_ip(ip)` | `db/schema.sql:84` |
| `subdomain` | `domain, record_type, record_value[]` | `(domain, COALESCE(record_type,''))` | `db/schema.sql:85` |
| `app` | `bundle_id / app_name, category, app_icp` | `bundle_id` 优先，否则 `app_name` | `db/schema.sql:86-87` |
| `service` | `url, service_type(http\|other), technologies[], status_code, page_title, favicon_mmh3, auth[]` | http 用 `url`；other 用 `(domain,ip,port,service_name)` | `db/schema.sql:88-90` |
| `endpoint` | `url, method, params[]` | `(url, method)` | `db/schema.sql:91` |

`type` 由 CHECK 限定 6 值（`db/schema.sql:42-44`）；`company_source ∈ explicit|scope` 区分「人工选的」与「按企业范围推导的」（`db/schema.sql:46-50`）。Go 结构体：`db/assets.go:19-61`。

### 7.3 `task_assets` 关联（双路径）

| 路径 | 结构 | 用途 | 证据 |
|---|---|---|---|
| 兼容 | `assets.task_ids BIGINT[]` + GIN 索引 | 旧查询/清理路径仍以它为准 | `db/schema.sql:51,94` |
| 溯源 | `task_asset_links(task_id, asset_id, source, source_summary, source_node_id)` | 记录「怎么关联上的」，供运维审阅 | `db/schema.sql:645-663` |

触发器 `sync_task_asset_links` 在 `assets.task_ids` 插入/更新时自动补/删 `source='system'` 行（`db/schema.sql:667-683`）；存量数据一次性回填为 `source='legacy'`（`db/schema.sql:687-692`）。

| 动作 | 函数 / 接口 | 语义 | 证据 |
|---|---|---|---|
| 新增（手工挂已有资产） | `AttachAssetsToTask` / `POST /api/tasks/{id}/assets` | **顺序敏感**：先 UPDATE `task_ids`（触发 system 行），再 INSERT `manual` 行覆盖溯源 | `db/task_assets.go:255-312`（:291-294 有警告注释） |
| 新增（自由范围） | `RegisterTaskAssetScopes` | 一个事务内：范围解析 → 建/复用全局资产 → 写 `task_scope(source=manual)` | `db/task_assets.go:133-251` |
| 移出 | `DetachAssetFromTask` / `DELETE /api/tasks/{id}/assets/{assetID}` | 只 `array_remove`，**全局资产与锚点保留** | `db/task_assets.go:314-332` |
| 改溯源 | `SetTaskAssetSource` | 只改 source，不建/删资产 | `db/task_assets.go:91-128` |
| 读（含语义） | `IntentAssets` / `GET /api/tasks/{id}/intent-assets` | 按 intent 聚合锚定资产，`source` 缺省回退 `anchor` | `db/task_assets.go:371-425` |
| 资产引用 | `GET /api/tasks/{id}/asset-refs` | 节点级血缘（含继承） | `server/server.go:704` |

### 7.4 覆盖度计算

**定义**：分母 = 命中任一 `task_scope` 行的资产；分子 = 其中**被 `kind='fact'` 节点锚定过**的资产（`db/task_scope.go:276-324`）。

| 概念 | 取值 | 证据 |
|---|---|---|
| `enabled` | 读 `tasks.coverage_enabled`，异常时**fail-open 为 true** | `db/task_scope.go:291-300` |
| `scope_rows` | 0 = 范围未锚定 | `db/task_scope.go:281,330` |
| `denominator` / `tested` / `pct` | `pct = tested/denominator`，分母 0 → `pct=null` | `db/task_scope.go:351-355` |
| `by_type` | 按资产类型分组的总数/已测 | `db/task_scope.go:331-347` |

作用域匹配 SQL（`covTargetCTE`，`db/task_scope.go:303-324`）：`company→company_id`、`root_domain→root_domain`、`subdomain→domain`、`ip|cidr→ts.net >>= try_inet(a.ip)`、`icp→归一化后等于 a.icp 或 a.app_icp`。`try_inet` 在 schema 里做了「非法文本返回 NULL」的保护（`db/schema.sql:11-21`）。

**自动累积范围**：`AddAutoScope` 只从 `insertAssets` 顶层调用（不进 `linkHostAssets` 派生路径，避免派生资产盲目扩大授权边界）：`root_domain→root_domain`、`subdomain→subdomain`、`service/endpoint→host 的 subdomain（IP 字面量则 ip）`、`ip→/32|/128`（`db/task_scope.go:104-140`）。

**未测清单**：`ListUntestedAssets`（分页 + 总数），是 `list_untested_assets` 工具与 UI 抽样的数据源（`db/task_scope.go:606-644`）。

接口：`GET /api/tasks/{id}/coverage`（`server/server.go:1741`）。

### 7.5 资产图（coverage-graph）

`BuildCoverageGraph` 产出**力导向图**数据：节点 key 三态 `a:<assetId>` / `c:<companyId>` / `r:<domain>`（无资产行的合成根域），边是**子→父包含关系**（endpoint→service→subdomain/ip→root_domain→company；app→company）（`db/task_scope.go:358-397,423-584`）。

- `in_scope=false` 的连接节点（为连通性拉进来的根域/企业）在前端渲染为灰色（`db/task_scope.go:362-366`）。
- **口径差异（重要）**：资产图用 `contextCoverageCTE`，它的 `target`（范围成员）与 `tested`（fact 锚定）都覆盖**本任务 + 直接来源任务**（`db/task_assets_context.go:12-53`）；而 `/coverage` 的 `TaskCoverage` 与 `ListUntestedAssets` 用 `covTargetCTE`，**只算本任务**（`db/task_scope.go:303-324,608-644`）。所以同一任务「覆盖度卡片的分母」与「资产图的节点数」允许不一致（见 §12.3）。
- 接口：`GET /api/tasks/{id}/coverage-graph`（`server/server.go:1769`）。

### 7.6 资产拦截（与审批区分）

| 表 | 作用域 | kind | 语义 | 证据 |
|---|---|---|---|---|
| `asset_intercept_rules` | 全局黑名单 | `exact_domain/exact_ip/exact_url/fuzzy_*/cidr` | 「这个目标不许测」 | `db/schema.sql:1241-1257` |
| `task_intercept_rules` | 任务级 | 同上 + `action block\|allow` | 先按「全局 ∪ 任务block」拦，命中即禁；未命中且存在启用的 allow 规则时，须命中 allow 才放行 | `db/schema.sql:1267-1286`（1263-1265 注释即执行判定） |

任务级规则可在创建任务时录入（`task_templates.intercept_rules` 快照，`db/schema.sql:621-622`），并有独立 CRUD（`server/server.go:688-692`）。

---

## 8. 会话与消息

### 8.1 一句话定义

**一个任务内有 4 类会话（主 Agent / 规划者 / 每个 worker 意图 / 系统播报），会话的内容统一是 `activity` 流水；平台对话页则是另一套 `conversations + conversation_activities`。会话身份用「session key」表达，而不是一张 sessions 表。**

### 8.2 会话类型

| 会话类型 | session key | 过滤条件 | 是否可分段 | 证据 |
|---|---|---|---|---|
| 主 Agent（mainagent） | `main`（当前段）/ `main:<seg>` | `worker='mainagent' AND main_seg=<seg>` | **是**（`main_sessions`） | `server/server.go:2679-2687` |
| 规划者（planner，含 Goal Agent） | `plan` | `worker='planner'`（两者共用） | 否 | `server/server.go:2674-2676,2688-2689` |
| Worker（每个意图一个） | `intent:<nodeID>` | `node_id=<iid>` | 否 | `server/server.go:2690-2695` |
| 系统播报 | （无独立 key，混在各会话） | `worker='system'` | 否 | `server/goals.go:209`、`server/task_llm.go:640` |
| 平台对话（chat） | `conversations.id` + `agent_key` | 独立表 | 否 | `db/schema.sql:954-962` |
| 旁路问答（/btw） | `side_question_sessions.session_key` | 独立表 | 否（`generation`） | `db/schema.sql:1189-1205` |

`worker` 列的实际取值：`mainagent` / `planner` / `work#N`（池内 worker 名，`server/engine.go:765-766`，落库时由 `taskEmit` 打上，`server/engine.go:1000-1005`）/ `user`（人类回合）/ `system`。

**主 Agent 分段**：段 0 隐式存在，额外段记在 `main_sessions(exploration_id, seq)`；新建会话只切 transcript 与 activity 切片，**图/资产/目标不重置**（`db/schema.sql:341-351`、`db/exploration.go:1702-1743`）。

### 8.3 消息/步骤结构（`activity`）

| 字段 | 说明 | 证据 |
|---|---|---|
| `id` | 自增，兼作**全局游标**（`?since=`） | `db/schema.sql:299` |
| `node_id` | 所属意图（main/plan 行为 NULL） | `db/schema.sql:301` |
| `worker` | 见 §8.2 | `db/schema.sql:302` |
| `kind` | 步骤类型（见下表） | `db/schema.sql:303` |
| `tool` / `tool_use_id` | 工具名 / 配对 ID（**use↔result 配对靠它**） | `db/schema.sql:304-305` |
| `is_error` | 该步是否失败 | `db/schema.sql:306` |
| `summary` / `detail` | 一行摘要 / 完整 blob（**`detail` 懒加载，列表不带**） | `db/schema.sql:307-308`、`db/exploration.go:96` |
| `metadata` | JSONB（LLM 切换、错误分类等结构化附加） | `db/schema.sql:309` |
| `input_tokens` / `output_tokens` / `cache_read_tokens` / `cache_write_tokens` | **仅 `kind='result'` 行有值** | `db/schema.sql:310-313`、`db/exploration.go:99-103` |
| `main_seg` | 仅 mainagent 行 | `db/schema.sql:321-332` |

`kind` 实测集合（`agent/capture.go:85-148` + 引擎写入点）：`round`（规划轮边界）、`text`、`tool_use`、`tool_result`、`result`（含 token 汇总）、`usage`、`user`、`system`、`intercept_request`、`llm_switch`。

**模型与 token 的关系**：`activity` 只记 token 四元组，**不记模型名**。模型维度在另外三处：

- `llm_profiles` / `task_llm_profiles`：配置与任务级故障转移链（`status ready|quota_exhausted`、`last_error`、`exhausted_at`，`db/schema.sql:694-715`）；派生状态 `default|ready|chain_exhausted` + `LLMFailoverReason`（`db/task_context.go:69-104`）。
- `llm_records`：**完整请求/响应原文**（含 `session_id/task_id/worker/model/latency/tokens/status`），表由 `EnsureLLMRecordsTable` 在代码里建（`db/commands.go:157-190`），支持按任务导出/删除。
- `llm_usage`：**只存切片维度**（model/profile/task/worker + tokens + latency + status），同样代码建表（`db/llm_usage.go:30-51`），用于仪表盘 `TokenByModel` / `UsageByProfile`（`db/llm_usage.go:81-124`）。

### 8.4 会话状态

- 任务会话没有「会话状态」字段：状态由**任务状态 + 意图状态**推导。
- 对话页的「运行中」是**纯内存** `chatBusy[busyKey]`（`server/server.go:3794-3797`、`server/conversations.go:301,313-315`），停止按钮返回 `idle|stopping`（`server/server.go:3803-3814`）。
- 旁路问答请求有显式状态：`running|completed|failed|cancelled|interrupted`（`db/schema.sql:1215`），并且 `UNIQUE(session_key) WHERE status='running'` 保证一个会话同时只有一轮（`db/schema.sql:1224`）。

### 8.5 读取接口

| 接口 | 语义 | 证据 |
|---|---|---|
| `GET /api/exploration/activity?since=&limit=&intent=` | 增量轮询（游标 = activity.id） | `server/server.go:2642-2672` |
| `GET /api/exploration/activity/history?session=&before=&limit=` | 反向分页（打开会话/上滑加载） | `server/server.go:2732-2792` |
| `GET /api/exploration/activity/stream` | SSE 实时尾巴（进程内 pub/sub，丢弃时靠游标补） | `server/broadcast.go:9-61`、`server/server.go:777` |
| `GET /api/exploration/activity/{seq}` | 懒加载 `detail` | `server/server.go:778` |
| `GET /api/exploration/main-sessions` / `POST .../main-session/new` | 段列表 / 新建段 | `server/server.go:775-776` |
| `GET /api/exploration/tokens` | 按 worker 与按 session 聚合 | `db/exploration.go:1421-1475`、`server/server.go:779` |

**继承会话的读取规则**：只有「源任务的**终态**意图」可读，且 source 的 planner/main 行永不外泄（`db/exploration_sources.go:270-284`、`server/server.go:2703-2730`）。

---

## 9. 播报板（前端「播报」）

### 9.1 一句话定义

**「播报」不是独立后端概念，而是「探索节点按创建时间倒序的一条流水」——数据来自 `GET /api/exploration/nodes`，一页里同时带回本页节点、触及的边、边的另一端节点、以及节点锚定的资产。**

### 9.2 数据来源

| 层次 | 内容 | 证据 |
|---|---|---|
| 表 | `exploration_nodes` + `exploration_edges` + `exploration_anchors` | `db/schema.sql:170-280` |
| 接口 | `GET /api/exploration/nodes?task&page&size&kind&state&q&order` | `server/server.go:2532-2604` |
| 响应 | `{items, total, page, size, edges, refs, assets}` | `server/server.go:2595-2603` |
| 前端类型 | `ExplorationNodePage` | `web/src/lib/types.ts:427-447` |

服务端做的事（`server/server.go:2551-2603`）：`NodesPage(kinds,states,q,asc)` → `EdgesTouching(pageIDs)` → 取邻居节点成 `refs`（id→节点）→ `nodeAnchoredAssets` 把锚点解析成资产标签（失败只记日志、退化为空，不拖垮整页）。

**明确的范围约束**：继承节点**不进播报板**——「播报只报告本任务此刻在做什么」，跨源分页会让游标失去意义（`server/server.go:2532-2538`）。

### 9.3 播报语义（前端四张映射表 + 一处重映射，必须原样保留）

1. **类型徽标** `KIND_META`（`web/.../broadcast-tab.tsx:44-93`）：`goal`=目标/翠绿、`intent`=意图/蓝、`fact`=事实/琥珀、`finding`=漏洞/玫红、`hint`=提示/紫、`digest`=压缩/青、`begin`=起点/灰、`task`=根任务/灰。可筛类型 6 个（`begin` 归入 fact 一起过滤）（`:95-96`）。
2. **关系标签** `REL_LABEL`（`:98-104`）：`spawns`=派生、`derived_from`=意图链、`yields`=产出、`proves`=证明、`covers`=压缩。
3. **状态语义** `STATE_META`（`:108-126`）：fact `origin`=起点 / `confirmed`=已确认 / `dismissed`=已否定；finding `confirmed`=已确认 / `dismissed`=已排除；hint `active`=待采纳 / `consumed`=已采纳；digest `active`=生效中 / `superseded`=已替代。**goal 与 intent 复用全局 `StatusBadge`**（`:187-191`、`web/src/lib/status.ts:34-47,85-89`）。
4. **视图类型重映射**：`fact + state=origin` 显示成「起点」(`viewKind`，`:129-131`)。
5. **摘要取哪个字段** `SUMMARY_FIELDS`（`:133-142`）：begin/task→`summary|description`；goal→`text`；intent/fact→`summary`；finding→`name|summary`；hint→`text|summary`；digest→`body|summary`。非 JSON payload 原样播报。

行内还会展示「上游（指向本节点的边）/下游（本节点发出的边）」，用的是响应里的 `edges + refs`，**不额外发请求**（`web/.../broadcast-tab.tsx:244,274`、`server/server.go:2537-2538`）。

### 9.4 与「推送/通知」的区别（易混）

播报板是**读模型**（拉取+轮询，8s，`broadcast-tab.tsx:38`）；通知系统是**写侧事件 + 投递**（`notification_channels/events/deliveries` 三表刻意分开，漏洞写入事务只做一次盲 INSERT，`db/schema.sql:1288-1385`），事件仅两类：`finding_created`、`finding_status_changed`（`notify/notify.go:26-27`），投递状态 `pending|sending|sent|failed|skipped`（`web/src/lib/status.ts:104-110`）。

---

## 10. 报告

### 10.1 一句话定义

**「报告」有两套：①任务级 Markdown 快照（实时拼接，无落库）；②漏洞级导出（Markdown/CSV/JSON/带证据附件的 ZIP，可跨任务筛选）。**

### 10.2 任务级报告

`GET /api/report?task=<id>` → `report.Markdown`，`Content-Type: text/markdown`，**不落库、不缓存**（`server/server.go:3841-3862`）。

内容结构（`report/report.go:49-92`，用缩进表示层级，代码围栏内不出现反引号）：

- 一级标题：`渗透测试报告 — <任务描述或"未命名任务">`
- 元信息两行：任务目标、生成时间
- `## 摘要`：确认发现数（`len(Findings)`）+ 资产按类型计数（类型名排序后以「、」拼接）
- `## 发现`：空则输出「_本次未确认漏洞。_」；否则按 `sevRank`（critical 0 → 空 4）稳定排序，每条：
  - `### n. [SEVERITY] <name 或 vulnclass 或"未分类">`
  - `summary`
  - 若 PoC 非空：`**PoC / 证据：**` + 一个代码块包裹 PoC 文本

数据源：`ListByKind(KindFinding, 1000)`（**只有 finding 节点，fact 不进报告**）+ `QueryByType` 的 6 类资产计数（`server/server.go:3847-3858`）。

### 10.3 漏洞级导出

`GET /api/exploration/findings/export?scope=selected|all|filtered&ids=&format=md-single|md-zip|csv|json`（`server/server.go:2101-2196`）。

| 格式 | 产物 | 渲染函数 |
|---|---|---|
| `md-single` | 一份汇总 Markdown（摘要表 + 明细，含状态/所属任务/证据/详细报告/流量证据） | `report/findings.go:37-91` |
| `md-zip` | zip：每漏洞一个 md（`<sev>_<title>_#<id>.md`，文件名已防 zip-slip/长度截断）+ `evidence/<findingID>/<bindingID>/request.http|response.http` | `report/findings.go:126-141,178-199`、`server/server.go:2162-2175` |
| `csv` | 带 UTF-8 BOM，10 列（不含大段正文） | `report/findings.go:145-168` |
| `json` | `FindingDTO[]`（**清空 req/resp 头**避免泄漏） | `server/server.go:2179-2192` |

排序统一：严重度升序 rank（critical 最前）→ 时间倒序（`report/findings.go:20-28`）。证据版本不一致时输出「证据已变更，详细报告待更新」（`report/findings.go:178-188`）。

---

## 11. 继承（inheritance）

### 11.1 一句话定义

**继承 = 子任务在创建时声明「只读引用哪些源任务」，此后可以读源任务的终态结论/资产/漏洞，但永远不能写、不能再继承传递。**

### 11.2 写语义（只有一处）

- 表：`task_relations(task_id, source_task_id)`，主键双列、禁自环、**刻意不递归**（`db/schema.sql:634-643`）。
- 唯一写入点：创建任务时（HTTP `source_task_ids` 或编排工具 `spawn_task`），上限 8 个（`server/server.go:1452,1481-1499`、`db/tasks.go:85-89`、`server/orchestration.go:248,259`）。
- 删除任务时清理悬空引用（`server/manager.go:1547-1553`）。
- 与 `parent_ref` 的区别：`parent_ref` 是**纯父子指针**（编排 spawn 记录），`task_relations` 是**内容继承**（`db/tasks.go:38`、`server/orchestration.go:248`）。

### 11.3 读语义（只读标记）

| 读取面 | 规则 | 证据 |
|---|---|---|
| 节点列表 | 本任务在前，源任务按 relation 顺序追加；intent 只取终态 | `db/exploration_sources.go:87-109` |
| 节点分页 | 各源各取 `limit`，合并后按 id DESC 重排；`total` 为跨源合计 | `db/exploration_sources.go:117-156` |
| 单节点 | 命中源节点则打 `Inherited=true` + `SourceTaskID` | `db/exploration_sources.go:161-183` |
| 图 | 源图整份合并，但**过滤非终态 intent**；节点标 inherited | `server/server.go:2434-2452` |
| 意图历史 | 分页合并，`inherited=true` | `server/server.go:2462-2485` |
| finding | 允许的只有「本任务 + 直接源任务」；超范围 404/不可读 | `server/server.go:2198-2215,2083-2089` |
| 资产意图 | 源任务只暴露终态意图的锚定 | `db/task_assets.go:371-405`（`WHERE NOT inherited OR state IN (...)`） |
| 会话/轨迹 | 仅终态意图；源的 planner/main 行**永不**成为继承上下文 | `db/exploration_sources.go:208-236,270-284` |
| 统计 | 播报/覆盖率会体现「源任务的 fact 锚定」 | `db/task_scope.go:419-422` |

**只读的执行点**（不只是标记，而是硬拒绝）：

- 控制继承意图 → `409 继承意图为只读，不能控制`（`server/task_control.go:173-175`）。
- 给继承意图发消息 → `409`（`server/intent_intervention.go:107-110`）。
- 给继承漏洞补绑流量 → 报错「继承漏洞的流量证据只读」（`server/finding_workflow.go:134-140`、`server/finding_traffic.go:125-131`）。
- `prove_goal` 只允许本任务目标；`report_finding` 的 `intent_id` 必须是本任务意图（`agent/tools.go:1176-1182`、`db/finding_traffic.go:355-363`）。

---

## 12. 附：其它必须知道的事实

### 12.1 旁路问答（/btw）

独立会话，`side_question_sessions` 用 `session_key` 主键，`CHECK` 强制二选一：要么「只属于 `conversation_id`」，要么「`task_id` + `exploration_id` 必填、`intent_id` 可空」；`generation` 做版本隔离。请求表状态 5 值、单会话单活跃（`db/schema.sql:1189-1225`）。它不属于任务生命周期，删除意图时会被级联清理（`db/exploration.go:414-417`）。

### 12.2 任务模板与分类

`task_templates(name/description/goal/category_id/intercept_rules)` 是可复用预设，`nkey` 去重（`db/schema.sql:611-632`）；`task_categories` 只有 `name/nkey`，删除任务分类时置 NULL 不阻断（`db/schema.sql:493-503,508`）。接口 `/api/task-templates`、`/api/task-categories`、`POST /api/tasks/category/batch`（`server/server.go:675-683`）。

### 12.3 代码本身的矛盾/空洞（复刻时必须决策）

| 现象 | 证据 | 影响 |
|---|---|---|
| `plan_heartbeat_seconds` schema 默认 **300**，但 Go 侧 `MinPlanHeartbeatSeconds=600` 会把 <600 一律抬到 600 | `db/schema.sql:542` vs `db/tasks.go:83`、`db/tasks.go:127` | 直插 DB 的任务与 API 创建的任务行为不同；UI 提示的默认值可能对不上 |
| `findings.status` 无 DB 约束，只有 Go 白名单；`severity` 同理 | `db/schema.sql:1094-1096`、`db/findings.go:53-77` | 迁移/外部写入可造出 UI 无词条的状态（`statusMeta` 会原样显示 key） |
| `goal.state='abandoned'` 有约束无写入点 | `db/schema.sql:188` | 死状态，UI 有词条（`status.ts:88`）但永不出现 |
| `hint.state='consumed'` 同上有约束无写入点 | `db/schema.sql:191`、`web/src/lib/types.ts:411`、`broadcast-tab.tsx:120` | 同上 |
| `intent` 的 `paused` 分支在**旧库**约束里可能缺失（靠 DO 块重建） | `db/schema.sql:217-240` | 老库未跑到重建会拒写 paused |
| `task.failed` 被 `IsTerminal` 认可，但主流程只写 done/timeout | `db/tasks.go:74-76`、`server/engine_timeout.go:214-217` | 状态机上「可终止」多一个无入口的值 |
| `tasks.status` 的 `running`/`paused` 作为**持久值**几乎不出现：普通任务全程停在 `created`，暂停只写 `paused` 布尔位；`running` 只由「终态复活」写入 | `db/schema.sql:513-515`、`server/goals.go:184-193`、`server/manager.go:1166-1193` | 任何「按 DB status 统计运行中任务」的报表都会**严重低估**；必须读派生态或引擎态 |
| **有两张表不在 `db/schema.sql` 里**：`llm_records`、`llm_usage` 由 Go 代码 `CREATE TABLE IF NOT EXISTS` 建 | `db/commands.go:157-190`、`db/llm_usage.go:30-51` | 只读 schema.sql 会漏掉模型/token 账本；归档/还原也把 `llm_records` 当流水表单独成文件（`db/task_archives.go:21,592`） |
| `begin` kind 已废弃但约束仍允许，且前端有「起点」词条 | `db/constants.go:5`、`db/schema.sql:186`、`broadcast-tab.tsx:45-50` | 需兼容显示，不要新写 |
| `activity.detail` 不在列表 DTO 内（`json:"-"`），必须逐条懒加载 | `db/exploration.go:96`、`dto.go:483` | 复刻列表页时别指望一次拿全 |
| `task_constraints` 键是 `exploration_id`，`task_scope`/`task_asset_links` 键是 `task_id` | `db/schema.sql:289,740,649` | 跨层联表要经过 `tasks.exploration_id` |
| 覆盖率分子只认 `kind='fact'` 锚点，**finding 锚点不算已测** | `db/task_scope.go:319-324` | 「发现漏洞却覆盖率不涨」是设计如此 |
| **覆盖度有两套口径**：`/coverage`（`covTargetCTE`）只算本任务；`/coverage-graph`（`contextCoverageCTE`）算「本任务 + 直接来源任务」 | `db/task_scope.go:303-324` vs `db/task_assets_context.go:12-53`、`db/task_scope.go:428` | 同一页面上「覆盖度百分比」与「资产图节点数」可能对不上；复刻时必须二选一或显式标注 |

---

## 13. 与 DSH 插件通用化的差异点

### 13.1 渗透专属（不要试图通用化）

| 概念 | 为什么专属 | 证据 |
|---|---|---|
| 资产 6 类型（root_domain/ip/subdomain/app/service/endpoint）+ 各自唯一键 | 语义全部来自 DNS/端口/移动 App/HTTP 端点，通用宿主模型没有这些维度 | `db/schema.sql:40-91` |
| `task_scope` 的 7 种 kind 与 `covTargetCTE` 匹配式（含 `>>=` inet 运算、ICP 归一化） | 授权边界是渗透合规概念，不是「工作目录白名单」 | `db/task_scope.go:303-324` |
| 覆盖率（分母=scope 资产，分子=fact 锚定） | 度量对象是「被测资产」而非「代码行」 | `db/task_scope.go:276-356` |
| `vulnclass` / `severity` / finding 9 处置态 / `risk_accepted` | 漏洞管理工作流（含「风险接受」这种组织决策） | `db/findings.go:39-77` |
| 复测 `verdict(reproduced/fixed/inconclusive)` + `UNIQUE(finding_id) WHERE active` | 「一键复测并自动改处置态」是漏洞运营特有闭环 | `db/schema.sql:1112-1129`、`db/finding_retests.go:210-254` |
| `traffic_evidence_snapshots` + binding `role(baseline/proof/verification/supporting)` | 证据 = HTTP 报文，天然是安全场景 | `db/schema.sql:1146-1174`、`agent/tools.go:1226` |
| 工具级审批的默认集合（`Bash/Write/Edit/shell_*`）与「平台管控 vs 目标防御」话术 | 防的是「渗透 Agent 误判 WAF 并绕过自己的护栏」 | `intercept/intercept.go:143-147`、`guard/guard.go:126-141` |
| 图关系 `proves / yields / covers` 与 goal 拆解 | 探索叙事是「目标→方向→结论→漏洞→证明」的推理链 | `db/constants.go:34-39`、`agent/tools.go:1157-1215` |
| 冷压缩 digest（`round_no`/`cold_since_round`/`content_version`） | 为「长时低产探索」设计的上下文压缩，普通会话用截断/摘要即可 | `db/digest.go:17-221` |

### 13.2 可复用（建议抽象成通用原语）

| 原语 | 复用点 | 证据 |
|---|---|---|
| **状态 CAS + 终态守卫** | `CompareAndSetIntentState(expected→next)`、`SetTerminalStatusGuarded`：并发下「第一次写者赢」的通用模式 | `db/exploration.go:363-373`、`db/tasks.go:489-499` |
| **正交生命周期位**（`status` × `paused` × `queued` + 派生展示态） | 任何「长任务 + 并发配额」系统都能直接用 | `server/server.go:1070-1091` |
| **统一准入闸门** `admitTask(mode)` | 新增/恢复/重跑/跟进四条路径共用一个并发与排队入口 | `server/goals.go:99-215` |
| **执行轨迹流**（`worker/kind/tool/tool_use_id/summary/detail/metadata/tokens` + 自增游标 + SSE） | 与语言/领域无关，是「Agent 步骤可视化」的标准形状 | `db/schema.sql:298-339`、`server/broadcast.go` |
| **会话分段**（`main:<seg>`，隐含段 0，图不重置） | 「清空对话但保留工作区」的通用实现 | `db/schema.sql:341-351` |
| **审批三段式**（规则 → 模型兜底 → 人工）+ **双层状态**（决策 / 执行） | 任何需要「可疑操作先问人」的工具系统 | `guard/guard.go:83-124`、`db/intercept_detail.go:21-113` |
| **归档作业状态机**（queued/active/failed + 崩溃恢复映射 + 进度/告警） | 冷数据外置（tar.zst + sha256）通用 | `db/task_archives.go:29-46,358-437` |
| **只读继承**（显式声明、不递归、打 `inherited` 标记、写操作硬拒） | 多任务/多会话之间共享上下文的安全做法 | `db/schema.sql:634-643`、`db/exploration_sources.go` |
| **LLM 故障转移链**（有序 profile + `quota_exhausted` 跳过 + `chain_exhausted` 终判） | 模型配额/限流的通用应对 | `db/schema.sql:694-715`、`db/task_context.go:69-104` |
| **带通知的副作用事务**（状态更新与推送事件同事务，事件登记失败不影响主写） | 通用「业务事件 + 集成推送」模式 | `db/notification.go:483-522`、`db/schema.sql:1288-1297` |

### 13.3 迁移时最容易丢的语义

1. `queued` 可以叠加在**任何非终态**上，而「运行中」本身不是 `status` 值：普通任务 DB 里全程是 `created`，UI 靠引擎态派生 `running`。只迁移 `status` 会让 UI 把「排队」「运行」「已创建」三者混为一谈（`server/goals.go:184-193`、`server/server.go:1086-1087`）。
2. `paused` 与 `status` **解耦，且 `paused` 布尔位是唯一真源**（暂停不改 status，终态不可暂停）——合并成一个枚举会丢掉「暂停后仍能复活」的路径（`server/manager.go:1243-1250`）。
3. 审批的 `execution_status=unknown` 与 `failed` **不可合并**（前者是「不知道跑没跑」，后者是「跑失败」）（`db/intercept_detail.go:99-113`）。
4. 意图 `blocked` 与 `exhausted` 的语义分裂（故障 vs 预算）会直接改变 planner 的下一步策略与 UI 文案（`web/src/lib/status.ts:39-42` 有明确注释）。
5. 继承的「只看终态源意图」是**防泄漏**而非性能优化，丢掉会暴露源任务未完成的推理（`db/exploration_sources.go:270-284`）。
6. 「复活后写 `running`」与「首次运行保持 `created`」的不对称**必须显式决策**：若迁移时统一改写，`completed_at` 的「终态只盖一次」与 `first_run_at`/`deadline_at` 的盖章条件都要同步核对（`server/manager.go:1166-1193`、`db/tasks.go:510-524`）。

---

## 14. 对 UI 保真最重要的 10 个概念

| # | 概念 | 为什么 UI 保真依赖它 | 必守证据 |
|---|---|---|---|
| 1 | **任务派生状态**（7 值，不是 DB 的 6 值） | 列表/详情/徽标/筛选全按它渲染；`queued` 只存在于派生层 | `server/server.go:1070-1091`、`status.ts:49-57` |
| 2 | **`status`×`paused`×`queued` 三维** | 决定「暂停/继续/取消」按钮可用性；终态任务不能暂停，排队任务不能发消息 | `server/task_control.go:114-119`、`server/intent_intervention.go:86-99` |
| 3 | **意图 8 状态 + 每状态的可用动作** | worker 会话卡的「暂停/恢复/删除/重跑」按钮与状态一一绑定；`deleted` 要显示 `delete_reason` | `server/task_control.go:181-243`、`status.ts:34-47` |
| 4 | **goal 3 状态与 `proves` 边** | 「目标达成」进度（`goals_total/goals_met`）与目标卡状态 | `server/dto.go:51-52`、`agent/tools.go:1183-1199` |
| 5 | **finding 9 处置态 × 4 严重度** | 处置下拉、统计卡、颜色（`rose` 只给 critical） | `db/findings.go:39-77`、`status.ts:59-76` |
| 6 | **复测 status/verdict + 「同时仅一轮」** | 「复测中」徽标、按钮防重复点击、历史轮次列表 | `db/schema.sql:1112-1129`、`server/finding_retests.go:34-59` |
| 7 | **审批 4 态 × 来源 × 执行态** | 审批中心的分页/筛选（status、decision_source）与「未执行/执行失败」的区分 | `server/intercept.go:323-336`、`db/intercept_detail.go:21-45` |
| 8 | **播报板的 `items+edges+refs+assets` 四件套** | 少一个字段，时间轴行就说不出「从哪来、产出了什么」；且 `begin` 是 `fact+origin` 的重映射 | `server/server.go:2595-2603`、`broadcast-tab.tsx:128-142` |
| 9 | **覆盖度三字段**（`scope_rows`/`denominator`/`pct` 可 null） | 覆盖度 Tab 的「未锚定范围」「N/A」状态全由 `scope_rows=0`、`pct=null` 决定 | `db/task_scope.go:279-286,351-355` |
| 10 | **`inherited` + `source_task_id` 标记** | 决定该行是否置灰、是否隐藏写按钮；漏了这个标记，UI 会给出会 409 的控件 | `db/exploration_sources.go:57-64`、`server/task_control.go:173-175` |

---

## 15. 五条摘要

1. **任务状态是「派生」而非「直读」**：DB 的 CHECK 有 `created/running/paused/done/failed/timeout`，但生产路径实际只写 **`created` 与终态**（复活才写 `running`），暂停只写 `paused` 布尔位；UI 看到的 `queued/running` 都由 `resolvedTaskStatus` 现算。终态用 `WHERE status NOT IN (...)` 守卫，保证 done↔timeout 只有一个赢家（`db/schema.sql:513-518`、`server/goals.go:184-193`、`server/server.go:1070-1091`、`db/tasks.go:489-499`）。
2. **意图是唯一 8 状态对象，全部迁移走 CAS**：`open→running`（ClaimIntent）、`running→paused/open/done/blocked/exhausted/stopped`、`→deleted`（假删除保留血缘）、`blocked|exhausted|stopped→open`（重跑）；hard 删除是另一条 `CancelIntent`，会级联「仅由它支撑」的下游但永不删 goal/origin fact（`db/exploration.go:326-434`、`server/engine.go:1068-1151`）。
3. **finding 是双层实体**：节点层 `confirmed|dismissed` 供图上展示，业务层 9 个处置态供处置；两层各走各的写路径（`PATCH /findings/{id}` 只改业务层）。复测是第三条写路径，**唯一被允许的写回**是 `verdict=fixed && completed → findings.status=fixed`，并与人工改状态共用同一事务+推送语义（`db/finding_traffic.go:342-408`、`db/finding_retests.go:210-254`）。
4. **审批 = 规则→模型→人工三段 + 决策/执行双状态**：`intercept_pending.status`（4 值）只表达「谁赢了这次裁决」，`audit.execution_status`（6 值）才表达「工具到底跑了没有」；来源用 `conversation_id`/`task_id` 二选一表达，`rule_id IS NULL` + `[模型]` 前缀共同决定 `decision_source`（`db/schema.sql:1053-1076`、`intercept/intercept.go:429-490,584-689`、`db/intercept_detail.go:76-113`）。
5. **「播报板」是读模型，继承是只读快照**：播报 = `GET /api/exploration/nodes` 的 `items+edges+refs+assets`，语义由前端 `KIND_META/STATE_META/REL_LABEL/SUMMARY_FIELDS` 四张表决定（不含继承节点）；继承只在创建时写 `task_relations`、不递归，读取端一律打 `inherited`，且**只暴露源任务终态意图**，写操作被 409 硬拒（`server/server.go:2532-2604`、`web/.../broadcast-tab.tsx:44-142`、`db/exploration_sources.go:74-183`、`server/task_control.go:173-175`）。
