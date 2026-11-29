# DSH 插件 `@local/dsh-explore` 与原始 ARTEX 的差异审查

> 审查对象：本插件 `E:\DSH-ARTEX\DSH-ARTEX`（v0.4.0）vs 原始 ARTEX `E:\ARTEX`（Go 后端 + Next.js 前端）。
> 审查方式：**纯静态代码阅读**（未运行任何一侧），所有结论带 `路径:行号`。
> 证据约定：路径相对各自仓库根目录；标注说明——
> **【码】** 静态代码可直接确认；**【文档】** 仅文档/注释声称，代码未印证；**【推断】** 由代码结构推出的行为，未运行验证。
> 许可证边界：ARTEX 为 AGPL，本审查只做行为与架构对比，**未复制任何 ARTEX 代码**；下文引用均为分析性摘录。

---

## 1. 结论摘要

1. **角色拓扑是本插件与 ARTEX 最根本的差异，且是双向取舍。** 本插件是严格层级：`engine` 每轮拉起一个 planner 子代理，planner 用 `explore_run_worker` 把 worker 当自己的子代理拉起并在**同一回合拿回报告**（`src/engine.js:102-116`、`src/tools.js:508-518`）。ARTEX 是**平级三泳道 + 共享前沿**：per-task 一个 planner goroutine 与 N 个 worker goroutine 并行（`server/engine.go:763-767`），worker 从 frontier 用 DB CAS 领取（`server/engine.go:1237-1245`），planner **没有**"执行 worker"的工具（`agent/tools.go:2033-2053`），只能 `kill_work`/`steer_work`。前者的好处是 worker 结果在 planner 同轮内可读、可立刻分支；代价是并发受限于模型一次消息里发几个工具调用、planner 上下文被串行拉长。

2. **planner 的"每轮新建会话"是两侧共有的事实，但上下文连续性机制完全不同。** 本插件每轮 `startActivation({provider:'spawn', label:'explore-planner'})`（`src/engine.js:106-114`），宿主是否复用会话本审查无法从插件代码确认（见 §4）。ARTEX 每轮确实新建 agentcore session，但**绑定稳定 `SessionID`（`exp<id>-planner`）+ `transcript` 续接**，所以"会话是新的、上下文是连续的"（`agent/planner.go:441-447`、`agent/planner.go:465`）。本插件把跨轮连续性放在"每轮重新喂 overview JSON"上（`src/engine.js:118-144`），没有 ARTEX 那种跨唤醒待办（`agent/planner.go:108-117`、`agent/planner.go:462`）。

3. **冷节点压缩（digest）本插件只实现到"渲染层折叠"，ARTEX 实现到"上下文压缩层"。** 本插件 `digest.js` 用**固定模板**生成摘要、按 `ownerIntentId` 分组、最多 4 组、只影响快照图的可见节点（`src/digest.js:8-9`、`src/digest.js:33-47`、`src/digest.js:89-104`、`src/snapshot.js:105-167`）；planner 每轮的 overview 仍然把最近 8 条事实/发现原样列出，**不含 digest**（`src/engine.js:140-141`）。ARTEX 的 digest 是 LLM 生成的综合结论（`agent/compaction.go:514-548`），有 R=6 轮去抖 / N=20 未压缩 / M=8 活跃 digest / 60s 冷却（`agent/compaction.go:39-45`、`agent/compaction.go:55-58`），按真实边做 union-find 分组并做"共同父"救援（`agent/coldgraph.go:210-278`），并且在 planner 的 overview 里**用 digest 替换成员**（`agent/tools.go:396-410`、`agent/tools.go:470-509`）。也就是说：本插件的 digest 是"给眼睛看的"，ARTEX 的 digest 是"给模型省上下文的"。

4. **收尾产物只在 4 条 done 路径上产生，`stopped/failed/重启` 一律没有报告。** 本插件 `finish()` 只在 `max_rounds` / `max_intents` / `goals_proven` / `no_progress` 四个分支被调用（`src/engine.js:60-98`），`fail()` 与 `/explore stop` 都不生成报告（`src/engine.js:208-222`、`src/commands.js:177-195`），文档已承认这一点（`docs/DETAIL.md:58`）。ARTEX 的报告是**按需渲染**的 HTTP 接口，任何状态下都能出（`server/server.go:3841-3862`），另有 findings 级导出（md / md-zip / csv / json，`web/src/app/(main)/function/findings/page.tsx:1207-1256`）与任务归档包（`server/task_archive_package.go`）。

5. **可恢复性是本插件最大的工程缺口。** ARTEX 启动时恢复任务、把残留 `running` 意图重置为 `open`、恢复 paused 状态、为带 timeout 的任务重挂 deadline（`server/server.go:264-294`、`db/exploration.go:308-320`）。本插件没有 mount 时的任何对账：引擎 `runs` 是内存 Map（`src/engine.js:23`），进程重启后任务停在 `running`、意图停在 `running`，而 `explore_run_worker` 只接 `queued`（`src/tools.js:495`），该意图从此不可再被领取。

6. **预算与终止条件本插件只落地了一半。** 真正生效的只有 `maxRounds` 与 `maxIntents`（`src/engine.js:60-69`）；`maxWallclockMs`、`maxTokens` 只写入任务记录、**从不参与判定**（`src/plugin.js:19-20`、`src/tools.js:333-334`），`workers` 预算也只作为 planner 提示词里的建议（`src/prompts.js:12`、`src/prompts.js:29`）。ARTEX 有任务级 deadline 协调器 + 收尾时序（`server/engine_timeout.go:17-18`、`server/engine_timeout.go:205-260`）、每 run 的 `MaxTurns`/`MaxDuration` 夹逼与 wrap-up 落库（`agent/wrapup.go:9-14`、`agent/planner.go:429-437`）、以及 worker 的多终态分流（`server/engine.go:1133-1152`）。

---

## 2. 对比矩阵

### 2.1 工作流：节点、状态机、planner/worker、血缘

| # | 维度 | ARTEX（证据） | 本插件（证据） | 差异性质 |
|---|---|---|---|---|
| A1 | 节点种类 | `begin`(废弃)/`goal`/`intent`/`fact`/`finding`/`hint`/`digest`；任务根是 `fact`+`state=origin`（`db/constants.go:4-26`） | `goal`/`intent`/`fact`/`finding`/`hint`/`digest`，**无根节点/起点**（`src/model.js:4`） | 缺失：无 origin 根，意味着"意图必须连到事实"的不变量无法表达 |
| A2 | 关系集 | 5 种：`spawns`（origin→goal）/`derived_from`/`yields`/`proves`/`covers`；`anchors` 是**独立表** `exploration_anchors`（`db/constants.go:33-40`、`db/findings.go:396`） | 6 种边关系，**`anchors` 也是边**（连到 entity 节点）；`covers` 只在 digest 内部用（`src/model.js:7`、`src/tools.js:120-133`） | 取舍：本插件把资产锚点统一进边表，简化了实现；失去 ARTEX "资产图与探索图分离"的语义 |
| A3 | 目标产生 | 第 0 轮由专用 goals agent 拆解，还顺带抽取操作约束与测试范围（`server/goals.go:20-66`、`agent/goals.go:19-46`） | 由用户 `--goal` 直接生成；无目标拆解器（`src/commands.js:78-79`、`src/taskops.js:20-30`） | 缺失：目标质量完全依赖用户输入 |
| A4 | 意图父锚点 | 必须锚在**已确认 fact/finding** 上，否则报错；顶层意图自动 `derived_from` origin（`agent/tools.go:1036-1046`、`agent/tools.go:1080-1087`） | `parents` 可选；未给则①反查锚定实体的 fact/finding 最多 3 个②退化为 `goal --spawns--> intent`；**若当前无 open goal 则无任何父边**（`src/tools.js:434-465`） | 更差：会出现"没有父边的孤儿意图"；且 `spawns` 语义与 ARTEX（origin→goal）不同 |
| A5 | 意图批量 | `add_intent` 支持 `intents[]` 批量，逐条返回 id 与错误（`agent/tools.go:1091-1145`） | 支持 JSON 数组，最多 `min(20, 剩余预算)`（`src/tools.js:420`） | 相当 |
| A6 | finding 反向血缘 | finding 由 `intent --yields--> finding` 连入；另有"从 finding 派生新意图"的加深路径，方向是 `finding --derived_from--> 新意图`（`db/finding_traffic.go:376`、`db/findings.go:438-441`） | finding 只写 `intent --yields--> finding`，无反向 `derived_from`（`src/tools.js:718-725`） | 缺失：没有"从一条发现再派一条意图"的显式能力 |
| A7 | goal proves | `prove_goal` **强制** goal_id + evidence_id，写 `evidence --proves--> goal`，并置 `met`；当所有 goal 都 met 时自动 `GoalMet`（`agent/tools.go:1157-1203`） | `evidenceId` 可选；无证据时 goal 直接置 `proven`，图上目标孤立（`src/tools.js:571-597`） | 更差：允许"无证据的证明"，与"证据化"目标相悖 |
| A8 | 任务完成判定 | planner 返回 `met` → 引擎落 `done` 并**取消在跑 worker**（`server/engine.go:884-894`） | 每轮后检查 `goals.length>0 && every(proven)` → `done`（`src/engine.js:83-86`、`src/engine.js:155-158`） | 相当（判定位置不同） |
| A9 | 其他终止 | 步数/超时 wrap-up、任务超时收尾时序、goalless 分支按 frontier 收尾（`agent/wrapup.go:9-14`、`server/engine_timeout.go:17-18`、`server/engine.go:841-857`） | `no_progress`：连续 2 轮 facts+findings+entities 无增长即 `done`（`src/engine.js:9`、`src/engine.js:88-98`） | 更差：2 轮无增长会误杀"慢探索"（例如连续两轮只在证明目标） |
| A10 | 唤醒机制 | 事件（worker done/finding/hint/goal）+ 心跳（默认 600s）+ debounce 合并，进入 `Plan` 前串过多道门（暂停/删除/终态/收尾中/无 open goal/准入/ctx 已取消）（`server/engine.go:800-914`、`server/engine.go:779-787`） | 纯串行同步循环，无唤醒队列、无 debounce、无心跳（`src/engine.js:53-100`） | 取舍（同步闭环更简单）；代价是无"去监督在跑 worker"的能力 |
| A11 | 并发领取 | DB CAS `ClaimIntent`，可跨进程（`server/engine.go:1237-1245`） | 进程内 `Set` 锁 + `state` 前置校验（`src/tools.js:6-7`、`src/tools.js:497-499`） | 取舍：单进程够用；重载/多实例即失效 |
| A12 | 中断控制 | `Pause` 取消在跑 planner/worker（`server/engine.go:176-181`）；`kill_work`/`steer_work` 针对单条 work（`agent/tools.go:1676-1738`） | `pause` 只改任务状态，**不取消在跑一轮**——循环要等 `activate` 返回才看到 `paused`（`src/commands.js:177-195`、`src/engine.js:57-59`）；无 steer/kill | 更差：30 分钟超时的一轮内，"暂停"实际不生效（`src/engine.js:10`） |
| A13 | 崩溃/重启恢复 | 启动恢复任务、`ResetRunningIntents`、恢复 paused、重挂 deadline（`server/server.go:264-294`、`db/exploration.go:308-320`） | 无任何 mount 对账；残留 `running` 意图永久卡死（`src/engine.js:23`、`src/tools.js:495`） | 缺失（高影响） |
| A14 | 意图状态机 | open/running/paused/done/blocked/exhausted/stopped/deleted，终态按原因分流（`server/engine.go:1091-1152`、`db/constants.go:28-31`） | queued/running/done/failed（`src/tools.js:422-432`、`src/tools.js:788`） | 更差：无法区分"撞预算"与"跑完"与"被终止" |
| A15 | 活动流 | 每个 planner/worker 步骤 emit 成 `Activity`，SSE 推送，会话列表据此渲染（`server/engine.go:865-874`、`server/engine.go:1000-1005`） | `activities` 表已建但**从不写入**（`src/store.js:134-143` 无调用点） | 缺失：无执行过程可观测数据 |
| A16 | planner 跨轮待办 | SDK `TodoStore` 按 exploration 常驻，每轮渲染进 user 输入（`agent/planner.go:108-117`、`agent/planner.go:127-143`、`agent/planner.go:462`） | `task.todo` 字段存在但**从不写入**；无 `explore_set_todo` 工具（`src/model.js:52`、`src/engine.js:131`） | 缺失 + 文档漂移（`docs/DESIGN.md:120`、`docs/DESIGN.md:288` 声称有） |
| A17 | 工具角色裁剪 | 显式三套：`PlannerTools`/`WorkerTools`/`MainAgentTools`，并有"为什么不给 worker"的注释（`agent/tools.go:2033-2053`、`agent/tools_insert.go:643-679`） | 16 个工具（含 1 个已废弃 `explore_claim_intent`）**全局注册**给所有 agent（`src/tools.js:800-802`）；只有 `explore_run_worker` 检查"planner-only"（`src/tools.js:493`） | 更差：`create_intents`/`prove_goal`/`upsert_entity` 无任何调用者校验；`record_fact`/`record_finding`/`finish_work` 只校验意图处于 `running`，不校验"是不是我的意图"，因此 planner 或任务会话可写进别人的意图（`src/tools.js:634`、`src/tools.js:691`、`src/tools.js:787`） |
| A18 | 去重/幂等 | 锚点插入 `ON CONFLICT DO NOTHING`；意图/事实无内容级去重，靠提示词约束 | 锚点边去重（`src/tools.js:120-124`）；实体按 profile key 归一并串行化（`src/tools.js:17-28`、`src/tools.js:97-118`）；`finish_work` 幂等（`src/tools.js:784-786`）；**意图无去重** | 相当（两侧都主要靠提示词） |
| A19 | 多任务/继承/队列 | 任务列表 + 并发准入 + 持久 FIFO 队列（`server/goals.go:96-130`）；新任务可只读继承源任务黑板与资产（`server/server.go:2509-2528`、`web/.../tasks/page.tsx:3289-3299`） | 一会话一任务；`listTasks` 存在但无列表 API/UI；不做跨任务继承（`src/store.js:87-93`、`docs/DESIGN.md:60`） | 取舍（D11 明确不做继承）+ 缺失（任务列表） |

### 2.2 冷节点压缩（digest）专项

| # | 维度 | ARTEX（证据） | 本插件（证据） | 差异性质 |
|---|---|---|---|---|
| A20 | 触发 | minor：未压缩冷节点 ≥N=20；major：活跃 digest ≥M=8；每次 planner 轮调 `maintain`（`agent/compaction.go:68-102`、`agent/compaction.go:77-78`） | 结论数 ≥ `digestThreshold`（默认 10，最小 2）即触发；在**每轮 planner 之后同步 await**，收尾时再跑一次（`src/digest.js:19`、`src/digest.js:29`、`src/engine.js:80-82`、`src/engine.js:165-167`） | 更差：同步压缩加在热路径上（ARTEX 明确"丢到后台 goroutine" `agent/compaction.go:85-100`） |
| A21 | 冷/热判定 | 可达性：活意图（open/running/paused）的祖先 + 活意图的直接子节点为 hot；其余可折叠（`agent/coldgraph.go:99-132`）；再叠加 R=6 轮去抖（`agent/coldgraph.go:183-191`） | "最新 6 条结论保持热" + 所属意图必须非 running/queued（`src/digest.js:9`、`src/digest.js:32-41`） | 更差：无环依赖分析、"最新 N 条"与图结构无关 |
| A22 | 分组 | union-find：真实边连通 + "共同父"单例救援；每组 ≥K=2；父节点只作 **anchor 上下文**、不作成员（`agent/coldgraph.go:196-278`） | 仅按 `ownerIntentId` 分组（≈只用了"共同父"规则），组内 ≥2，最多 4 组（`src/digest.js:33-47`） | 更差：无法把"跨意图的一条链"折成一个 digest |
| A23 | 摘要内容 | LLM 生成综合结论，带"不罗列/保留区分度/保留 confidence/带 id"约束（`agent/compaction.go:514-530`、`agent/compaction.go:533-548`） | 模板拼接：`压缩：意图「…」· N 条结论 · 首条摘要`，截断 240 字（`src/digest.js:89-104`） | 更差（语义质量）；但**更便宜、可复现**（优点） |
| A24 | 复用/失效 | `signature`(成员 id+content_version+anchor) + `generation`；major 时签名未变则**跳过 LLM**，过期 digest `superseded` 并原子重接 covers（`agent/coldgraph.go:285-294`、`agent/compaction.go:195-250`） | 无 signature/generation，digest 一旦生成**永不更新、永不合并、永不退役**（`src/digest.js:50-80`） | 缺失（长期运行会积累碎片） |
| A25 | 成员是否隐藏 | 渲染层 `collapseDigestGraph` 隐藏成员并把边重连到 digest，`covers` 不画（`web/src/components/exploration-graph.tsx:141-178`）；**planner overview 也隐藏成员**并用 `cold_digests` 替代，且做"复活检查"（`agent/tools.go:401-410`、`agent/tools.go:470-509`） | 快照图隐藏成员并重连（`src/snapshot.js:105-131`）；**planner overview 不隐藏**（`src/engine.js:140-141`），`explore_list_nodes` 也返回全部 | 更差：压缩没有真正减少模型上下文 |
| A26 | digest 展开 | `expand_digest(id)` 支持"从 digest 回到成员详情"（`agent/tools_digest.go:7-13`、`agent/tools_digest.go:120-125`） | 客户端卡片只显示 `members` 标签（最多 10 个）+ 总数（`src/snapshot.js:164-165`、`client.js:795-801`） | 缺失 |
| A27 | 覆盖/血缘是否参与 | digest 节点被排除在因果图算法之外（`agent/coldgraph.go:66-68`）；covers 是"派生视图层、不是探索因果" | digest 不参与 coverage 计算（`src/snapshot.js:16-31` 只看 anchors）；但 `covers` 边会被 buildGraph 全部跳过（`src/snapshot.js:115`） | 相当（都隔离） |

### 2.3 最终产物：报告、图、持久化

| # | 维度 | ARTEX（证据） | 本插件（证据） | 差异性质 |
|---|---|---|---|---|
| B1 | 报告生成时机 | 按需：`GET /api/report` 每次现渲染（`server/server.go:3841-3862`），任何任务状态都可出 | 仅 `done` 的 4 条路径落盘一次（`src/engine.js:60-98`、`src/engine.js:169-180`）；`stopped/failed` 无 | 更差（见 §1-4） |
| B2 | 报告内容 | 标题/目标/生成时间 + 摘要（发现数 + 按资产类型的计数）+ 按 severity 排序的逐条发现（severity/name/summary/PoC 代码块）（`report/report.go:49-92`） | 标题/任务 id/状态/轮次/实体数/事实数/发现数 + 发现列表（**按创建顺序、未按 severity 排序**，`code-audit` 无覆盖行）（`src/profiles/code-audit.js:56-82`、`src/profiles/doc-research.js:52-77`） | 更差：无 severity 排序、无 PoC 代码块、无时间戳、无资产维度 |
| B3 | 报告落盘位置 | 数据库 + 任务工作目录 `<workDir>/tasks/<taskID>`；报告本身不落盘（按需渲染） | 写入**任务会话 cwd** 下 `.dsh-explore/<taskId>.md`（`src/engine.js:174-179`）——若 cwd 就是被审计仓库，等于往被审计项目里写文件 | 更差（卫生问题）+ 更优（有可留存的实物） |
| B4 | 其他收尾产物 | findings 汇总 md / 一漏洞一 md 打包 zip / CSV / JSON（`report/findings.go:37-168`、`server/server.go:2097-2178`）；单漏洞详细报告由 reporter agent 写回（`agent/promptcatalog.go:72-107`）；任务归档包（tar.zst，可还原，`server/task_archive_package.go:22-62`） | 只有 `report.md` | 缺失 |
| B5 | 图的最终形态（画布） | React Flow：`fitView` + `minZoom=0.1` + `onlyRenderVisibleElements`；`Controls`；`MiniMap` 可拖动可缩放；左上面板含节点图例 + 边图例；边**始终带中文标签**、`MarkerType.ArrowClosed` 箭头、当目标是 running 意图时 `animated`（`web/src/components/exploration-graph.tsx:537-604`） | 手写 HTML+SVG：卡片 210×88、自绘迷你地图（点击居中）、边为三次贝塞尔**无箭头**、标签可开关（localStorage 持久化）、hover/选中高亮邻居（`client.js:231-234`、`client.js:372-390`、`client.js:576-617`、`client.js:733-779`） | 更差（默认信息量/交互件）+ 更优（零依赖、标签可关） |
| B6 | 卡片信息 | 类型图标+色块、状态徽标、优先级 `P{n}`、running 脉冲点、继承 `来源 #id` 徽标、`#节点id`、摘要 3 行（`exploration-graph.tsx:296-360`） | 色块+类型名、`severity ?? state`、摘要 2 行、节点 id 或"N 个节点被压缩"（`client.js:619-674`） | 更差：无优先级、无 running 指示、无继承来源 |
| B7 | 节点详情 | 抽屉（Sheet）：类型/状态/优先级/来源/时间、digest 的压缩结论 + **可点击的成员列表**、原始 JSON + 复制按钮（`exploration-graph.tsx:373-513`） | 左下浮层：类型+状态、label、digest 成员文本、id（`client.js:782-805`） | 更差：无原始数据、无跳转成员 |
| B8 | 布局算法 | DFS 断环 → 最长路径分层 → 4 轮 barycenter；`COL_W=360`、`ROW_H=140`；位置在轮询间保留（`exploration-graph.tsx:180-181`、`exploration-graph.tsx:194-293`、`exploration-graph.tsx:543-548`） | 同族算法（同一套 DFS/分层/barycenter），`COL_W=320`、`ROW_H=120`、额外 `x=80,y=40` 边距与显式 `width/height`；节点拖动偏移单独存（`client.js:250-355`、`client.js:399-404`） | 相当（参数不同；本插件多"拖动节点"） |
| B9 | 图数据边界 | 后端一次给到 2000 节点/5000 边，并**合并直接源任务的只读继承节点**（`server/server.go:2493-2530`）；前端每 20s 轮询且按签名跳过重建（`.../graph-tab.tsx:27-45`） | 快照按类型截断：goal 50/intent 40/fact 40/finding 40/hint 20/entity 80，超限置 `truncated` 但**前端不提示**；每 2s 轮询无条件 setState（`src/snapshot.js:93-94`、`src/snapshot.js:130-150`、`client.js:74-104`） | 更差：静默丢数据 + 轮询无差异跳过 |
| B10 | 任务与图能否回看 | PostgreSQL 持久 + 任务列表（含已归档分页）+ 归档还原 + 图/报告接口（`web/.../tasks/page.tsx:784`、`web/.../tasks/detail/page.tsx:54-63`） | KV 持久化任务/节点/边/实体（`src/store.js:20-33`），但**只有 `taskForSession(sessionId)` 一条查询**（`src/store.js:90-93`、`src/plugin.js:99-121`）；会话没了任务就查不到 | 缺失（高影响） |

### 2.4 用户交互

| # | 维度 | ARTEX（证据） | 本插件（证据） | 差异性质 |
|---|---|---|---|---|
| C1 | 创建入口 | 「任务」页右抽屉表单：名称/分类/描述/上传附件/目标/关联任务/关联企业范围/拦截规则/LLM profile 链/模板，提交后后台异步拆目标（`web/.../tasks/page.tsx:3186-3330`、`server/goals.go:28-66`） | `/explore start <dir> [--goal][--hint][--profile]`（`src/commands.js:53-118`）或模型工具 `explore_start`（`src/tools.js:295-359`）；无表单 | 缺失（无 GUI 创建）；更优（纯文本/可脚本化，零表单） |
| C2 | 运行中可观测 | 10 个 tab（会话/总览/探索链路/播报板/发现/复测/测试资产/资产覆盖图/拦截审批/报告）+ SSE 流式步骤（`web/.../tasks/detail/page.tsx:54-63`、`web/.../_tabs/sessions-tab.tsx:1331-1356`） | 主区「探索」图 + 右栏紧凑面板（状态/轮次/计数/覆盖条/目标/发现/报告路径），2s 轮询（`client.js:144-202`、`client.js:829-872`） | 缺失（无执行过程、无会话流、无时间线） |
| C3 | 控制 | 任务级暂停/恢复；单 worker 暂停/恢复/终止/删除 + **给暂停中的 worker 发消息即续跑**；planner `steer_work`/`kill_work`（`server/engine.go:176-181`、`web/.../sessions-tab.tsx:595-625`、`web/.../sessions-tab.tsx:1521-1541`） | 三个按钮：暂停/继续/停止，走 `remote.commands.execute('/explore …')`（`client.js:106-142`）；暂停非即时（见 A12） | 更差 |
| C4 | 图的交互 | 拖拽/缩放/小地图/箭头/边标签/动画/详情抽屉/只渲染可见元素 | 拖拽平移/滚轮缩放/拖卡片/小地图点击/缩放按钮/适应/1:1/边标签开关/邻居高亮（`client.js:450-467`、`client.js:479-526`、`client.js:696-732`） | 各有取舍：本插件"拖卡片"ARTEX 没有；ARTEX 的箭头/动画/可见性优化本插件没有 |
| C5 | 多任务/多会话 | 任务列表 + 归档 + 分类 + 批量暂停/删除 + 并发上限设置 + 子任务 spawn（`web/.../tasks/page.tsx:784-900`、`server/orchestration.go:170-260`） | 一会话一任务；`/explore start` 在已有任务时直接报错（`src/commands.js:67-69`） | 取舍（D11）+ 缺失（无全局视图） |
| C6 | 错误/空状态 | 每 tab 有骨架/空态；任务列表 "暂无任务，点击右上角「新建任务」开始"（`web/.../tasks/page.tsx:917`） | 右栏与主区各有"当前会话没有探索任务 + 用法提示"、错误红字、`读取中…`（`client.js:153-159`、`client.js:836-844`） | 相当（本插件空态可接受） |
| C7 | 提示词/参数可编辑 | agents 管理页可改 planner/worker/mainagent/goals 系统提示词模板 + 收尾提示词轮数（`agent/prompt.go:9-53`、`agent/promptcatalog.go:109-119`、`agent/wrapup.go:19-41`） | 提示词是代码常量 + profile 片段，只读（`src/prompts.js:11-71`、`src/profiles/code-audit.js:37-48`） | 缺失；但本插件用 profile 机制换取了"换域只写一个文件"的能力（`src/plugin.js:27`） |
| C8 | 约束/审批/范围 | `set_constraints`(allow/deny) 注入 planner/worker 系统提示（`agent/tools.go:1549-1614`、`server/constraints_api.go:19-26`）；资产拦截规则 + 审批页 | 无约束机制、无审批、无范围概念 | 缺失（域不同；但对"审计"场景也确有可用性） |

---

## 3. 需要调整的点（按影响排序）

> 只给建议与代价，不写代码。P0 = 会造成数据/结论不可用或不可信；P1 = 明显削弱闭环质量；P2 = 体验/一致性。

### P0-1 收尾产物只在 `done` 的 4 条路径产生 → 报告体系不可用
- **证据**：`src/engine.js:60-98`（4 处 `finish(...'done')`）、`src/engine.js:208-222`（`fail` 不产报告）、`src/commands.js:177-195`（`stop` 只改状态）、`docs/DETAIL.md:58`。
- **建议**：把"报告"从"收尾动作"改成"投影能力"：①新增只读路由 `GET /dsh-explore/api/report?sessionId=` 现渲染（等价 ARTEX `server/server.go:3841`）；②`stop`/`fail`/`pause` 都落一份快照式报告；③报告目录默认放到 DSH 侧（如 `reportDir` 必填或用插件数据目录），不要默认写进被审计仓库。
- **代价**：低（1 个路由 + 2 个调用点 + 默认目录调整）。风险：报告内容仍会偏薄，见 P2-1。

### P0-2 无重启对账 / 无恢复，残留 `running` 意图永久卡死
- **证据**：`src/engine.js:22-34`（`runs` 纯内存）、`src/tools.js:495`（只接 `queued`）、`src/tools.js:501-502`（置 `running`）、无 mount 对账（`src/plugin.js:38-131` 全文）。
- **建议**：①插件 apply 时扫描 `state==='running'` 的任务：把 `running` 意图回退 `queued`、重新 `engine.start`（对齐 `server/server.go:264-294` + `db/exploration.go:312-320`）；②`stop`/`fail` 时把在跑意图落到 `failed/stopped`；③claim 锁加持久化标记（或用节点 `state` 单一事实源）。
- **代价**：中低。风险：自动重启可能让多条任务同时抢模型配额，需要节流。

### P0-3 digest 没有压缩模型上下文，也没有演化能力
- **证据**：`src/engine.js:140-141`（overview 仍给原始 facts/findings）、`src/snapshot.js:105-131`（只影响渲染）、`src/digest.js:50-80`（无 supersede/signature）、`src/digest.js:89-104`（模板摘要）。
- **建议**（按性价比排序）：①**最小改动**：overview/`list_nodes` 对"已被 active digest covers"的成员折叠为 digest 一行（对齐 `agent/tools.go:401-410`），并新增 `explore_expand_digest`；②给 digest 加 `signature`（成员 id + updatedAt 哈希）与 `superseded` 状态，允许重新分组；③摘要改由 LLM 生成（可配置开关，默认关以控成本）；④把压缩移出 planner 热路径（fire-and-forget）。
- **代价**：①低；②中；③中（每次压缩一次模型调用，可加节流）；④低。

### P1-4 暂停不即时，且无单 worker 的 steer/kill
- **证据**：`src/commands.js:177-195`（pause 不 abort）、`src/engine.js:102-116`（一轮最长 30 分钟）、`src/tools.js:507`（worker 15 分钟）。
- **建议**：①`pause` 也 `engine.stop`（abort 当前 activation），恢复时从"未结算意图"续跑；②把 worker 的 activation 句柄存到 run 里，提供 `explore_kill_work`（终止某意图）与"给运行中 worker 注话"的等价能力；③意图加 `paused/stopped` 终态。
- **代价**：中。依赖宿主 subagent 是否支持中途取消/注入（见 §4 未知项）。

### P1-5 预算未落地：墙钟/token/并发数处于"只记录不执行"
- **证据**：`src/plugin.js:18-21`、`src/tools.js:333-336`、`src/engine.js:53-100`（无 wallclock/token 判定）、`src/prompts.js:12`（workers 仅提示词建议）。
- **建议**：①循环里加 `maxWallclockMs` 判定（超时落 `done/timeout` 并写报告）；②token 预算需要宿主 usage 计量，若拿不到就**从配置面移除**，避免"假开关"；③`workers` 改成提示词强约束或服务端并发闸（例如 planner 一轮内超过 N 个 `run_worker` 直接拒绝）。
- **代价**：①②低（若宿主无 usage 则改为文档标注"未实现"）；③低。

### P1-6 角色校验缺失 + 提示词里残留 ARTEX 工具名
- **证据**：`src/tools.js:800-802`（全量注册）、`src/tools.js:406-472`/`566-598`/`627-731`（无调用者校验）、`src/profiles/code-audit.js:39`（"读 graph_overview 与 todo"）、`src/profiles/code-audit.js:46`（"调用 finish_work"）。
- **建议**：①给写工具加统一的"角色门"，用 `exec.agent.id === task.sessionId` 区分 commander、用 `ownerIntentId`/claim 关系区分 worker（当前只有 `run_worker` 做了 `src/tools.js:493`）；②把 profile 提示词里的工具名改成插件真实名（`explore_overview`/`explore_finish_work`），并加一条"未知名即无效"的自检说明。
- **代价**：低。风险：过严的门会挡住"人通过任务会话直接写图"的既有用法，需要产品确认。

### P1-7 `task.todo` 与 `activities` 是空壳，且文档当成已实现
- **证据**：`src/model.js:52`、`src/engine.js:131`、`src/store.js:134-143`（无写入点）、`docs/DESIGN.md:120`、`docs/DESIGN.md:288`、`docs/DESIGN.md:457`。
- **建议**：二选一——①实现 `explore_set_todo` + overview 回显（对齐 `agent/planner.go:127-143`），并把 `activities` 真正写入（至少记录每轮 planner/worker 摘要、开始/结束、错误）；②若短期不做，就把文档与 overview 里的 `todo` 字段删掉，避免模型读到"永远空"的待办并反复尝试。
- **代价**：①低-中（写入点 3-4 处）；②零。

### P1-8 无任务列表/历史，`snapshot.intents/facts` 是死字段
- **证据**：`src/store.js:87-93`（`listTasks` 无调用方）、`src/plugin.js:99-121`（唯一路由按 sessionId）、`client.js` 只消费 `snap.{task,counts,coverage,findings,goals,graph,generatedAt}`（`client.js:144-202`、`client.js:829-872`）。
- **建议**：①新增 `GET /dsh-explore/api/tasks`（返回任务摘要 + 覆盖率 + 结束原因 + 报告路径），右栏面板顶部加"本会话/最近任务"切换；②删掉或使用 `snapshot.intents/facts`（当前每次快照都白算）。
- **代价**：①低-中（多一个只读路由 + 一个列表 UI）；②零。

### P2-1 报告内容偏薄
- **证据**：`src/profiles/code-audit.js:56-82`（无 severity 排序、无覆盖行、无生成时间、无 PoC 代码块）。
- **建议**：对齐 `report/report.go:49-92` 的骨架：生成时间、按 severity 排序、每条含证据代码块、覆盖摘要（`code-audit` 也应输出 `covered/total`）、digest 结论汇总。
- **代价**：低。

### P2-2 图的默认信息量落后于 ARTEX
- **证据**：无箭头（`client.js:590-596`）、无 running 动画、无优先级徽标（`client.js:652-657`）、截断不提示（`src/snapshot.js:136-150`）。
- **建议**：①边加箭头（SVG `marker-end`）；②running 意图卡片加脉冲点、指向它的边加动画；③`truncated` 在图上给一行"仅显示最近 N 条"；④节点上限改为"按层/按最新"并在详情里提供"加载更多"。
- **代价**：低（纯前端）。风险：手写 SVG 的性能，需要限制同时渲染的边数。

### P2-3 图数据截断策略不一致（最新 vs 最早）
- **证据**：节点 `items.slice(-limit)` 取最新（`src/snapshot.js:137`），实体 `entities.slice(0, 80)` 取最早且未排序（`src/snapshot.js:147`）。
- **建议**：实体按 `updatedAt` 倒序后取最新，或按"被 anchors 引用次数"排序；并把排序规则写进 `label/order` 注释。
- **代价**：零。

### P2-4 "无证据也能 prove_goal" 与"无父边的孤儿意图"
- **证据**：`src/tools.js:571-597`（`evidenceId` 可选）、`src/tools.js:449-465`（无 open goal 且无 parents 时不写任何边）。
- **建议**：①`prove_goal` 缺 `evidenceId` 时要么拒绝、要么降级为 `asserted` 状态并在图上标注"无证据"；②给插件加一个隐式根节点（等价 ARTEX origin），保证任何意图都有父边。
- **代价**：低-中（加根节点会影响布局与覆盖统计口径，需要回归）。

### P2-5 `no_progress` 阈值过于激进
- **证据**：`src/engine.js:9`、`src/engine.js:88-98`。
- **建议**：把"进展"定义从"新增节点数"改为"新增节点 ∪ 新证明目标 ∪ 覆盖增长"，并把阈值做成配置（默认 2→3），或要求"连续 N 轮且 planner 明确表示无新方向"。
- **代价**：低。

---

## 4. 未知与未能验证项

1. **DSH `subagents.startActivation` 的会话语义【未知】**。插件用 `provider:'spawn'` + `label` 表示"每轮新会话"（`src/engine.js:106-114`），但宿主是否真的每轮新建、是否复用 transcript、`delivery:'caller'` 返回的 `result.output` 是否总是含完整文本，本审查无法从插件代码确认。文档仅描述期望行为（`docs/DESIGN.md:196`）。
2. **`maxDepth: 4` 的必要性【未知】**。`src/engine.js:14`、`src/tools.js:515` 显式抬高深度，注释说是为了让"被委托会话里启动的任务"仍能展开两级子代理；宿主默认深度策略未在本审查范围内验证。
3. **持久化是否跨重启生效【文档】**。`ctx.storageDomain` 落盘由宿主负责（`docs/DESIGN.md:507` 的验收步骤），本次未实际重启验证。
4. **profile 提示词里的短工具名是否会被模型解析成有效工具【未知】**。`src/profiles/code-audit.js:39`/`46`、`src/profiles/doc-research.js:35`/`42` 使用 `graph_overview`、`finish_work`、`todo` 等名称，插件实际注册名是 `explore_overview`/`explore_finish_work`（`src/tools.js:148`、`src/tools.js:772`）。若宿主不做前缀归一，模型会调用不存在的工具。
5. **客户端插件在当前构建里是否真的渲染【未知】**。`src/plugin.js:52-93` 仍保留 `/dsh-explore/api/debug` 与 `/client-log` 两条**诊断路由**（注释写"Temporary diagnostic"），暗示客户端挂载曾有过排障需求；本审查未在浏览器里验证 tab 与主区视图。
6. **ARTEX 的所有结论均为静态阅读【未知/未运行】**。尤其：任务超时收尾时序（`server/engine_timeout.go`）、并发准入与 FIFO（`server/goals.go:96-130`）、归档还原（`server/task_archive_package.go`）、SSE 会话流（`server/server.go` + `sessions-tab.tsx`）都未实跑验证。
7. **ARTEX 继承图（`exploration_sources`）的完整语义【部分未知】**。仅确认图接口会合并直接源任务节点并标记只读（`server/server.go:2509-2528`），继承的写保护与去重细节未逐行核对（`db/exploration_sources.go` 未通读）。
8. **本插件 `no_progress` 是否误杀真实长任务【推断】**。由 `src/engine.js:88-98` 的计数口径推出，未用真实任务统计验证。
9. **两侧"worker 失败后如何处理"的边界【部分未知】**。本插件把 worker 异常统一落 `intent.failed` 并返回错误（`src/tools.js:519-540`），但 planner 之后是否会重派、是否有连败阈值，代码里没有；ARTEX 有 `blocked/exhausted` 与重跑工具（`server/engine.go:1133-1152`、`db/exploration.go:322-336`）。
10. **关闭 `digest` 后的行为一致性【码 + 意图未知】**：`src/engine.js:80`/`165` 两处都受开关控制，但 `snapshot` 仍会渲染已存在的 digest（`src/snapshot.js:105`）——关闭开关不会撤销历史 digest，这点是设计意图还是遗漏未确认。

---

## 5. 附：关键文件与行号索引

### 5.1 本插件 `E:\DSH-ARTEX\DSH-ARTEX`

| 文件 | 关键内容 | 行号 |
|---|---|---|
| `src/plugin.js` | 默认预算/开关、三条只读路由（含 2 条诊断路由）、生命周期 | 16-25、52-93、96-122、124-130 |
| `src/engine.js` | 循环与四种收尾、planner 激活、overview、进展判定、报告落盘、fail | 53-100、102-116、118-158、160-206、208-222 |
| `src/tools.js` | 16 个工具定义（含 1 个废弃）、claim 锁、实体串行化、角色检查（仅 run_worker）、意图父边推导、prove_goal、record_*、finish_work | 6-28、295-359、396-473、475-555、557-599、601-732、734-797、800-802 |
| `src/commands.js` | `/explore` 子命令、预算解析、pause/resume/stop、wake、kickoff、任务上下文注入 | 27-51、53-118、167-195、197-309 |
| `src/store.js` | 6 张表、任务/节点/实体/边/活动查询（活动无写入点） | 20-33、80-143 |
| `src/model.js` | 节点种类、边关系、`buildTask`（`todo: []`） | 4-7、41-58 |
| `src/digest.js` | 压缩触发、hot 保留、按 ownerIntent 分组、模板摘要、covers 边 | 8-9、18-47、50-82、89-104 |
| `src/snapshot.js` | 覆盖统计、图投影（截断、折叠、反向边去重、digest 卡片） | 10-82、93-172 |
| `src/prompts.js` | planner/worker 提示词、worker 并发数建议 | 11-40、49-71 |
| `src/taskops.js` | 任务创建（goal/hint 落库） | 10-43 |
| `src/profiles/code-audit.js` | 实体词表、coverageUnit、归一化、提示词（含 `graph_overview`/`finish_work` 旧名）、report | 11-35、37-48、56-82 |
| `src/profiles/doc-research.js` | 同上（第二 profile） | 9-31、33-44、52-77 |
| `client.js` | 轮询、控制按钮、右栏面板、布局算法、卡片/边/小地图/详情、tab 与主区注册 | 74-142、144-234、250-355、361-527、537-617、619-807、829-914 |
| `docs/DESIGN.md` | 决策记录、角色映射、状态机、工具面（含未实现的 `set_todo`/`steer_work`/`search_traces`）、里程碑 | 46-61、176-196、200-264、266-304、437-462、505-580 |
| `docs/DETAIL.md` | 已承认的限制（报告只在 done、轮询、无恢复） | 33、54-59 |

### 5.2 ARTEX `E:\ARTEX`

| 文件 | 关键内容 | 行号 |
|---|---|---|
| `server/engine.go` | Run（planner goroutine + N worker goroutine）、plannerLoop、workerLoop、claimNext、runIntent 终态分流、Pause | 748-777、800-914、916-960、1237-1245、982-1157、176-181 |
| `server/engine_timeout.go` | 任务超时收尾时序、终局 planner 轮 | 17-18、205-260 |
| `server/goals.go` | 任务启动序列、目标拆解、并发准入/FIFO | 20-66、96-130 |
| `agent/planner.go` | Plan（compactor、situational、稳定 SessionID、跨轮 todo、wrap-up、输入里的"必须产意图"硬底线） | 106-145、355-473（尤其 360、382、441-447、462、465） |
| `agent/worker.go` | Worker 会话 id、Execute、worker 提示词 | 90-104、349-361、230 |
| `agent/tools.go` | graphOverviewData（含 hidden/cold_digests/coverage）、add_intent、prove_goal、record_fact、set_goals、kill/steer、PlannerTools | 354-533、1032-1145、1157-1215、1300-1405、1441-1470、1676-1738、2033-2053 |
| `agent/tools_digest.go` | `expand_digest` 成员还原 | 7-13、120-125 |
| `agent/tools_insert.go` | WorkerTools / MainAgentTools 角色裁剪 | 643-679 |
| `agent/compaction.go` | 触发阈值、maintain/minor/major、foldBlock 复活检查、锁与冷却、LLM 压缩 | 39-45、55-58、68-102、108-188、195-282、311-329、514-548 |
| `agent/coldgraph.go` | R/K 参数、过滤 covers、hotSet、stamp、eligible、union-find 分组、signature | 40-45、66-68、99-132、161-191、196-278、285-294 |
| `agent/wrapup.go` | 收尾提示词（planner/worker/mainagent）与轮数 | 9-48 |
| `agent/prompt.go` / `agent/promptcatalog.go` / `agent/goals.go` | 提示词可覆盖、内置种子、goals 拆解器 | 9-53 / 109-119 / 19-46 |
| `db/constants.go` | 节点种类、digest 状态、origin、5 种关系 | 4-40 |
| `db/exploration.go` | ResetRunningIntents、ReopenIntent、Frontier/HasActiveIntent | 308-336、1136-1170 |
| `db/findings.go` | 从 finding 派生意图（`derived_from`）与 anchor 复制 | 375-441 |
| `report/report.go` | 报告骨架（摘要/资产计数/severity 排序/PoC 代码块） | 49-92 |
| `report/findings.go` | findings 汇总 md、单条 md、文件名、CSV（BOM） | 37-200 |
| `server/server.go` | getReport、explorationGraph（2000/5000 + 继承）、restoreTaskRuntimes、findings 导出 | 3841-3862、2493-2530、264-294、2097-2178 |
| `server/task_archive_package.go` | 任务归档包（tar.zst + journal） | 22-62 |
| `server/constraints_api.go` | 操作约束注入 planner/worker | 14-26 |
| `web/src/components/exploration-graph.tsx` | relLabel/relColor、collapseDigestGraph、computeLayout、节点卡、详情抽屉、ReactFlow 配置（Controls/MiniMap/Panel/箭头/动画） | 47-59、141-178、180-293、296-360、373-513、515-604 |
| `web/src/app/(main)/function/tasks/detail/page.tsx` | 10 个 tab 与任务控制 | 54-63、329-449 |
| `web/src/app/(main)/function/tasks/detail/_tabs/graph-tab.tsx` | 图轮询与签名去抖 | 17-46 |
| `web/src/app/(main)/function/tasks/detail/_tabs/sessions-tab.tsx` | 会话列表（main/planner/worker/system）、worker 控制与发消息 | 144-148、321-328、595-625、1521-1541 |
| `web/src/app/(main)/function/tasks/detail/_tabs/report-tab.tsx` | 报告渲染与复制 | 14-90 |
| `web/src/app/(main)/function/tasks/page.tsx` | 新建任务表单、批量/暂停/归档/删除、并发设置 | 784-917、3186-3330 |
| `web/src/app/(main)/function/findings/page.tsx` | findings 导出（范围 × md/md-zip/csv/json） | 1207-1256 |
| `web/src/app/(main)/function/findings/detail/lineage.tsx` | 单漏洞的血缘子图 | 12-50 |

### 5.3 逐一核对的"易偏差点"结论

| 待核对问题 | 结论 | 证据 |
|---|---|---|
| ARTEX planner 是否每轮新建子会话？ | **是新建 session，但稳定 SessionID + transcript 续接**，上下文连续、待办常驻 | `agent/planner.go:441-447`、`agent/planner.go:465`、`agent/planner.go:108-117` |
| worker 与 planner 的父子关系？ | **平级**：worker 是引擎 goroutine 池，从 frontier 领取；planner 只能 kill/steer，不能执行 | `server/engine.go:763-767`、`server/engine.go:1237-1245`、`agent/tools.go:2033-2053` |
| intent 如何带 parents？ | 必须 fact/finding，逐条 `derived_from`；顶层挂 origin；批量提交 | `agent/tools.go:1036-1087` |
| finding 如何反向 derived_from？ | 只在"从 finding 派生新意图"路径出现，方向 `finding --derived_from--> 新意图` | `db/findings.go:438-441` |
| goal 如何 proves？ | `prove_goal` 强制证据，写 `evidence --proves--> goal`，全达成即自动完成 | `agent/tools.go:1157-1203` |
| 压缩触发条件？ | minor N=20 未压缩冷节点 / major M=8 活跃 digest，R=6 轮去抖，60s 冷却，5min 上限 | `agent/compaction.go:39-58`、`agent/compaction.go:77-78` |
| 成员是否隐藏？ | 图与 **planner overview 都隐藏**，并有复活检查 | `exploration-graph.tsx:141-178`、`agent/tools.go:396-410` |
| digest 是否参与覆盖/血缘？ | 不参与：covers 被冷图算法过滤，覆盖看资产/fact | `agent/coldgraph.go:66-68`、`agent/tools.go:524-533` |
| ARTEX report/收尾产物？ | 按需 md 报告 + findings 四种导出 + 单漏洞报告 + 任务归档包 | `server/server.go:3841`、`report/findings.go`、`server/task_archive_package.go` |
| ARTEX 任务创建/图入口？ | 「任务」页右抽屉创建；图在任务详情「探索链路」tab；另有「资产覆盖图」「播报板」 | `tasks/page.tsx:3186`、`detail/page.tsx:54-63` |
| 我们入口差异？ | 顶部主区「探索」view + 右栏 tab；无表单、无任务列表 | `client.js:892-903` |
| `digest.js` vs `compaction.go` | 触发（阈值 vs R/N/M）、分组（ownerIntent vs union-find+救援）、摘要（模板 vs LLM）、演化（无 vs signature/supersede）、可见性（仅图 vs 图+overview） | §2.2 全表 |
| `computeLayout` 差异 | 同族算法；参数 `COL_W 320/360`、`ROW_H 120/140`、卡片 210×88/240、本插件有 x/y 边距；ARTEX 边**有标签+箭头+动画**，本插件标签可开关、无箭头 | `client.js:231-234`、`client.js:250-355`、`exploration-graph.tsx:180-181`、`exploration-graph.tsx:562-568` |
| 预算/终止/claim 锁差异 | 本插件仅 rounds/intents 生效，claim 为进程内锁；ARTEX 有 deadline 协调器、MaxTurns/MaxDuration 夹逼、DB CAS、终态分流 | §2.1 A9-A14 |
| ARTEX 有而我们没有的交互 | 任务列表/历史/归档、finding 详情与导出、资产图/覆盖图、播报板、审批、worker 会话流与 steer、提示词编辑、约束 | §2.4 |
| 我们有而 ARTEX 没有的 | 单一文本入口（命令/工具）零表单建任务；域中立 profile 机制（两个领域共用一套内核）；手写零依赖图（可关边标签、可拖卡片）；planner 同轮读 worker 报告 | `src/plugin.js:27`、`src/profiles/*.js`、`client.js:231-355`、`src/tools.js:508-518` |
