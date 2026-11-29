# DSH-ARTEX — 自主探索引擎插件 设计文档

> 版本 v0.1 · 2026-11-29 · 状态：待评审
> 参考实现：`E:\ARTEX`（AGPL-3.0，**只作架构参考，不复制代码**）
> 宿主：DeepSeek Harness（profile = `desktop`，Web GUI `http://127.0.0.1:7403`）

---

## 1. 一句话

把 ARTEX 的「双图 + 事件驱动 planner/worker」工作流，做成一个**领域中立的 DSH 插件**：
内核固定、领域由 profile 注入。首个 profile 用「代码库审计」验证内核确实通用。

---

## 2. 背景与目标

### 2.1 ARTEX 里真正值得移植的东西

ARTEX 是 Go + PostgreSQL 的自主渗透系统，但可移植的不是它的 Go 代码或 51 张表，而是四层机制：

1. **双图**：全局实体图（客观事实、程序去重）+ 每任务探索图（goal/intent/fact/finding/hint + 血缘边），两图用锚点相连。
2. **角色分工**：goals 拆目标 → planner（唯一意图生产者；事件驱动、**每轮全新会话**、靠按任务共享的 todolist 跨轮续接）→ worker ×N（领一条意图、真实执行、写回即停）→ mainagent（人在环路）。
3. **事件闭环**：图变（debounce）→ 唤醒 planner → frontier → worker 执行 → 写回 → 再唤醒 → `prove_goal` 收官；无新方向即收敛。
4. **可观测与可控**：覆盖度、执行过程可回查、人在环路 steer/kill、预算与审批门。

### 2.2 为什么不是直接搬

- ARTEX 是常驻服务 + Postgres + MITM 代理；DSH 是 turn 驱动的 agent 宿主，插件只能"借壳"。
- ARTEX 的资产图分类法是渗透专用的；直接搬会把插件焊死在网络安全域。
- ARTEX 是 AGPL-3.0：**翻译 Go 代码会传染许可证**。本项目的做法是「按语义重实现」，只借架构。

### 2.3 非目标（v0.1 明确不做）

| 不做 | 原因 |
|---|---|
| MITM 流量录制 / 回放 | 需要自带 CA 的代理，与本次验证目标无关；后续可作为某个 profile 的插件 |
| 兼容 Postgres / 迁移 ARTEX 数据 | 插件自带存储；跨系统同步是另一个项目 |
| 渗透专用工具链（nmap/HTTP exploit） | 首版 profile 是代码库审计，只用 read/grep/bash |
| 独立 dashboard 整页 | DSH 没有稳定的整页挂载点；首版做会话内面板 |
| 多任务并发调度 | 先证明单任务闭环；并行在 M3 |
| 跨任务继承（coldgraph/inheritance） | ARTEX 的高级特性，M4 以后再看 |

---

## 3. 决策记录

| # | 决策 | 结论 | 理由 |
|---|---|---|---|
| D1 | 形态 | **原生重实现**，不依赖 ARTEX 后端 | 用户选择；否则内核仍在 ARTEX 里 |
| D2 | 领域 | **通用内核 + profile**；首版 profile = 代码库审计 | 用户要求通用，不做渗透特化；非渗透 profile 才能证明通用性 |
| D3 | 任务形态 | **每任务一个独立会话**；当前会话发 `/explore start <目标>` 即绑定为任务会话 | 需要能看到 agent 过程并人在环路；避免程序化开会话与前端跳转的不确定性 |
| D4 | 并发 | 首版 **单 worker 串行**，M3 做并行 | 先证明 目标→意图→执行→写回→再规划 这条链 |
| D5 | 存储 | **插件 storage 服务**（`ctx.storage` / `storageDomain`） | 与 DSH 对齐、持久；语义待 M0 核实，失败回退 SQLite |
| D6 | UI | 任务会话内面板（右侧/内嵌），M2 交付 | 用户选择「带 UI 面板的闭环」为成功标准 |
| D7 | 许可证 | 只借架构，不复制 AGPL 代码 | 避免传染 |
| D8 | 插件名 | `@local/dsh-explore`，中文名「探索引擎」 | 用户确认（暂定） |
| D9 | 预算 | 默认 maxRounds=20 / maxIntents=50 / 墙钟 2h，**token 上限也做成可配**；全部通过插件 Config 与 `/explore start` 参数覆盖 | 用户要求可配置 |
| D10 | 收尾产物 | 双图 + 面板 + `report.md`（profile 提供 `report()` 渲染） | 用户确认 |
| D11 | 多任务 | 一个会话只绑定一个任务；多任务 = 用户开多个会话；**不做跨任务继承** | 用户确认 |

---

## 4. 总体架构

```mermaid
flowchart TB
  subgraph HOST["Host 侧（Node / Cordis 插件）"]
    DRV["Driver：任务状态机 + debounce + 唤醒"]
    STORE["Store：任务/节点/边/实体/活动"]
    TOOLS["Tools：读/写/控 内核工具"]
    CMD["Command：/explore start|stop|status"]
    PROF["Profile：code-audit"]
  end
  subgraph DSH["DSH 运行时"]
    SESS["任务会话（commander）"]
    PLAN["planner 子会话 ×轮"]
    WORK["worker 子会话 ×意图"]
    APPR["审批 / 提问 / ActionCard"]
    PROMPT["systemPrompt / tools.restrict"]
  end
  subgraph WEB["Client 侧（Web 插件）"]
    PANEL["探索面板：状态/意图/覆盖/时间线"]
  end

  CMD --> DRV
  DRV --> STORE
  DRV -->|"激活"| PLAN
  DRV -->|"激活"| WORK
  TOOLS --> STORE
  PLAN --> TOOLS
  WORK --> TOOLS
  SESS --- PANEL
  STORE -->|"投影"| PANEL
  PROF --> PROMPT
```

**依赖方向**：Kernel 不 import Profile；Profile 只声明数据；Driver 只调 Kernel；UI 只读投影。

---

## 5. 数据模型

### 5.1 类型草案

```ts
type NodeKind = 'goal' | 'intent' | 'fact' | 'finding' | 'hint'
type Relation = 'spawns' | 'derived_from' | 'yields' | 'proves'
type TaskState = 'queued' | 'running' | 'paused' | 'done' | 'stopped' | 'failed'
type IntentState = 'queued' | 'running' | 'done' | 'failed' | 'killed'

interface Task {
  id: string
  sessionId: string          // 绑定的任务会话
  profile: string            // 'code-audit'
  target: string             // 目标（代码库审计=目录绝对路径）
  state: TaskState
  budget: { maxRounds: number; maxIntents: number; maxWallclockMs: number }
  rounds: number
  todo: TodoStep[]           // 共享 todolist，跨 planner 轮次常驻
  createdAt: string
}

interface TodoStep {
  id: string
  text: string
  state: 'pending' | 'inProgress' | 'done'    // 只由 planner 与 fact 满足推进
  goalId?: string
}

interface Node {
  id: string
  taskId: string
  kind: NodeKind
  state: 'open' | 'active' | 'done' | 'failed'   // goal: open/proven；intent: queued/...
  payload: Record<string, unknown>               // 各 kind 自有的字段
  ownerIntentId?: string                          // 写入归属：worker=其意图，planner=root
}

interface Edge { id: string; taskId: string; from: string; to: string; relation: Relation }

interface Entity {
  id: string
  taskId: string
  kind: string               // profile 声明，如 file/module/dependency
  key: string                // 已经 profile.normalize
  attrs: Record<string, unknown>
  parentId?: string
}

interface Anchor { nodeId: string; entityId: string }   // 探索节点 ↔ 实体

interface Activity {                                    // 过程库（worker 互查）
  id: string
  taskId: string
  intentId: string
  step: number
  tool: string
  digest: string             // 有界摘要，如命令 + 输出前 N 字节
  sessionRef: { sessionId: string; seq?: number }   // 原始内容回查指针
  createdAt: string
}
```

### 5.2 不变量（Kernel 强制）

1. **写入必须有归属**：`fact/finding` 必须带 `ownerIntentId`；`intent` 由 planner 创建，归属 root/goal。
2. **实体 key 必须规范化**：只经 `profile.entityKinds[kind].normalize(raw, ctx)` 落库；Kernel 不做领域判断。
3. **证据不可空**：`finding` 必须带 `evidence[]`（`path:line` 或命令摘要）；`fact` 允许空证据但会被 UI 标灰。
4. **覆盖定义**：`coverageUnit` 类型的实体 `e` 被覆盖 ⇔ ∃ 完成意图 `i`：`anchor(i,e)`，或 ∃ 锚点 `(n,e)` 且 `n.ownerIntentId` 是完成意图（事实/发现锚点同样计入）。
5. **活动摘要有界**：每步 `digest` ≤ 4 KiB；完整内容靠 `sessionRef` 回查 worker 会话，不重复存。
6. **单任务单锁**：同一 task 的 planner 轮次串行；M3 加意图级领取锁。

---

## 6. 角色与会话映射

| 角色 | DSH 落点 | 上下文（每轮） | 可见工具 |
|---|---|---|---|
| **commander** | 任务会话本体 | 用户对话历史 | 全部 `explore_*` + 内置工具 |
| **planner** | 每轮唤醒的子会话（**新会话**） | overview + todo + 新增 hint/goal/fact 摘要 | 读工具 + `create_intents` / `set_todo` / `prove_goal` |
| **worker** | 每条意图一个子会话（**新会话**） | 意图全文 + 锚定实体 + 该 profile 的 worker 提示 | 读工具 + `record_fact` / `record_finding` / `upsert_entity` / `finish_work` |

与 ARTEX 的对照：

| ARTEX | 本插件 |
|---|---|
| goals agent（拆目标） | commander + `explore_add_goal`（首版由用户目标直接生成 1..N 个 goal） |
| planner（唯一意图生产者） | planner 子会话，每轮全新 |
| worker ×N | worker 子会话，一意图一个 |
| mainagent（人在环聊） | 任务会话本体，用户直接说话 |
| PG 双图 | 插件存储 |
| engine goroutine | Host Driver 服务（timer + 子会话激活） |
| intercept 审批页 | DSH `approval` / `tools/guard` / ActionCard（M3+） |

**实现注意**：DSH 的 agent 是 turn 驱动，没有常驻 loop；planner/worker 的"每轮新会话"需要 `subagents.startActivation`（或 `agentLoop.createAgent`）逐轮创建，具体语义见 §12 待验证项。

---

## 7. 引擎闭环（DSH 适配）

### 7.1 状态机

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> planning: 启动
  planning --> executing: 产出意图
  planning --> done: 全部 goal 已证明
  planning --> converged: 连续 0 意图
  executing --> planning: 写回事件 debounce
  executing --> planning: 预算/轮次到顶
  executing --> failed: worker 连败
  converged --> done
  running --> paused: 用户 /explore pause
  paused --> running: /explore resume
  running --> stopped: /explore stop
  done --> [*]
  stopped --> [*]
  failed --> [*]
```

### 7.2 一次回合的时序

```mermaid
sequenceDiagram
  participant U as 用户/commander
  participant D as Driver
  participant P as planner 子会话
  participant S as Store
  participant W as worker 子会话
  U->>D: /explore start <target>
  D->>S: 建 task + goal(root)
  D->>P: 激活（overview + todo）
  P->>S: create_intents × N（带实体锚点）
  P-->>D: 本轮结束
  D->>W: 激活（取一条 queued intent）
  W->>S: upsert_entity / record_fact / record_finding
  W->>S: finish_work
  W-->>D: 结束
  S-->>D: 变更（debounce 300–800ms）
  D->>P: 再激活（新会话）
  Note over D,P: 无新方向 → converged；prove_goal 全绿 → done
```

### 7.3 触发与兜底

| 触发 | 行为 |
|---|---|
| `start` | 建任务，进入 planning |
| 写回（fact/finding/entity/hint） | 标记 dirty，debounce 后决定是否唤醒 planner |
| `add_hint` / `add_goal` | 立即唤醒，并在 planner 上下文里点名"人新增了…" |
| `steer_work` | 直接向运行中 worker 的会话注入消息（不杀） |
| 预算/轮次 | 达到 `maxRounds` / `maxIntents` / 墙钟 → 收敛并在面板显示原因 |
| 连续 N 轮 0 意图 | 判定收敛（N 默认 2），落 `converged` |
| worker 连续失败 | 该意图 `failed`，planner 可见；连败达阈值 → 任务 `failed` |

### 7.4 并发（M3）

- 意图领取：`UPDATE ... WHERE state='queued' ORDER BY id LIMIT 1` 原子领取；存储层不支持则进程内互斥。
- N 个 worker 槽位由 `Config.workers`（默认 1）。
- 写回无冲突（append-only 节点），但覆盖统计需要事务。

---

## 8. 工具面（Kernel，域中立）

设计原则：bounded outputs、结果自带 id 与摘要、详细内容用 `explore_get_node` 二次取。

### 8.1 读（三端可见，按角色裁剪）

| 工具 | 参数 | 返回 |
|---|---|---|
| `explore_overview` | — | 任务状态、goal 进度、意图计数、预算消耗、最近变更 |
| `explore_list_intents` | `state?`, `offset`, `limit` | 意图 + lineage（parents/yields）+ 锚定实体 |
| `explore_get_node` | `id` | 单节点全文（截断标注） |
| `explore_list_entities` | `kind?`, `prefix?`, `offset`, `limit` | 实体树/列表 |
| `explore_coverage` | `detail?` | 覆盖单位计数 + 未覆盖清单（分页） |
| `explore_search_traces` | `query`, `intentId?` | 其他意图的 activity 命中（带 sessionRef） |

### 8.2 写（按角色）

| 工具 | 角色 | 语义 |
|---|---|---|
| `explore_add_goal` | commander | 追加目标 |
| `explore_add_hint` | commander | 策略提示 |
| `explore_create_intents` | planner | 批量创建意图（摘要 + 实体 + parents + 理由） |
| `explore_set_todo` | planner | 更新共享 todolist |
| `explore_prove_goal` | planner | 证明目标（带证据节点 id） |
| `explore_claim_intent` | worker | 领取下一条意图（或指定 id） |
| `explore_upsert_entity` | worker | 新建/合并实体（kernel 调 profile.normalize） |
| `explore_record_fact` | worker | 事实 + 证据 + 锚点 + derived_from |
| `explore_record_finding` | worker | 发现（severity 由 profile 声明）+ 证据 |
| `explore_finish_work` | worker | 结束本意图（outcome: done/failed + 说明） |

### 8.3 控

| 工具 | 角色 | 语义 |
|---|---|---|
| `explore_steer_work` | commander | 向运行中 worker 注话，不杀 |
| `explore_kill_work` | commander | 终止某意图 |
| `explore_pause` / `explore_resume` | commander | 暂停/恢复引擎 |
| `explore_stop` | commander | 结束任务（保留产物） |

### 8.4 命令

- `/explore start <target> [--profile code-audit] [--workers 1]`
- `/explore status` / `pause` / `resume` / `stop`
- 同一会话已有任务时拒绝重复 start（提示先 stop）。

---

## 9. Profile 接口

```ts
export interface EntityKindSpec {
  label: string
  /** 把模型给的原始 key 收敛成稳定标识；Kernel 只调它 */
  normalize(raw: string, ctx: { target: string }): string
  /** 父实体解析；null = 根 */
  parent?(key: string): { kind: string; key: string } | null
}

export interface Profile {
  id: string
  title: string
  entityKinds: Record<string, EntityKindSpec>
  coverageUnit: string                    // 覆盖统计用哪种实体，如 'file'
  findingSeverity: readonly string[]      // 如 ['high','medium','low','info']
  prompts: {
    planner: string                       // 追加给 planner 子会话
    worker: string                        // 追加给 worker 子会话
  }
  /** 任务收尾报告；接收任务快照并返回 markdown */
  report?(task: object, snapshot: object): string
}
```

**Profile 不注册工具、不碰存储、不决定闭环**；它只有数据与两个提示词片段。

---

## 10. 代码库审计 profile（首个验证域）

| 项 | 取值 |
|---|---|
| 目标 | 一个目录（绝对路径） |
| 实体 kind | `repo` / `dir` / `file` / `module` / `symbol` / `dependency` / `config` |
| key 规范化 | repo 相对路径 + POSIX 分隔符；`.\src\a.ts`、`src/a.ts`、`src//a.ts` 合并为 `src/a.ts`；依赖用 `name@version` |
| 父子 | `dir/file` 按路径段自动补；`symbol/dependency` 挂在最近文件/模块上（模型可覆盖） |
| 覆盖单位 | `file`（被已完成的意图锚定即视为已审） |
| finding 语义 | 缺陷 / 风险 / 可疑配置；证据格式 `path:line` 或命令摘要 |
| 执行面 | DSH 内置 `read` / `grep` / `glob` / `bash`，**不引入新工具** |
| worker 提示 | "只审你领到意图锚定的文件；发现即写回；没发现也要写 fact 说明查过什么" |
| planner 提示 | "读 overview 与 todo；只派有未覆盖实体的方向；0 个方向是合法输出" |

示例闭环：目标 `E:\some-repo` → planner 派 3 条意图（配置文件审计 / 入口校验 / 依赖风险）→ worker 逐条执行 → 产出 fact + finding → 覆盖 12/40 文件 → planner 再派剩余方向 → 预算到顶收敛 → 面板可见链路与 2 个 finding。

---

## 11. UI

### 11.1 面（已落地）

**主入口**：`conversation.view` 槽（与「对话 / 轨迹 / GIT / 统计」并列的顶部 tab），id `dsh-explore`，label「探索」。
**次入口**：右栏 tab（`ctx.sidebarRightTabs.register` + `sidebar.right.pane.tab`），引导页胶囊「探索引擎」。
数据：Host 只读路由 `GET /dsh-explore/api/snapshot?sessionId=…`，两个面各自每 2s 轮询。
**不**替换 app root、不 append 到 `document.body`、不 require Harness 的 Client 原语包。

### 11.2 内容

| 面 | 内容 |
|---|---|
| 主区关系图 | ARTEX 风格卡片式**从左到右**分层 DAG：层号由**实际边的最长路径**决定（不是按节点类型），环用 DFS 断边，同列按父节点重心排序；卡片含类型色标、摘要（2 行截断）、状态/严重度与 id；边 spawns/derived_from/yields/proves/anchors 着色、水平贝塞尔曲线、**带关系备注（可开关）**；**冷节点折叠成 digest 卡片**（成员隐藏、边重接，点击可看成员）；**拖动空白平移、滚轮以光标为中心缩放、拖动卡片移动**；右上缩放/适应、右下迷你地图、点阵背景；点击卡片看详情 |
| 主区头部 | 状态、profile、目标目录、轮次/预算、意图配额、事实/发现/实体计数、覆盖、结束原因；暂停/继续/停止 |
| 右栏面板 | 同一快照的紧凑列表：计数、覆盖条、报告路径、目标、发现、最近事实 |

### 11.3 约束

- 纯 `React.createElement`，不引外部库，不引 JSX 编译链。
- 只用 `--dsw-alias-*` 主题 token；暗/亮自动适配。
- 文案为界面内联中文；Host 侧 `locale/en.json`、`locale/zh.json` 供插件管理元数据。
- 「点击意图跳转 worker 会话」未实现，留待后续（需要 client 侧会话导航）。

---

## 12. 风险与待验证接口

| # | 待验证 | 影响 | 验证方式 / 回退 |
|---|---|---|---|
| V1 | `subagents.startActivation` 语义：是否新建 child session、如何观察一次激活结束 | 决定"每轮新会话"能否成立 | M0 读 owning package README/source + 最小实验；回退：复用 child + 只注入 overview |
| V2 | `agentLoop.createAgent` 能否建顶层任务会话（cwd/preset/工具范围） | D3 的备选路径 | M0 同 V1 |
| V3 | `storageDomain.open(spec)` 是否持久、可查询、事务 | 双图落点 | M0 读契约；回退 `node:sqlite` 落 `<workspace>/.explore/graph.db` |
| V4 | 右栏面板 slot 的注册契约与作用域 | UI 面 | ✅ 已验证：`sidebarRightTabs.register` + `sidebar.right.pane.tab` + guide 入口；数据走 webserver 只读路由 |
| V5 | 插件安装：本会话审批被禁用，`plugin_manager install_bundle` 可能被拒 | 交付路径 | 若被拒，由用户在 Plugins 里本地目录安装；文档给出步骤 |
| V6 | 子会话的工具可见性裁剪（`ctx.tools.restrict` on agent ctx） | 角色隔离 | M0 实验；回退：仅靠提示词 + 工具内校验角色 |

其他风险：

- **成本**：每轮 planner/worker 都是完整 LLM 会话；默认 `maxRounds=20`，面板显式展示消耗。
- **模型漂移**：意图重复 → `create_intents` 对同 (goal, 锚点集合, 摘要指纹) 去重。
- **DSH 生命周期**：插件卸载/会话归档时任务必须停止；Driver 在 `ctx.effect` 里兜底清理。
- **合规**：内核不含任何攻击工具；未来做网络类 profile 时，必须单独设计授权范围与审批门。

---

## 13. 目录与包结构（实际）

```
DSH-ARTEX/
├─ package.json            # @local/dsh-explore，dsh.bundle.patch + dsh.client
├─ cordis.patch.yml        # insert: dsh-explore
├─ index.js                # Host 入口：re-export src/plugin.js
├─ client.js               # __ModuleLoader__ 工厂：右栏 tab 类型 + 面板
├─ locale/en.json · locale/zh.json
├─ icon.svg
├─ docs/
│  ├─ DESIGN.md            # 本文
│  └─ DETAIL.md            # 插件详情页文档
└─ src/
   ├─ plugin.js            # apply：存储、引擎、工具、命令、snapshot 路由
   ├─ store.js             # domain KV 适配（tasks/nodes/entities/edges/activities/meta）
   ├─ model.js             # 记录构造、id、时间
   ├─ taskops.js           # 任务创建（命令与 explore_start 共用）
   ├─ engine.js            # 轮次闭环、并发、收敛、报告
   ├─ prompts.js           # planner / worker 提示词
   ├─ tools.js             # 15 个内核工具
   ├─ commands.js          # /explore 命令与注入
   ├─ snapshot.js          # 面板与报告共用的快照投影
   └─ profiles/
      ├─ code-audit.js
      └─ doc-research.js
```

---

## 14. 里程碑与验收

| 阶段 | 内容 | 验收标准 | 状态 |
|---|---|---|---|
| **M0** 骨架 | bundle 安装；`/explore start` 建任务；store 读写；工具出现在会话 | 重启后任务与图仍在；`explore_overview` 可调 | ✅ 已验收（落盘、工具、命令） |
| **M1** 闭环 | planner/worker 激活 + 收敛 + prove/覆盖 | ≥1 goal、≥2 意图、≥1 fact、覆盖 >0，预算收敛 | ✅ 子代理实跑：`goals_proven`，27 fact / 12 finding |
| **M2** UI | 会话内面板 + 交互 | 面板可见、可暂停/停止 | ✅ 面板/控件已交付；浏览器视觉验收待人工刷新；「点开意图看 worker 会话」未实现，移入后续 |
| **M3** 并行 | 意图锁 + N worker + 成本上限 | 无重复领取、无写丢失 | ✅ 2 worker 并发实跑；claim 锁与 `maxDepth` 已接入 |
| **M4** 固化 | profile 接口 + 第二个 profile + 文档 | 新 profile 只写一个模块即可跑通 | ✅ `doc-research` 实跑通过；report.md 与文档已补齐 |

---

## 15. 附录：ARTEX ↔ 本插件对照

| ARTEX | 本插件 | 说明 |
|---|---|---|
| asset graph（domain/ip/endpoint） | entity graph（profile 声明） | 通用化 |
| exploration graph（goal/intent/fact/finding/hint） | 同名同义 | 直接沿用 |
| `exploration_anchors` | `Anchor` | 相同 |
| planner todolist | `task.todo` | 相同 |
| worker trace 互查 | `activity` + `search_traces` | 用 sessionRef 回查原文 |
| MITM 流量 | 不做 | 未来按 profile 插件化 |
| 审批拦截页 | DSH approval + ActionCard | M3+ |
| 覆盖图 | 面板 SVG | 简化布局 |
| 一键更新/守护进程 | 不适用 | DSH 托管 |

---

## 16. 已决问题（第二轮）

| # | 问题 | 结论 |
|---|---|---|
| 1 | 插件名 | `@local/dsh-explore` /「探索引擎」（暂定） |
| 2 | 预算 | 默认 20 轮 / 50 意图 / 2h / token 不限；**全部可配置**（Config + `/explore start` 参数） |
| 3 | 收尾产物 | 图 + 面板 + `report.md`（由 profile 的 `report()` 生成） |
| 4 | 多任务 | 一个会话只绑定一个任务；多任务 = 用户开多个会话 |
| 5 | 跨任务继承 | 不做 |

---

## 17. 实现进展（M0–M4）

> 说明：17.1–17.11 是历史设计记录；当前拓扑与工具面以 17.13/17.14 为准。`steer_work`、`kill_work`、`search_traces` 仍是规划项（未实现）；`activities` 已写入（每轮 planner/worker 开始与结束），但没有 trace 检索工具。token 预算已从配置面移除（宿主暂无 usage 计量）。

### 17.1 已完成

| 项 | 状态 | 位置 |
|---|---|---|
| bundle 清单 + patch | 已安装，插件 `fiberPhase: active` | `package.json`、`cordis.patch.yml` |
| 零依赖 Host 插件 | 已激活 | `index.js`、`src/plugin.js` |
| 领域存储（meta/tasks/nodes/entities/edges/activities） | 已实现，落盘待重启验证 | `src/store.js` |
| 内核工具 ×10 | 已注册并经子代理实测 7/7 通过 | `src/tools.js` |
| 写工具（create_intents / claim / fact / finding / entity / finish / prove） | 已实现（M1） | `src/tools.js` |
| 引擎闭环（planner/worker 子会话 + 轮次 + 预算收敛） | 已实现并热加载生效（M1） | `src/engine.js` |
| `/explore` 命令 | 已注册 | `src/commands.js` |
| code-audit profile | 已实现 | `src/profiles/code-audit.js` |
| locale / icon / 详情页 | 已就绪 | `locale/`、`icon.svg`、`docs/DETAIL.md` |

### 17.2 实现期发现（已写入约束）

1. **链接式安装的插件不能 `import '@deepseek-ai/*'`。**
   实测 `install_bundle` 以 `link:` 方式接入，模块从工作区真实路径解析，找不到安装包内部依赖（`@deepseek-ai/schemastery` 首次激活即失败）。
   **约束**：Host 插件零安装包依赖——工具定义手写 JSON Schema，domain spec 手写 `{ name, version, tables: { t: { valueSchema } } }`，不导出 schemastery `Config`（`apply(ctx, config)` 自行合并默认值）。
2. **domain 记录 schema 实际只调用 `parse`/`safeParse`。**
   `open()` 用 `valueSchema.parse(record)` 校验加载，写路径不再校验；因此用宽松 schema 对象即可，无需 zod。
3. **Host 代码改动需要 DSH 重启。**
   Plugin Manager 对链接包返回 `application: restart-required`（`restartReason: unmanaged-plugin`）；已加载的模块不会热替换。开发循环 = 改代码 → 重启 DSH。若后续要热更，可在 profile 里给 `hmr` 行加 `root: ["<工作区>/DSH-ARTEX"]` 再做实验。
4. **`/explore` 与 `explore_*` 只对新会话可见。** 工具 schema 在会话开始时组装，已开的会话不会出现新工具。
5. **domain 名 / 表名必须匹配 `/^[a-z][a-z0-9_]*$/`（不允许连字符）。** 初版用了 `dsh-explore` 作为 domain 名，`storage-json` 在 `kv.open` 处以 `malformed-medium` 拒绝，导致存储域打不开；已改为 `dsh_explore`。

### 17.3 重启后的验收清单

1. `Get-Content C:\Users\UserX\.dsh\storages\dsh-explore.json` 出现 meta 记录（证明 domain 落盘）；
2. 新开会话，输入 `/explore start E:\ARTEX`，应返回任务 id 与预算；
3. 调 `explore_overview`，应看到 goal 与 counts；
4. 再跑 `/explore status`，状态一致；
5. 重启 DSH 后重复第 3 步，任务仍在（持久化）。

### 17.4 M1 首次实跑

引擎已接入后，`/explore start` 会：

1. 建任务 + 根目标；
2. 激活 `planner` 子会话（delivery=caller），它调用 `explore_create_intents` 派意图；
3. worker 是 planner 的子代理：planner 用 `explore_run_worker` 拉起 worker 并**在同一轮拿回报告**；
4. 每轮结束按 facts/findings/entities 增量判断进展；连续 2 轮无进展或预算到顶则落 `done` + `stoppedReason`。

首次启动还会 `agent.followup` 唤醒任务会话自己的第一轮（命令面本身不产生模型回合），并通过 `agent.inject` 注入任务上下文。

### 17.5 M2 面板（已交付）

- 右侧栏新增 tab 类型 `explore`（id `@local/dsh-explore/tab`），引导页入口「探索引擎」；
- 面板数据走 Host 只读路由 `GET /dsh-explore/api/snapshot?sessionId=…`（linked 插件无法声明 typert Remote，故用 webServer 路由），客户端每 2s 轮询；
- 面板展示：状态/目标目录、轮次与预算、计数、覆盖条、报告路径、目标、意图、发现、最近事实；
- 控件：暂停 / 继续 / 停止（通过 `ctx.remote.commands.execute` 调用 `/explore`）。

### 17.6 M3 并发（已交付）

- `explore_run_worker` 标记 `isConcurrencySafe`，planner 可在同一批工具调用里并行拉起多个 worker；
- 进程内 claim 锁 `taskId:intentId`，重复领取返回结构化拒绝；
- 引擎与 worker 激活显式传 `maxDepth: 4`，使被委托会话里启动的任务也能展开 planner→worker 两级子代理；
- 实体 upsert 按 task 串行（`withEntityLock`），并发 worker 不会为同一 key 建出重复实体；
- 锚点写入去重（同 from/to/relation 不重复落边）；
- 写工具加状态守卫（fact/finding 必须挂在 running 意图上，finish_work 幂等且拒绝已结算意图）。

### 17.7 M4 收尾（已交付）

- 任务结束按 profile 生成 `report.md`，路径 `<cwd>/.dsh-explore/<taskId>.md`（Config `reportDir` 可覆盖），写入任务记录并注入会话；
- 新增第二个 profile `doc-research`（文档调研），验证内核与领域解耦；worker 提示词按 profile 的 `coverageUnit` 登记实体（code-audit=file，doc-research=doc）；
- 新增模型工具 `explore_start`，可在会话内直接起任务（命令之外的第二入口）；
- 并发 2 worker 实跑验证：`goals_proven`，27 fact / 15 finding，覆盖 19/20（ratio 0.95）。

### 17.9 探索链路的串联（对齐 ARTEX）

- `create_intents`：`parents` 是上游事实/发现/意图，写 `parent --derived_from--> intent`；未给 parents 时，若意图锚定了已登记实体，自动取最多 3 个触及这些实体的事实/发现作为 parents；再退化为 `goal --spawns--> intent`。
- `explore_prove_goal`：新增可选 `evidenceId`，写 `evidence --proves--> goal`，图谱因此从事实连到目标。
- 布局：`computeLayout` 按 ARTEX 的算法移植——DFS 断环、最长路径分层、4 轮 Barycenter 排序、从左到右排列（`COL_W=320`、`ROW_H=120`）。
- 效果：新意图建立在上游事实之上时，图随探索深化向右延伸成链，而不是所有节点围着起点呈星形。

### 17.10 为什么 ARTEX 的图不会"又窄又高"（源码结论）

- ARTEX 的布局同样是"按边最长路径分层 + Barycenter"（`web/src/components/exploration-graph.tsx` 的 `computeLayout`，`COL_W=360/ROW_H=140`），**没有**任何宽高比/列数强制；单列节点多时它也会很高。
- 视觉上不发散的原因是**冷节点压缩**：`agent/compaction.go` 在未压缩冷节点 ≥20（minor）或活跃 digest ≥8（major）时，把多组冷意图/事实压成 `digest` 节点（`db/constants.go` 的 `KindDigest` + `RelCovers`），`collapseDigestGraph`（同文件 141-178 行）在渲染时**隐藏成员、把边重连到 digest**，所以可见节点数被大幅压缩，层数变多、单列变短。
- 我们的图没有压缩，且一次快照会渲染最多 40 条事实 + 40 条发现 + 40 个实体；当同一层有 30-50 个节点时必然出现图一那种超长列。这是**图本身的形状**，不是布局缺陷。
- 结论与选项：A) 按 ARTEX 做 digest 压缩（忠实、工作量大）；B) 列内换行/分栏（快速改善比例，不减少节点）；C) 限制展示节点 + 加载更多（最简单但隐藏数据）。待选定后实施。

### 17.14 批三：产物与界面（已实现）

- 报告改为"投影能力"：新增只读 `GET /dsh-explore/api/report?sessionId=&format=md|csv|json`，任意状态现渲染；落盘报告同步增强（生成时间、覆盖行、severity 排序、证据代码块、事实摘要）。
- findings 导出：`format=csv`（id/severity/title/summary/evidence/createdAt）与 `format=json`（任务摘要 + findings）。
- 任务列表：`GET /dsh-explore/api/tasks?limit=` 返回摘要；主区「探索」视图新增「历史」按钮与列表浮层。
- 图补强：边箭头（按关系着色）、running 意图脉冲点、截断提示、实体按 `updatedAt` 倒序取最新。
- 待办与活动：新增 `explore_set_todo`（planner-only，写入 `task.todo` 并在 overview 回显）；引擎在 planner/worker 开始与结束时写 `activities`（上限 400 条），`/explore status` 显示最近 5 条与待办。
- 版本：0.6.0。

### 17.13 批二：引擎调度与预算（已实现）

- 拓扑改为"引擎调度"：planner 只创建意图并结束回合；引擎按 `workers` 并发派发 worker（直接挂在任务会话下），worker 全部结算后再唤醒 planner。
- 意图领取：派发时写 `state=running` + `claimedBy/heartbeatAt`；worker 未调用 `finish_work` 就结束会被标 `failed`；重启对账把 `running` 退回 `queued`。
- 事件/心跳：worker 完成通过 Promise 唤醒循环；30s 心跳用于重新检查任务状态与墙钟。
- 墙钟：`maxWallclockMs` 真正生效，超时以 `wallclock` 收敛并出报告。
- 收敛口径：`no_progress` 比较"事实/发现/实体/已证明目标/覆盖/digest"综合签名，连续 `noProgressRounds`（默认 3）轮无变化才收敛。
- digest 进模型上下文：overview 的 `recentFacts/recentFindings` 排除被 active digest 覆盖的成员，并列出 `digests` 摘要；`explore_list_nodes` 默认折叠成员；新增 `explore_expand_digest`。
- `explore_run_worker` 改为废弃占位（返回"worker 由引擎调度"）。

### 17.12 批一：稳健性与证据（已实现）

- 重启对账：插件 apply 时扫描任务，`running` 意图退回 `queued`，`running` 任务标记 `interrupted`（`/explore resume` 续跑）。
- 收尾覆盖 `done` / `stopped` / `failed`：`finish()` 统一结算残留 `running` 意图并生成报告；`/explore stop` 会 abort 并落报告。
- 暂停即时：`engine.pause` abort 当前 activation，并把在跑意图退回 `queued`；恢复后继续。
- 证据化：`prove_goal` 必须给 `evidenceId`；拿不出证据时用 `asserted=true` 记为“未证实”，不计入完成。
- 角色门：`create_intents` / `prove_goal` 拒绝 commander；`record_fact` / `record_finding` / `upsert_entity` / `finish_work` 拒绝 commander。
- 报告默认目录移出工作区：`~/.dsh/storages/dsh_explore_reports`。
- 删除 `/dsh-explore/api/debug` 与 `/client-log` 诊断路由及客户端探针；profile 提示词改用真实工具名。

### 17.11 digest 压缩（已实现，选项 A）

- 新增 `src/digest.js`：每轮 planner 结束后、以及任务收尾时，对"已结束意图 + 其后的事实/发现"做折叠；未压缩结论 ≥ `digestThreshold`（默认 10）才触发，保留最新 6 条为热节点，每轮最多压 4 组。
- digest 节点：`kind='digest'`、`payload.summary`、`memberIds`、`counts`；`digest --covers--> member` 为结构边。
- `snapshot.buildGraph` 在服务端折叠：成员从可见节点移除、边重接到 digest、`covers` 不渲染、`derived_from` 与反向 `yields` 去重；digest 卡片展示摘要与成员数，详情列出成员。
- 配置：`digest`（默认 true）、`digestThreshold`（默认 10）；`DETAIL.md` 配置表已同步。
- 前端新增「压缩」类型卡片（青色）与图例；主区头部显示压缩数。

### 17.8 验收证据（v0.4.0）

| 项 | 证据 |
|---|---|
| code-audit 闭环 | `task_61ee7f76`：goals_proven，27 fact / 15 finding / 20 entity，覆盖 19/20 = 0.95 |
| doc-research 闭环 | `task_16f01a8c`：goals_proven，unit=doc，total=2 / covered=2 = 1.0，实体 key 为相对路径且无重复 |
| 并发 | 同一轮两个 intent 同时 running，claim 锁无重复；workers=2 |
| 报告 | 4 份 `report.md` 落盘；头部状态为 `done`，标题按 profile 生成为「代码库审计报告 / 文档调研报告」 |
| 面板数据面 | `GET /dsh-explore/api/snapshot` 返回 200 与真实任务 JSON；客户端 tab 需刷新页面加载 |
| 插件版本 | `@local/dsh-explore@0.4.0`，`include:dsh-explore` 已挂载 |

---

---

### 17.15 v0.6.0 保真交付（10 tab）

- **数据层**：任务派生状态、目标/约束/scope、origin 根节点、intent 8 态 + CAS、finding 双层（节点 + 9 业务态）、独立复测（5 态 + verdict）、审批记录（决策 4 态 + 执行 6 态）。
- **会话**：main/planner/worker/verifier/system 台账；sessionQuery 真实 transcript；steer/kill；意图 pause/resume/cancel(soft/hard)/rerun。
- **产物**：scope 口径覆盖与覆盖图、播报节点分页、findings-only 报告、md-single/md-zip/csv/json 导出。
- **UI**：full-bleed 三行头、状态徽标、10 个二级 tab、表格/Sheet/分页/相对时间；默认会话 tab。
- **测试**：`npm test` 241 例；`client.js` 以 `node --check` + headless 渲染自查。
- **保留差异**：流量证据、任务继承、6 类渗透资产、LLM 故障转移链、principal 鉴权未实现；写路由为 JSON/Origin 跨站缓解。
