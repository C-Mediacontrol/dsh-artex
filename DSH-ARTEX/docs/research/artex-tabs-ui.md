# ARTEX 任务详情页 9 个 Tab 的 UI 结构与交互分析

> 分析对象：`E:\ARTEX\web\src\app\(main)\function\tasks\detail\_tabs\` 下 9 个 tab（**排除** `graph-tab.tsx` 探索链路，以及它使用的 `exploration-graph.tsx`）。
> 分析方式：**纯静态代码阅读**，未运行前端，未修改任何 ARTEX 文件。
> 证据约定：路径相对 `E:\ARTEX\web\src\`；行号为当前工作副本实际行号；`page.tsx` 指 `app/(main)/function/tasks/detail/page.tsx`。
> 唯一写入文件：本文件。

---

## 0. 外层容器：tab 栏与公共外壳

### 0.1 十个 tab 与本次范围

`page.tsx:53-64` 定义 10 个 tab，其中「探索链路」本次排除，余下 9 个即本报告对象。

| 顺序 | value | 中文标签 | 组件 | 文件行数 |
|---|---|---|---|---|
| 1 | `sessions` | 会话 | `SessionsTab` | 2205 |
| 2 | `overview` | 总览 | `OverviewTab` | 1322 |
| 3 | `graph` | 探索链路（**排除**） | `GraphTab` | 55 |
| 4 | `broadcast` | 播报板 | `BroadcastTab` | 734 |
| 5 | `findings` | 发现 | `FindingsTab` | 223 |
| 6 | `retests` | 复测 | `RetestsTab` | 168 |
| 7 | `assets` | 测试资产 | `AssetsTab` | 707 |
| 8 | `coverage` | 资产覆盖图 | `CoverageGraphTab` | 721 |
| 9 | `intercept` | 拦截审批 | `InterceptTab`（薄壳） | 7 |
| 10 | `report` | 报告 | `ReportTab` | 90 |

默认选中 `sessions`（`page.tsx:212`），各 tab 一律 `className="mt-0"`，内容区 `p-4 lg:p-6`（`page.tsx:419-450`）。

### 0.2 sticky 头部（所有 tab 共享）

结构（`page.tsx:353-416`）：

```
<header class="sticky top-0 z-10 bg-background/95 border-b px-4 py-2.5 backdrop-blur lg:px-6">
├─ 行1：SidebarTrigger · 返回图标按钮 · 任务名(h1 text-sm truncate)
│        · 任务 id（<code>，sm 起显示）· 竖直分隔线(sm 起)
│        · TaskLLMControl（Popover 触发器）· StatusBadge · 归档按钮 · 暂停/恢复按钮
├─ 行2：<p class="truncate text-xs text-muted-foreground"> {task.goal}
└─ 行3：可横向滚动的 TabsList（no-scrollbar overflow-x-auto，min-w-max）
         └─ 每个 TabsTrigger = 中文标签 [+ 拦截审批的琥珀色待办角标]
```

| 元素 | 文案/行为 | 证据 |
|---|---|---|
| 标题 | 任务名，空则退化为 `description` | `page.tsx:361-363` |
| 任务 id | `<code>` 等宽小字 | `page.tsx:364-366` |
| LLM 链触发器 | 显示当前配置名（`hidden lg:inline`），后备数量 `+N`（`xl` 起） | `page.tsx:150-163` |
| 状态徽标 | 终态用 `domain="task"`，否则 `domain="engine"`（`dot`） | `page.tsx:369` |
| 归档 | 不允许时包 Tooltip 说明原因 | `page.tsx:370-394` |
| 暂停/恢复 | 终态变「已完成/已结束」且禁用 | `page.tsx:326-338, 395-398` |
| 待审批角标 | 琥珀 `bg-amber-500` 圆点数字，`>99` 显示 `99+`，每 5s 轮询 | `page.tsx:407-411, 224-241` |

### 0.3 三种基线交互模式（后面各 tab 反复出现）

| 模式 | 说明 | 典型证据 |
|---|---|---|
| 轮询刷新 | 无"刷新"按钮，`setInterval` 拉取；失败静默保旧值 | findings 3s（`findings-tab.tsx:162`）、overview 3s（`overview-tab.tsx:403-408`）、retests 3s（`retests-tab.tsx:56`）、intercept 5s（`approval-records.tsx:718`）、sessions 2s/5s/10s（`sessions-tab.tsx:797, 820, 839`）、broadcast 8s（`broadcast-tab.tsx:38`）、assets 10s（`assets-tab.tsx:418`） |
| SSE 直播 | 仅会话 tab：任务级单流 + `since=snapshot_cursor` + 按 `session_key` 分发 | `sessions-tab.tsx:878-1048` |
| 手动刷新 | 覆盖图（图标按钮）、拦截审批（「刷新」按钮） | `coverage-graph-tab.tsx:659-661`、`approval-records.tsx:787-790` |

### 0.4 tab 内对 `@/components/*` 的依赖

| tab | 复用的组件 |
|---|---|
| sessions | `transcript.tsx`、`approval-records.tsx`（内联审批卡）、`approval-execution-focus.tsx`、`side-question-workspace.tsx`、`todo-popover.tsx`、`mention-textarea.tsx` |
| overview | `status-badge.tsx`、`ui/{card,input,native-select,progress,switch,button}` |
| broadcast | `status-badge.tsx`、`lib/status.ts`（toneClasses/toneDot）、`lib/task-assets.ts` |
| findings | `status-badge.tsx`、`lib/sort-preference.ts`、`lib/status.ts` |
| retests | `finding-retest-panel.tsx`、`finding-retest-dialog.tsx`、`status-badge.tsx`、`ui/empty` |
| assets | `asset-dsl-search.tsx`、`scope-text-editor.tsx`、`ui/{sheet,table,tabs,alert-dialog,tooltip}` |
| coverage | `@antv/g6`（动态 import）、`ui/{sheet,scroll-area,badge}` |
| intercept | `approval-records.tsx` 全量 |
| report | `markdown.tsx`（react-markdown + remark-gfm） |

---

## 1. 状态色板与 StatusBadge 域（横切）

### 1.1 共享实现

- `StatusBadge`：`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium whitespace-nowrap`，`dot` 时前缀 `size-1.5 rounded-full` 圆点（`components/status-badge.tsx:23-34`）。
- 颜色表 `toneClasses` 共 8 个 tone；**`rose` 是唯一的实心高强调**（`bg-rose-600 text-white`），专供「严重」（`lib/status.ts:12-13`）。
- 未知 key 回退 `{ label: key, tone: "neutral" }`（`lib/status.ts:126-128`），所以后端新增枚举会直接显示英文原值。

### 1.2 本组 9 个 tab 实际用到的 domain

| domain | key → 中文标签（tone） | 出口 |
|---|---|---|
| `task` | created 已创建(slate) / queued 排队中(amber) / running 运行中(blue) / paused 已暂停(amber) / done 已完成(green) / failed 失败(red) / timeout 已超时(amber) | 页头 `page.tsx:369` |
| `engine` | exploring 探索中(blue) / paused 已暂停(amber) / stalled 停滞(red) / idle 空闲(neutral) | 页头 `page.tsx:369`；总览心跳 `overview-tab.tsx:904-909` |
| `goal` | open 进行中(blue) / met 已达成(green) / abandoned 已放弃(slate) | 总览目标行 `overview-tab.tsx:541`；播报 `broadcast-tab.tsx:188` |
| `intent` | open 待领(slate) / running 执行中(blue) / paused 已暂停(amber) / done 已完成(green) / **blocked 执行出错(red)** / **exhausted 预算耗尽(violet)** / stopped 已停止(slate) / deleted 已删除(slate) | 总览 `overview-tab.tsx:951, 1020`；播报 `broadcast-tab.tsx:189` |
| `severity` | critical **严重(rose 实心)** / high 高危(red) / medium 中危(amber) / low 低危(slate) | findings `findings-tab.tsx:64`；retests `retests-tab.tsx:103`；overview `overview-tab.tsx:994` |
| `finding` | pending 待处理(amber) / in_progress 处理中(blue) / confirmed 已确认(red) / resolved 已处理(green) / fixed 已修复(green) / false_positive 误报(slate) / ignored 忽略(neutral) / duplicate 重复(neutral) / risk_accepted 风险接受(violet) | findings `findings-tab.tsx:95,108`；retests `retests-tab.tsx:104` |

**矫正一个常见误解**：`lib/status.ts` 里**没有** `approval` 和 `asset` 域（只有 intent/task/severity/finding/engine/goal/audit/node/delivery，`lib/status.ts:112-124`）。

- 审批状态标签是 `approval-records.tsx:102-109` 里**同名的局部组件**（`pending 待审批 / allowed 已允许 / denied 已拒绝 / timeout 已超时`，用 `Badge` variant 表达颜色），与共享 `StatusBadge` 是两套实现，仅名字撞车。
- 资产没有状态徽标：覆盖度用纯文本 `已测试 / 未测试 / 范围外（连接节点）`（`coverage-graph-tab.tsx:350-360`），资产表用「来源」`Badge variant="outline"`（`assets-tab.tsx:134-155`）。
- `audit`、`node`、`delivery` 三个域在本组 9 个 tab 中**完全未使用**。

### 1.3 tab 私有的状态映射（不进共享表）

| 位置 | 映射 | 证据 |
|---|---|---|
| 播报板 fact/hint/digest | fact: origin 起点(slate)/confirmed 已确认(green)/dismissed 已否定(slate)；finding: confirmed 已确认(red)/dismissed 已排除(slate)；hint: active 待采纳(violet)/consumed 已采纳(slate)；digest: active 生效中(green)/superseded 已替代(slate) | `broadcast-tab.tsx:108-126` |
| 播报板类型 | 起点/根任务/目标/意图/事实/漏洞/提示/压缩（各自 icon + dot + chip 配色） | `broadcast-tab.tsx:44-93` |
| 复测结论 | reproduced 仍可复现 / fixed 已修复 / inconclusive 无法确认；过程态 pending 等待启动 / running 复测中 / completed 已完成 / failed 复测失败 / stopped 已停止 | `finding-retest-panel.tsx:21-28` |
| 会话状态图标 | running 转圈蓝 / paused 琥珀暂停 / pending 灰时钟 / done 绿勾圈 / stopped 琥珀斜杠 / blocked 红叉 / exhausted 紫 ZapOff / deleted 灰斜杠 | `sessions-tab.tsx:168-187` |
| 审批执行结果 | 尚未执行 / 未执行 / 已允许，等待执行结果 / 执行成功 / 执行失败 / 执行结果未知 / 未记录 | `approval-records.tsx:168-175, 332-334` |

---

## 2. 逐 Tab 分析

### 2.1 会话 `sessions-tab.tsx`（2205 行）

**定位**：任务的主交互面板。左侧会话列表（主 Agent / Planner / 系统审计 / Workers），右侧 transcript + 输入框；同一 tab 内还能介入审批、发消息、暂停/删除 Worker、新建主会话。

#### 结构树

```
TooltipProvider(delay=300)
└─ grid  (手机: 100svh-10rem；桌面 lg: 18rem | 1fr，高度 100svh-13rem)
   ├─ 左：会话列表面板（rounded-lg border bg-card）
   │  ├─ 头部：折叠按钮「会话列表」+ 当前会话名 + 未读合计（<lg 显示）
   │  │        + 右上角 SSE 状态「实时 / 重连中」+「任务总计 · 入/缓/出」
   │  └─ ScrollArea
   │     ├─ 分组：主 Agent（带「+ 新建」）→ 规划 Planner → 系统审计 → Workers
   │     │   └─ SessionItem：状态图标 · #intentId · 「来源 #N」· 标题 · 已删除 · 待审批盾牌 · 未读数 · 实时
   │     └─ Workers 组尾：「加载更早的 Worker」；无 Worker 时「暂无运行中的 Worker 会话。」
   └─ 右：SideQuestionWorkspace（可切「旁路提问」工作区）
      └─ 卡片
         ├─ 头部行：标题（Worker 为「Worker 执行会话」）+ 旁路按钮 + 模型 Badge
         │          + 当前资产 Badge + 来源任务 Badge + 实时 + 「↑ 更早历史」
         │          + 右侧：入/缓/出（手机短标签）+ 运行时长 + 「可交互」
         ├─ 删除提示条（仅被假删除的 worker）
         ├─ ApprovalExecutionFocus（URL 带 ?approval=N 时的定位条）
         ├─ ScrollArea → transcript（含「加载更早历史…」「加载活动流…」/错误+重试/空态）
         └─ 底部：主 Agent 输入组 | Worker 输入组 | 只读 Todo 页脚
   ├─ AlertDialog：删除 Worker（假删除/真删除 + 原因）
   └─ AlertDialog：开启新会话
```

#### 文案清单

| 位置 | 文案 | 证据 |
|---|---|---|
| 会话分组 | 主 Agent / 规划 Planner / Workers / 系统审计 | `sessions-tab.tsx:236-241` |
| 固定会话名 | `主 Agent · 会话 #N`；`规划 Planner · 态势研判`；`系统事件 · LLM 故障转移` | `250-252, 272, 286` |
| 列表头 | 会话列表；实时 / 重连中（title：实时连接正常 / 实时连接中断，正在自动重连（历史仍可见））；任务总计 | `1590, 1604-1624, 1630` |
| 新建 | 「新建」（title：新建主 Agent 会话（清空上下文，任务状态保留）） | `1670-1679` |
| 载入更早 | 加载更早的 Worker | `1720` |
| 空态 | 暂无运行中的 Worker 会话。 | `1727` |
| 右侧标题 | Worker 执行会话（worker）；其余用会话名 | `1745` |
| 模型徽标 | 配置名；不可用时「模型不可用」 | `1766-1772` |
| Worker 资产徽标 | 当前资产：{label} +N | `459-460` |
| 只读徽标 | 来源任务 #N · 只读历史 | `1783` |
| 历史提示 | ↑ 更早历史（title：向上滚动加载更早历史） | `1792` |
| 时长 title | 运行时长（首步 → 末步） | `1827` |
| 删除横幅 | 此意图已被用户删除（已停止执行，规划者已收到通知；意图与产出保留，可在下方查看历史）+「删除原因：」 | `1842-1849` |
| 流内状态 | 加载更早历史… / 加载活动流… / 加载失败：{err}+重试 | `1875, 1881, 1886-1893` |
| 空态（主） | 还没有对话。在下方给主 Agent 发消息，引导探索方向或介入流程。 | `1906` |
| 空态（其他） | 暂无活动记录。 | `1906` |
| 主输入占位 | 给主 Agent 发消息，@ 引用漏洞、资产等…（忙时：主 Agent 正在运行，可输入 /btw 提问…） | `1948-1950` |
| 主输入按钮 | 上传文件 / 发送消息 / 停止当前执行 | `1967, 1985, 1996` |
| Worker 占位 | 给 Worker #N 发消息，@ 引用记录，调整执行方向… | `2014` |
| Worker 按钮 | 直接继续（不发消息，直接继续执行）/ 发送消息 / 暂停当前 Worker / 发送旁路问题 | `2067, 2085, 2050, 2039` |
| 删除弹窗 | 删除 Worker #N？；假删除（保留数据，可追溯）/ 真删除（级联移除，不可恢复）；删除原因（必填）；返回 / 确认删除 / 彻底删除 | `2117, 2143-2155, 2160-2166, 2173-2180` |
| 新会话弹窗 | 开启新会话？；当前会话会被归档（可随时切回）…；取消 / 开启新会话 / 开启中… | `2189-2197` |
| Toast | `Worker #N 已暂停` / `已恢复，等待重新领取` / `已删除（原因已记录，规划者将据此重新规划）` / `及其独占下游已彻底删除（含 X 意图 / Y 事实 / Z 漏洞）` / `消息已发送给 Worker #N，已立即继续执行` / `消息不能超过 4000 个字符` / `请填写删除原因` / `新建会话失败：…` / `上传失败：…` / `Worker 操作失败：…` | `607-621, 1527, 1541, 599, 579, 556, 625` |

#### 字段与徽标

- 会话条目：状态图标、`#{intent_id}`（等宽小chip）、`来源 #{source_task_id}`（outline Badge）、标题（可删除态 `line-through`）、`已删除`（destructive outline）、待审批盾牌图标、未读蓝圈（`99+`）、`实时`（脉冲点）。
- 头部：模型 Badge（`max-w-28`，tooltip 显示 `配置名 / model` 或不可用原因）、资产 Badge（只对 root_domain/subdomain/ip，`当前资产：…` + `+N`，tooltip 逐条 `类型 · 来源 · 来源任务 #N · source_summary`）、token 三元组、时长。
- transcript 分组（`transcript.tsx:87-130`）：`round` 分隔线、`intercept` 审批卡、`user/intent` 右侧气泡、`answer`（result 或 chat 下的 text）整段 markdown、`tool`（tool_use+tool_result 按 id 配对，孤儿 result 单独成块）、`msg`（同 worker 连续 text/thinking 合并）。
- 工具行：`Terminal`（Bash）/`Wrench` 图标、工具名（天蓝）、命令预览（等宽截断）、右侧 `执行中… / ✓ / ✕ 失败`（`transcript.tsx:374-386`）。

#### 交互

- 点会话 → `approvalFocus.close()` + 切 active + 手机端收起列表 + 清空 Worker 草稿（`1693-1699`）。
- 滚到顶部 80px 内 → 反向分页加载更早（`1443-1447`）；打开会话自动滚到底（`1453-1459`）；在底部时新活动自动跟随（`1462-1466`），并用 `ResizeObserver` 二次贴底（`1476-1486`）。
- 主 Agent 发送：无乐观回显，清空输入后等 SSE 回来（`1494-1519`）；失败回填文本与附件并 toast。
- Worker 发送：仅在 `paused` 且非继承时可发，请求带幂等 `requestId`，成功后 `patchIntentState(result.state)` 并 toast「已立即继续执行」（`1521-1547`）。
- 删除 Worker：需先填原因（空则 toast「请填写删除原因」），`soft` 置 `deleted`、`hard` 级联删并汇报三类计数（`595-632`）。
- 审批内联卡：从 summary 正则取 `#N` 与工具名，直接给「允许/拒绝」，展开后复用 `ApprovalDetail`（`transcript.tsx:187-349`）。
- 定位模式：URL `?approval=N` → 顶部状态条 + transcript 上下留白居中 + 目标工具块高亮描边（`approval-execution-focus.tsx:104-137`、`transcript.tsx:750-761`）。
- 轮询节奏：token 5s、chatStatus 2s、LLM 解析 10s、pending 审批 5s、Worker 意图 5s、1.5s tick 只为刷新"实时"与时长。

#### 状态映射

- 会话状态 → 图标（见 1.3）；意图 state → 会话 status：`done/blocked/exhausted/stopped/paused/open(→pending)/deleted`，其余 running（`300-319`）。
- SSE 事件 `llm_switch/llm_failover` 按 `transition.mode` 分三种 toast（error/success/info），带稳定 `id` 去重（`985-1003`）。
- `mainBusy` 由 `sending || (!activeSettled && (mainChatRunning ?? recentLive))` 推导（`1280-1282`），`recentLive` 窗口 5s（`101`）。

#### 布局/样式

- 高度硬编码：手机 `h-[calc(100svh-10rem)]`、桌面 `h-[calc(100svh-13rem)]`，注释解释头部约 7.5rem（`1566-1574`）。
- 列表折叠时 `grid-rows-[minmax(0,40svh)_minmax(0,1fr)]`，展开时 `auto + 1fr`；桌面固定 `18rem` 左栏（`1571-1573`）。
- 两栏都是 `rounded-lg border bg-card`，不是 `Card` 组件。
- Radix ScrollArea 内部 viewport 强制 `block!`，防止超长命令撑破宽度（`1651, 1870`）。
- 用户气泡：右对齐、`max-w-[85%]`、`bg-primary text-primary-foreground`、`rounded-tr-sm`、头像圆 `bg-primary/10`（`transcript.tsx:605-632`）。
- 答案块：`bg-muted` 左对齐 markdown；工具/消息块是"折叠行 + 展开灰底 `<pre>`"，不是气泡（`transcript.tsx:457-479, 529-548, 656-672`）。
- 实时三点跳动 + 「实时流式中…」（`transcript.tsx:763-772`）。

**证据锚点**：`sessions-tab.tsx:236-241, 250-289, 300-319, 339-438, 481-560, 878-1048, 1254-1290, 1564-1610, 1656-1731, 1738-1834, 1835-1908, 1911-2102, 2105-2201`；`transcript.tsx:28-44, 87-132, 187-349, 354-480, 484-548, 582-673, 679-775`；`approval-execution-focus.tsx:9-137`；`todo-popover.tsx:49-84`。

---

### 2.2 总览 `overview-tab.tsx`（1322 行）

**定位**：任务配置与体检面板。全部是纵向堆叠的 `Card`，没有表格/分页；包含 6 张可编辑卡片（目标、约束、任务级拦截规则、范围）+ 4 张只读卡片（描述、覆盖度、Token、心跳）+ 3 张工作集卡片 + 被拦重跑卡 + 3 张统计卡。

#### 结构树

```
<div class="flex flex-col gap-4">
├─ Card 任务描述与目标      （2 列：描述 / 目标）
├─ Card 目标管理            （新增行：文本 + 漏洞类 + 添加；列表行 / 行内编辑）
├─ Card 操作约束            （新增行：禁止|允许 + 文本 + 添加；列表行 / 行内编辑）
├─ Card 任务级资产拦截 / 允许（新增行：拦截|允许 + 类型 + pattern + 备注 + 添加；行含 Switch）
├─ Card 资产测试覆盖度      （仅 coverage.enabled && scope_rows>0）
├─ Card LLM Token 用量      （合计行 + 按模型表）
├─ Card 测试范围            （新增行：类型 + 值 + 添加；列表行 + 继承标记）
├─ Card 心跳                （2/4 列：引擎态 / 运行中 Worker / 最近活动 / 目标进度 / 完成时间）
├─ grid lg:grid-cols-3
│  ├─ Card 进行中意图（最多 6 条）
│  ├─ Card 需要关注（2×2 大数字：确认漏洞/执行中/frontier 待领/被拦意图）
│  └─ Card 最近发现（最多 6 条）
├─ Card 被拦/出错意图       （仅 blocked>0；全部重跑 + 每条重跑）
└─ grid 2/3 列：StatCard 待领意图 / 确认发现 / 意图总数
```

#### 文案清单

| 卡片 | 标题/说明 | 证据 |
|---|---|---|
| 描述 | 「任务描述与目标」；字段名「描述」「目标」；空值 `—` | `436-449` |
| 目标 | 「目标管理（最终可核验的目标，共 N 条；新增/修改会通知规划者并复活任务）」；占位 `新增目标，如『拿到管理员账号的越权访问』`、`漏洞类(可选)`；按钮「添加」；空态「暂无目标，添加后规划者会据此派发探索意图并判定达成。」 | `455-462, 469-489, 571` |
| 约束 | 「操作约束（框定 planner/worker 的探索边界，共 N 条；改动下一轮规划生效）」；选项「禁止/允许」；占位 `一条操作约束，如『仅测当前端口，不扫其他端口』`；空态「暂无操作约束。建任务时会自动从描述/目标抽取；也可在此手动增删改，用来框定「允许/禁止做哪些操作」。」 | `578-601, 696-700` |
| 任务级拦截 | 「任务级资产拦截 / 允许（仅本任务生效，不进全局；先拦截后允许，共 N 条）」；类型选项：域名(全等)/IP(全等)/URL(全等)/域名(模糊)/IP(模糊)/URL(模糊)/CIDR 网段；占位 `备注(可选)`；空态解释「拦截」命中即禁止、「允许」为白名单 | `1053-1061, 1167-1175, 1203, 1315-1317` |
| 覆盖度 | 「资产测试覆盖度（粗估，仅供参考）」；`NN%` + `已测 X / 范围内 Y` | `704-720` |
| Token | 「LLM Token 用量（按模型统计，共 N 次调用）」；合计标签 输入/输出/缓存读/缓存命中率；表头 模型/调用/输入/输出/缓存读/命中率；空态「暂无 LLM 用量（任务尚未产生调用，或记录仍在写入）。」 | `738-744, 751-781, 804` |
| 范围 | 「测试范围（覆盖度分母 + 授权边界，共 N 条）」；类型 根域名/子域名/IP/网段/ICP/关键词/公司；占位随类型变化（`公司名或 id`、`如 10.0.0.1 或 10.0.0.0/24`、`如 京ICP备12345678号-1`、`如 企业名称关键词`、`如 example.com`）；来源标签 自动/Agent/手动；不可删行显示「继承」；空态「暂无测试范围，添加后可作为资产覆盖度的分母。」 | `809-846, 66-80, 884, 890` |
| 心跳 | 「心跳」；字段 引擎态 / 运行中 Worker / 最近活动 / `目标 X/Y` / 完成时间 | `895-936` |
| 工作集 | 「进行中意图」「需要关注」「最近发现」；大数字标签 确认漏洞/执行中/frontier 待领/被拦意图；空态「暂无进行中意图」「暂无发现」 | `942-1000` |
| 被拦卡 | 「被拦/出错意图（共 N 条，可重跑）」；按钮「全部重跑」「重跑」；尾注「仅显示前 20 条，点「全部重跑」处理剩余 N 条。」 | `1005-1038` |
| 统计卡 | 待领意图（frontier 开放）/ 确认发现（本任务）/ 意图总数（本任务全部意图） | `1045-1047` |

#### 字段与徽标

- 目标行：`StatusBadge domain="goal"`、正文、`vulnclass` 灰 chip、铅笔/红垃圾桶图标按钮（`540-566`）。
- 约束行：`允许`（emerald 软底）/`禁止`（red 软底）chip，非 StatusBadge（`664-672`）。
- 拦截规则行：同色系 `允许/拦截` chip + 类型中文 + `<code>` pattern + 备注 + `Switch`（`1276-1309`）。
- 范围行：类型灰 chip + 值（等宽）+ 来源文字（`867-887`）。
- 覆盖度 by_type：`类型 X/Y` 灰底小块（`724-731`）。
- Token 表：全部右对齐 `tabular-nums`，命中率用 `emerald-500`（`776-796`）。

#### 交互

- 目标/约束/范围/规则：新增走"输入框 + 按钮"，Enter 提交；行内编辑出现 `✓`（emerald）/`✕` 两个小图标，Enter 保存、Esc 取消（目标 `497-537`、约束 `623-660`、规则 `1218-1273`）。
- 删除均为乐观删除，失败回滚为重新拉取（`220-227, 282-289, 307-314, 1147-1154`）。
- 重跑：单条置回 `open` 并乐观更新；批量置所有 blocked 为 open（`325-348`）。
- 规则 `Switch` 即时切换，失败重取（`1156-1163`）。
- 刷新：主数据 + tokens + goals + constraints 每 3s 轮询；**范围列表只在挂载时取一次**（`399`，未进 interval）。

#### 状态映射

`goal`、`intent`、`engine`、`severity` 四个域（见 §1.2）；约束/规则/范围/覆盖度用私有配色与文字，不复用 StatusBadge。

#### 布局/样式

- `CardTitle` 统一 `flex items-center gap-2 text-base`，图标按语义着色：`TargetIcon text-primary`（描述）、`ListChecksIcon text-primary`（目标）、`ShieldAlertIcon text-amber-500`（约束）、`ShieldCheckIcon text-sky-500`（拦截规则）、`TargetIcon text-emerald-500`（覆盖度）、`CoinsIcon text-amber-500`（Token）、`ShieldCheckIcon text-emerald-500`（范围）、`ActivityIcon text-blue-500`（心跳）、`BugIcon text-red-500`（最近发现）。
- 每张卡末尾的说明都是 `text-xs font-normal text-muted-foreground` 的括号补充。
- 表单控件高度统一 `h-7`，`Input` 最小宽 `min-w-56`，行容器 `rounded-md border px-2.5 py-1.5`。
- 被拦卡整卡 `border-red-500/30`，与普通卡区分（`1006`）。
- 统计卡：`CardDescription` 带 3.5 图标，值 `text-2xl tabular-nums`（`93-104`）。

**证据锚点**：`overview-tab.tsx:82-104, 433-452, 455-574, 578-702, 703-736, 738-807, 809-893, 895-938, 941-1001, 1005-1048, 1053-1061, 1069-1321`。

---

### 2.3 播报板 `broadcast-tab.tsx`（734 行）

**定位**：把探索节点当"时间轴流水"读，不是拓扑图。按天分组、带相对时间、可筛选类型/搜索、支持"回到最新"与未读计数。

#### 结构树

```
Card（py-0）
├─ 工具条（border-b px-4 py-2.5）
│  ├─ 搜索框（SearchIcon + Input，h-8，占位「搜索内容 / 来源 / 节点 id」）
│  ├─ 类型筛选 chips：目标/意图/事实/漏洞/提示/压缩 [+ 清除]
│  └─ 右侧：「最新在前/最早在前」「自动刷新/已暂停」
├─ 未读提示条（离开直播位且 pending>0）：↑ N 条新播报 · 回到最新
├─ CardContent（px-4 py-0）
│  ├─ 骨架 ×4（h-12）
│  ├─ 空态（两种文案）
│  └─ 按天分组：日期标题 + BroadcastRow*
│     └─ BroadcastRow = grid [4.5rem | 1.75rem | 1fr]
│        ├─ 时间列：HH:MM:SS + 相对时间
│        ├─ 时间轴列：竖线 + 类型实色圆点（size-6，ring-4 ring-background，白图标）
│        └─ 内容列（border-b）：折叠头（chevron + 类型chip + #id + 状态 + P优先级 + 新 + 来源 + 摘要 2 行）
│           └─ 展开：元信息行 / 删除原因 / 涉及资产 / 上游·由此而来 | 下游·由此产生 / payload
└─ CardFooter：页大小 Select（20/50/100）+ X–Y / total + 上一页/页码/下一页
```

#### 文案清单

| 位置 | 文案 | 证据 |
|---|---|---|
| 搜索 | 搜索内容 / 来源 / 节点 id | `576` |
| 类型标签 | 共 8 个：起点、根任务、目标、意图、事实、漏洞、提示、压缩（各带 icon/圆点/chip 配色） | `44-93` |
| 筛选 chips | 只有 6 个：目标 / 意图 / 事实 / 漏洞 / 提示 / 压缩；「起点」（fact+origin）随「事实」一起过滤，不单列 | `95-96, 582-599` |
| 清除 | 清除（有筛选时出现） | `600-612` |
| 排序 | 最新在前 / 最早在前 | `625-626` |
| 直播 | 自动刷新 / 已暂停（title：暂停自动刷新 / 恢复自动刷新） | `628-637` |
| 未读条 | `N 条新播报 · 回到最新` | `642-651` |
| 空态 | 没有符合条件的播报。 / 这个任务还没有产生探索节点。 | `660-663` |
| 展开元信息 | `节点 #id`、`类型 {label}`、`来源 {origin|system}`、本地化时间 | `400-407` |
| 删除原因 | 删除原因 + 原因文本（红框提示） | `408-413` |
| 资产 | 涉及资产 · N（类型小标 + 等宽 label，dense 版更小） | `218` |
| 上下游 | 上游 · 由此而来 / 下游 · 由此产生 | `417-418` |
| payload | payload（JSON pretty，空则「（无 payload）」） | `422-425, 162` |
| 关系标签 | spawns 派生 / derived_from 意图链 / yields 产出 / proves 证明 / covers 压缩 | `98-104` |
| 悬停名片 | 类型/`#id`/状态/`P{n}`；`类型`/`来源`/时间；摘要（空则「（无摘要）」）；payload 片段 | `245-271` |
| 相对时间 | 刚刚 / N 分钟前 / N 小时前 / N 天前 | `170-177` |
| 分页 | `N / 页`、`X–Y / total`、`{page} / {pageCount}` | `697-720` |

#### 字段与徽标

- 类型 chip 自带 8 套配色（slate/emerald/blue/amber/rose/violet/teal），与状态色板无强制对应（`44-93`）。
- `#id` 用 `<code>` + `bg-muted`；`P{n}` 只在 goal/intent 且 `priority>0` 时出现（`384-386`）。
- 「新」徽标：`bg-primary` 实心小标（`387-391`），仅直播位首屏对未见 id 打标。
- 状态：goal/intent 复用 `StatusBadge`；fact/finding/hint/digest 用私有 `STATE_META` + `toneClasses`（`187-203`）。

#### 交互

- 换 task/筛选/排序 = 换一条流 → 清空「新」标记与未读基线（`478-486`）。
- 只有"第 1 页 + 最新在前"是直播位：每 8s 刷新列表；其它位置轮询只累加 `pending`，不动列表（`456-511`）。
- 输入防抖 300ms 后查询并回第 1 页（`466-473`）。
- 点击行展开/折叠（`371-396`）；悬停上下游条目弹出 `HoverCard` 名片（`299-312`）。
- 页码越界自动收回（`553-555`）。

#### 状态映射

见 §1.3。注意 finding 在播报里是 `confirmed 已确认(red) / dismissed 已排除(slate)`，与 `domain="finding"` 的 `confirmed 已确认(red)` 文案相同但语义不同（一个"节点已被确认为漏洞"，一个"漏洞处理状态"）。

#### 布局/样式

- 时间轴行 `grid-cols-[4.5rem_1.75rem_1fr] gap-x-2`（`349`），日期标题 `pl-[6.25rem]` 与内容列对齐（`667`）。
- 圆点 `size-6` + `ring-4 ring-background` 制造"挖空"效果；`fresh` 行整体 `bg-primary/5`（`349-367`）。
- 摘要折叠 2 行（`line-clamp-2`），展开后完整（`394`）。
- 筛选 chips：激活时套用类型 chip 的配色，未激活为透明边框 + muted（`590-593`）。

**证据锚点**：`broadcast-tab.tsx:37-38, 44-126, 170-203, 214-322, 324-432, 434-565, 567-663, 665-733`。

---

### 2.4 发现 `findings-tab.tsx`（223 行）

**定位**：最"轻"的一个 tab — 无分页、无表格组件、无服务端筛选；就是一个可展开的行列表 + 表头排序 + 行内状态下拉。

#### 结构树

```
Card（overflow-hidden py-0）
└─ CardContent（px-0）
   ├─ 伪表头（flex border-b px-4 py-2 text-xs）：漏洞（flex-1）| 发现时间（带 ↑/↓ 的排序按钮）
   ├─ Row*（div 列表）
   │  ├─ 行：chevron（旋转90°）| severity | [名称 + 「来源 #N · 只读」] / summary
   │  │      | 「流量证据 N 条」| 资产 chips（最多2 + +N，sm 起）| finding 状态（Select 或 Badge）
   │  │      | 时间（md 起）| 详情 ↗
   │  └─ 展开区：证据 / PoC + <pre>
   └─ 空态：本任务及直接关联任务暂无确认发现。
```

#### 文案清单

| 位置 | 文案 | 证据 |
|---|---|---|
| 表头 | 漏洞 / 发现时间 | `194, 206` |
| 排序 aria | 发现时间当前正序/倒序，点击切换排序方向 | `198` |
| 来源徽标 | `来源 #{source_task_id} · 只读` | `68-72` |
| 证据数 | `流量证据 {n} 条` | `77` |
| 资产 chip | `{a.label}`，title=`{type} · {label}`，多出显示 `+N` | `78-91` |
| 详情链 | 详情 ↗（title：查看漏洞详情）；继承时带 `&context_task=` | `113-126` |
| 展开区 | 证据 / PoC | `130` |
| 空态 | 本任务及直接关联任务暂无确认发现。 | `218` |
| Toast | `已标记为「{label}」` / `更新失败：…` | `175, 178` |
| 下拉选项 | 9 个 finding 状态的中文（来自 `statusMeta`） | `31-41, 99-103` |

#### 字段与徽标

- 顺序：展开箭头 → severity（dot）→ 名称/摘要块 → 流量证据数 → 资产 chips → 状态 → 时间 → 详情。
- 资产最多 2 个，`code` + `bg-muted` + `max-w-[10rem]` 截断。
- 状态控件：非继承且有 `finding_id` 时是 `Select`，触发按钮内嵌 `StatusBadge`（无边框、无阴影、`w-28`）；否则只读 Badge（`92-109`）。

#### 交互

- 行首按钮整块可点展开/收起（`56-76`）；chevron `rotate-90`。
- 状态下拉乐观更新 → `api.setFindingStatus` → 成功 toast；失败回滚并 toast（`169-180`）。
- 排序偏好存 localStorage（key `artex_task_findings_sort`，默认 `time desc`）（`23, 142-147`）；排序为 `ts` 升降 + 同刻按 id 数字降序（`182-188`）。
- 3s 轮询，失败保留上一份快照（`149-167`）。
- 无分页；客户端只保留 `task_id === taskId || inherited`（`183`）。

#### 状态映射

`severity` + `finding`（§1.2）。排序方向由 `useStoredSortPreference` 管理（`lib/sort-preference.ts:14-46`）。

#### 布局/样式

- 行 hover `bg-accent/40`，分隔线 `border-b last:border-b-0`（`54-55`）。
- 展开区 `bg-muted/30 px-4 pb-4 pl-11`，与 chevron 缩进对齐（`129`）。
- 摘要与名称都 `truncate`，行高由 `px-4 py-3 text-sm` 决定。

**证据锚点**：`findings-tab.tsx:20-41, 43-138, 140-223`；`lib/sort-preference.ts:14-46`。

---

### 2.5 复测 `retests-tab.tsx`（168 行）

**定位**：主从（master-detail）布局。左侧选漏洞，右侧看该漏洞的复测历史并发起复测；移动端纵向堆叠。

#### 结构树

```
<div class="flex flex-col gap-4">
├─ Alert（错误时）：加载任务漏洞失败：{err} + 重试
└─ grid lg:[minmax(16rem,22rem) | minmax(0,1fr)]
   ├─ Card 选择漏洞 · N
   │  ├─ CardHeader：标题 + 说明
   │  ├─ CardContent（max-h-[32rem] overflow-y-auto）：Skeleton / 漏洞按钮* / Empty
   │  └─ CardFooter（>20 条时）：‹ 第 X / Y 页 ›
   └─ 右侧（有选中时）
      ├─ 标题行：h2 名称 + 「漏洞详情 ↗」
      ├─ summary（line-clamp-3）
      └─ FindingRetestPanel（Card）
         ├─ 头：漏洞复测 + 说明 + 「复测中」/「发起复测」
         ├─ 体：错误 Alert / Skeleton / Empty / 复测条目卡*
         └─ 发起时挂 FindingRetestDialog
```

#### 文案清单

| 位置 | 文案 | 证据 |
|---|---|---|
| 左卡标题 | `选择漏洞 · {total}` | `86` |
| 左卡说明 | 查看本任务漏洞的复测记录，或发起新的复测。 | `87` |
| 列表项 aria | `选择漏洞：{label}` | `97` |
| 左卡空态 | 暂无可复测漏洞 / 本任务发现漏洞后，可在这里手动发起复测。 | `112-113` |
| 翻页 | `第 {page} / {pages} 页`；aria：上一页漏洞 / 下一页漏洞 | `129-137` |
| 右卡标题 | 漏洞复测；说明：在独立会话中验证当前状态，保留每次复测的结论与证据。 | `87-88`（panel） |
| 按钮 | 发起复测 / 复测中（title：查看正在进行的复测会话） | `90-103` |
| 复测空态 | 暂无复测记录 / 修复部署完成后，可发起复测并比较新旧证据。 | `120-121` |
| 复测条目 | 结论/状态 Badge、`#id · 时间`、查看会话 / 会话已删除、summary、error、`补充说明：`、`复测证据`（details） | `129-165` |
| 弹窗 | 复测漏洞 #N；说明段落；`补充说明（可选）`（maxLength 4000，占位「例如：使用原测试账号验证原接口；修复版本为 v2。」）；`可补充修复版本、测试条件或本次限制。`；取消 / 开始复测 / 正在创建… | `finding-retest-dialog.tsx:58-86` |
| Toast | 复测已启动，可点击「复测中」查看会话 / 该漏洞正在复测，可查看已有会话 / 发起复测失败：… | `45-47` |
| 详情链 | 漏洞详情 ↗ | `149-153` |

#### 字段与徽标

- 左列表项：名称 `line-clamp-2` + 两个 Badge（severity、finding），选中态 `variant="secondary"`、未选 `ghost`，`aria-pressed`。
- 复测条目 Badge 规则：`completed && verdict==="reproduced"` → `destructive`（仍可复现），否则 `secondary`；文案优先 verdict，其次过程状态（`129-135`）。

#### 交互

- 左列表点击切换选中（`99`）；选中项在刷新后若消失，自动落到第一条（`49-51`）。
- 分页为**按钮式**（每页 20，`PAGE_SIZE` 硬编码），不是 `TablePagination`，无页大小选择；越界自动回收（`43-47`）。
- 3s 轮询；`FindingRetestPanel` 在有条目处于 `pending/running` 时额外 3s 自我轮询，并在"活跃→完成"转换时回调 `onCompleted` 触发本 tab 刷新（`finding-retest-panel.tsx:75-79, 56-62`）。
- 发起复测成功后不关闭右侧，只把新条目插到列表头并重新拉取（`170-184`）。

#### 状态映射

`severity` + `finding`；复测自身状态/结论用私有 `statusLabels`/`verdictLabels`（§1.3）。

#### 布局/样式

- 左栏 `minmax(16rem,22rem)`，内容区 `max-h-[32rem]` 独立滚动，底部 `CardFooter` 与列表分离。
- 右侧 `min-w-0` + `break-words`，防止长漏洞名撑破。
- 列表项按钮被改成 `h-auto w-full flex-col items-start gap-2 whitespace-normal py-3 text-left`（`96`）。

**证据锚点**：`retests-tab.tsx:20-71, 72-168`；`finding-retest-panel.tsx:21-28, 83-168`；`finding-retest-dialog.tsx:30-92`。

---

### 2.6 测试资产 `assets-tab.tsx`（707 行）

**定位**：类型内嵌 tab（6 类）+ 服务端分页表格 + DSL 搜索 + 新增 Sheet + 移出确认。是全组唯一"表头 sticky + 每类列不同"的 tab。

#### 结构树

```
<div class="flex min-h-0 flex-1 flex-col gap-4">
├─ 页头行：h2「测试资产」+ p「当前任务共关联 N 项资产」        [右] 新增测试资产
├─ Tabs（6 个内嵌 tab）
│  ├─ TabsList（w-max，横向可滚）：图标 + 中文 + 计数
│  ├─ AssetDslSearch（DSL 输入 + 自动补全 + 状态行）
│  └─ TabsContent × 6 → AssetCard（Card py-0）
│     ├─ CardContent（overflow-auto p-0）→ Table
│     │  ├─ TableHeader（sticky top-0 z-10 bg-card）：按类型不同的列名
│     │  └─ TableBody：Spinner / 行* / 「当前分类暂无测试资产」
│     └─ CardFooter（total>0）：`N / 页` + `X–Y / total` + ‹ X / Y ›
├─ AddTaskAssetsSheet（Sheet，右侧）
└─ AlertDialog：移出当前任务？
```

#### 6 个内嵌 tab 与列顺序

| tab（中文） | 图标 | 列（顺序） | 证据 |
|---|---|---|---|
| 根域名 | Globe | 域名 / ICP 备案 / 来源 / 操作 | `509` |
| IP | Network | IP / C段 / 绑定域名 / 开放端口 / 来源 / 操作 | `524` |
| 子域名 | Globe | 域名 / 根域名 / 解析类型 / 解析值 / 来源 / 操作 | `550` |
| 应用 | Smartphone | 应用 / 地址 / 分类 / 标题 / 指纹 / 来源 / 操作 | `569` |
| 服务 | LayoutTemplate | 地址 / 服务 / 状态码 / 标题 / 响应长度 / 指纹 / 认证 / 来源 / 操作 | `592` |
| 接口 | Link | 方法 / 完整地址 / 参数 / 来源 / 操作 | `650` |

#### 文案清单

| 位置 | 文案 | 证据 |
|---|---|---|
| 页头 | 测试资产 / 当前任务共关联 N 项资产 / 新增测试资产 | `480-486` |
| 内嵌 tab | 根域名、IP、子域名、应用、服务、接口（后缀显示计数） | `59-66, 500` |
| DSL 占位 | `DSL 搜索：domain=example AND status_code>=400` | `asset-dsl-search.tsx:344` |
| DSL 状态行 | 搜索中… / `找到 N 条` / 错误文本 | `asset-dsl-search.tsx:377-379` |
| 表空态 | 当前分类暂无测试资产 | `195` |
| 页大小 | `25 / 页`、`50 / 页`、`100 / 页`、`200 / 页` | `47, 230` |
| 页脚 | `X–Y / total`、`X / pageCount`；aria 上一页/下一页 | `236-261` |
| 来源徽标 | 由 `taskAssetSourceLabel` 映射：Agent 发现 / 黑板锚点 / 资产 API / 企业关联 / 历史关联 / 人工加入 / 系统关联 / 任务初始化；tooltip 追加 `来源节点 #N` | `134-153`；`lib/task-assets.ts:12-21` |
| 移出按钮 | title「移出任务」，aria `将资产 {label} 移出任务` | `451-460` |
| 移出确认 | 移出当前任务？/ `将“{label}”从当前任务的测试资产中移出。` + `全局资产、关联流量和历史黑板锚点会继续保留。`；取消 / 确认移出 / 移出中 | `683-701` |
| 新增 Sheet | 新增测试资产；说明：直接填写测试范围。域名和 IP 会创建或复用全局资产；CIDR、ICP 和关键词作为 Agent 范围上下文。；标签「测试资产与范围」；说明「每行一条，自动识别域名、IP、CIDR、ICP 备案和关键词。」；占位示例 5 行；取消 / `登记 N 条` | `310-335`；`scope-text-editor.tsx:49` |
| 新增结果 | `已登记 N 条范围，关联 M 项域名/IP 资产` / `新增失败：…` / `加载任务资产失败：…` / `已将 {label} 移出当前任务` / `移出失败：…` | `296, 300, 407, 441, 445` |

#### 字段与徽标

- 服务状态码着色：`>=500 red-500`、`>=400 amber-500`、`>=300 blue-500`、`>=200 emerald-500`（`105-111`）。
- 方法徽标 7 色（DELETE 红 / GET 绿 / HEAD 紫 / OPTIONS 灰 / PATCH 橙 / POST 蓝 / PUT 琥珀），`font-mono text-[10px]`（`49-57, 91-103`）。
- `Chips`：多个 outline Badge，空则 `—`；可选 monospace（`120-132`）。
- 响应长度 `fmtBytes` → `B/KB/MB`（`113-118`）。
- 认证列：`KeyRoundIcon` + `type || username || 认证`；参数列 `name(location)`（`621-637, 659-667`）。

#### 交互

- 切类型 tab：清空搜索与 DSL 错误、页码归零、重新请求（`369-376`）。
- 搜索防抖 400ms；普通加载与轮询立即执行；10s 轮询（`416-424`）。
- 请求竞态用 `assetsRequestRef` 序号守卫，过期响应丢弃（`382-394`）。
- DSL 模式下列表错误写到搜索框下方状态行，非 DSL 模式才 toast（`399-408`）。
- 页大小变更同时把页码置 0（`218-221`）；页码越界自动回退（`426-429`）。
- 新增 Sheet 关闭即清空输入（`285-288`），规则为空或有错误时禁用提交（`290-291, 329-334`）。

#### 状态映射

无状态徽标域；"状态"体现在 HTTP 状态码颜色与「已测/未测」（后者在覆盖图 tab）。

#### 布局/样式

- 表头 `sticky top-0 z-10 bg-card`（`204`），卡片 `flex min-h-0 flex-1 flex-col py-0`，内容区 `scrollbar-thin scrollbar-track-transparent overflow-auto p-0`（`201-202`）。
- 页脚 `px-3 py-1.5 text-xs`，比内容更紧凑（`215`）。
- 新增 Sheet `w-full sm:max-w-xl`（`308`），主体 `overflow-y-auto px-4`，底部 `SheetFooter`（`315-336`）。

**证据锚点**：`assets-tab.tsx:47-66, 91-155, 157-268, 270-340, 342-475, 477-507, 508-675, 678-704`；`asset-dsl-search.tsx:14-178, 257-383`；`scope-text-editor.tsx:11-77`；`lib/task-assets.ts:3-29`。

---

### 2.7 资产覆盖图 `coverage-graph-tab.tsx`（721 行）

**定位**：AntV G6 力导向资产覆盖图 + 图例浮层 + 两类右侧 Sheet（资产详情 / 折叠列表）。无轮询，手动刷新。

#### 结构树

```
Card → CardContent(p-0) → div.h-[72vh]
└─ GraphInner (relative h-full w-full)
   ├─ <div ref=container>（G6 canvas）
   ├─ 浮层图例卡（absolute top-3 left-3，bg-card/95，backdrop-blur，max-w-[340px]）
   │  ├─ 行1：`范围内 N`[ · 已测 M] [暂无范围内资产（先锚定任务范围）/ 加载中…] + 刷新图标
   │  ├─ 行2：7 个类型图例（实色方块 + 白图标 + 中文）
   │  ├─ 行3：已测（高亮）/ 未测 / 范围外
   │  └─ 行4：力导向布局，可拖拽节点、滚轮缩放；灰色「⋯」是折叠节点，点开可展开更多。
   ├─ AssetSheet（右，sm:max-w-md）
   │  ├─ 头部：类型色块图标 + 类型名 + 节点 label
   │  └─ 滚动体：属性 / 关联意图·事实·发现 / 原始数据
   └─ FoldSheet（右，sm:max-w-md）
      ├─ 头：`未展示的{类型}（N）` + 「已测优先展示。点「展示更多」把下一批拉进图里。」
      ├─ 列表：类型小图标 + label + 已测绿点
      └─ 底：`展示更多（+20）`
```

#### 文案清单

| 位置 | 文案 | 证据 |
|---|---|---|
| 统计 | `范围内 {n}` / ` · 已测 {m}` / `加载中…` / `暂无范围内资产（先锚定任务范围）` | `645-658` |
| 刷新 | title「刷新」（图标转圈） | `659-661` |
| 类型图例 | 公司 / 根域名 / 子域名 / IP / 服务 / App / 端点 | `39-47` |
| 覆盖图例 | 已测（高亮）/ 未测 / 范围外 | `677-691` |
| 操作提示 | 力导向布局，可拖拽节点、滚轮缩放；灰色「⋯」是折叠节点，点开可展开更多。 | `692-694` |
| 折叠节点 | `还有 {N} 个{类型}` | `223` |
| 折叠 Sheet | `未展示的{类型}（N）`；`已测优先展示。点「展示更多」把下一批拉进图里。`；`展示更多（+20）` | `417-419, 447-449` |
| 资产 Sheet | 属性 / 类型 / 测试状态 / 域名 / 根域名 / IP / 端口 / URL / 标题 / 状态码 / App / 资产ID / 关联意图 / 关联事实 / 关联发现 / 原始数据 | `348-386, 377-379` |
| 测试状态 | 已测试（emerald）/ 未测试（neutral-500）/ 范围外（连接节点）（neutral-400） | `350-360` |
| 关联引用 | `{title}（N）`；每行 `#id`、state、summary（空则 `—`）、继承时 `来源 #N · 只读` | `269-289` |

#### 字段与徽标

- 7 类节点：label/icon/iconBg/hex/size（46/38/30/28/26/26/20），颜色 slate/indigo/blue/cyan/amber/fuchsia/rose（`39-47`）。
- 图内 label 规则：service 显示 `:端口 · 标题 · 状态码`，endpoint 只显示 pathname，其余用后端 label，统一 `trunc(s, 26)`（`190-212`）。
- 填充语义：折叠 `#f1f5f9`；范围外 `#e2e8f0`；范围内已测用类型色；范围内未测 `#94a3b8`；描边：已测 `#0f766e`、未测 `#64748b`、折叠/范围外 `#94a3b8` + 虚线 `[3,3]`（`243-254, 546-564`）。
- 折叠：同一父节点下同类型超过 20（`FOLD_LIMIT`）即折叠，`展示更多` 每次 +20（`32-33, 148-163`）。

#### 交互

- 点节点 → 资产 Sheet；点灰色折叠节点 → 折叠 Sheet（`588-595`）。
- 折叠 Sheet 里点条目 → 切换到该资产的详情 Sheet（`702-705`）。
- 刷新只重拉数据；结构签名 `sig` 未变则不重建图（`506-516`）。
- `coverageEnabled=false` 时：图照出，但抹平 `tested`，隐藏"已测"图例与统计（`483-486, 648-654, 678-687`）。
- 布局行为：`drag-element-force` / `drag-canvas` / `zoom-canvas`；`d3-force` 中 company/root_domain 连线距离 120，其余 60（`569-586`）。

#### 状态映射

无 StatusBadge；测试状态为文本 + 颜色（见上）。这是全组唯一"图"型 tab。

#### 布局/样式

- 外框固定 `h-[72vh]`、`rounded-xl overflow-hidden`（`715`）。
- 画布背景 `#f0f2f7`（`545`）；边 `#cbd5e1` 无箭头（`567`）。
- 图例卡 `text-xs`、`shadow-sm`、半透明毛玻璃；三段用 `border-t` 分隔（`643-694`）。
- 两类 Sheet 都是 `side="right"`、`data-[side=right]:sm:max-w-md`、`p-0`，头部 `border-b p-4`，内容 `ScrollArea`（`329-345, 412-421`）。

**证据锚点**：`coverage-graph-tab.tsx:32-47, 103-175, 190-254, 259-295, 297-395, 397-456, 459-640, 643-706, 711-721`。

---

### 2.8 拦截审批 `intercept-tab.tsx` + `approval-records.tsx`

**定位**：薄壳 `InterceptTab` 直接渲染 `<ApprovalRecords key={taskId} taskId={taskId} />`（`intercept-tab.tsx:5-7`）。真正的 UI 在共享组件里，且同一组件在全局审批页复用（`taskId` 为空时标题变「审批记录」）。

#### 结构树

```
<div class="flex min-w-0 flex-col gap-5">
├─ 标题行：ClipboardList 图标 + h1「拦截审批」+ `N 待审批` Badge   [右] 刷新按钮
├─ 说明：展开记录查看工具请求和审批裁决，以及当时的上下文与执行结果。
├─ 筛选 FieldGroup：审批状态 Select | 判定来源 Select | 清除筛选
├─ Alert ×2：记录加载失败 / 待审批加载失败
├─ section「待处理（N） 展开后允许或拒绝」→ ApprovalTable
└─ section「全部记录（N）/ 筛选结果（N）」
   ├─ Skeleton ×3 | Empty | ApprovalTable
   └─ TablePagination（10/20/50）
```

`ApprovalTable` 行结构（`562-646`）：

```
表头：展开 | # | 工具 | 来源 | 匹配规则 | 参数 | 状态 | 申请时间 | 决定时间
       （# 在 sm、来源在 md、匹配规则在 lg、参数在 xl 起显示；表头 sticky 未启用，table-fixed）
行：点击整行展开 → 下一行 colSpan 内嵌 ApprovalDetail
```

`ApprovalDetail` 内部（`340-515`）：

```
两列栅格（lg:grid-cols-2）
├─ 左：CodeBlock「{agent} · 工具请求」+ [查看命令内容] + `执行结果：…`
└─ 右：「审查状态」/「审批裁决」+ 状态 Badge + 匹配来源 + 理由
         + 最终动作 + 定义列表（来源/申请时间/决定时间/规则快照/审批模型配置）
         + [允许] [拒绝]（仅 pending）
└─ 折叠区「查看上下文与执行结果」→ 模型审查上下文 / 会话审计片段 / 模型初判 / 执行输出 / 摘要哈希
```

#### 文案清单

| 位置 | 文案 | 证据 |
|---|---|---|
| 标题 | 拦截审批（有 taskId）/ 审批记录；`N 待审批` | `778-785` |
| 说明 | 展开记录查看工具请求和审批裁决，以及当时的上下文与执行结果。 | `792` |
| 筛选 | 审批状态：全部状态 / 已拒绝 / 待审批 / 已允许 / 已超时；判定来源：全部来源 / 模型判定 / 规则判定 / 来源未知；清除筛选 | `795-847` |
| 分组标题 | `待处理（N）` + 灰字「展开后允许或拒绝」；`全部记录（N）` / `筛选结果（N）` | `863, 870` |
| 表头 | 展开详情(sr-only) / # / 工具 / 来源 / 匹配规则 / 参数 / 状态 / 申请时间 / 决定时间 | `564-575` |
| 状态 | 待审批 / 已允许 / 已拒绝 / 已超时（局部 Badge） | `102-109` |
| 匹配 | 模型判定（Bot 图标）/ 规则名 / 「规则未记录或已删除」+ 理由（「未记录理由」） | `111-130` |
| 来源 | `任务 {id}` / `对话 #{id}` / `—`；aria「定位审批 #N 的来源：…」 | `56-99` |
| 详情左 | `{agent} · 工具请求`；`查看命令内容`；`执行结果：{…}`；`加载中…` | `344-361` |
| 详情右 | 审查状态 / 审批裁决；`未记录审批理由`；`最终动作：{…}`；来源/申请时间/决定时间/规则快照/审批模型配置 | `365-398` |
| 操作 | 允许 / 拒绝（`已允许执行` / `已拒绝执行`） | `271-279, 756` |
| 折叠 | 查看上下文与执行结果 / 收起上下文；查看完整模型审查输入 JSON；查看会话审计片段（未发送模型） | `421-427, 250-255, 446-448` |
| 模型上下文 | 模型审查上下文 + 说明（含旧版提示）；当前待审查调用；背景 · 用户消息 / 背景 · Worker 意图摘要（旧版）；工作目录；历史调用（旧版） | `177-248` |
| 空态 | 没有符合筛选条件的审批记录 / 暂无审批记录；说明：请调整审批状态或判定来源，或清除筛选查看全部记录。/ 规则或模型作出审批决定后，记录将显示在这里。 | `885-890` |
| 错误 | 记录加载失败：… 。请点击刷新重试。/ 待审批加载失败：… | `851, 856` |
| 复制 | 已复制 / 复制失败，请手动选择内容复制 | `136-138` |
| 详情降级 | 此记录未保存审批详情快照，无法还原当时的上下文、模型初判和执行输出。 | `417` |
| 相关性告警 | 存在相同参数的并发调用，无法唯一关联工具调用；本记录不展示推测的执行结果。/ 未记录可唯一关联的工具调用 ID。 | `497-499` |
| 哈希区 | 工具调用 ID / 参数摘要 SHA-256 / 审查配置指纹 SHA-256 / 模型审查输入 SHA-256 / 结果记录时间 | `503-509` |

#### 字段与徽标

- 9 列按断点隐藏；展开行 `colSpan` 用 `matchMedia` 订阅算出可见列数（3 + 1 + 1 + 2 + 2），避免出现空列（`518-534, 550`）。
- 来源列两行：来源链接 + `agent_name || conv_agent_key`。
- 参数列是 `JSON.stringify(tool_input)` 截断的 `code`。
- 状态用局部 Badge variant：allowed→default、denied→destructive、pending→secondary、timeout→outline。

#### 交互

- 整行点击展开/收起；行首按钮单独也能展开（`583-602`）。
- 允许/拒绝带全局 `decisionLock`，防双击；乐观改行状态 + 从待处理队列移除 + `revision++` 让已打开详情重取（`741-766`）。
- 详情轮询：`pending` 或 `awaiting_result` 时每 5s 重取详情（`306-327`）。
- 筛选变更立即清空行、置 loading、递增请求序号丢弃在途响应（`730-739`）。
- 翻页/页大小：`changePageSize` 同时回第 1 页（`725-728`）。
- 来源链接：先 `api.interceptExecution` 成功再 `window.location.assign`，失败 toast「无法定位对应执行」；带修饰键时走浏览器默认新标签（`74-96`）。

#### 状态映射

审批状态不在共享域（§1.2 已说明）；执行结果 6 态 + 「未记录」「未关联执行结果」在 `332-334` 有额外覆盖逻辑。

#### 布局/样式

- 标题 `h1 text-xl font-semibold` + `ClipboardListIcon size-5`（`783-784`）。
- 两个 section 都是 `overflow-hidden rounded-xl border`，头部 `border-b px-4 py-3 font-medium text-sm`（`860-871`）。
- 表格 `table-fixed` + 固定列宽（`w-10/w-14/w-28/w-24/w-36`），长文本靠 `truncate`。
- 详情两列卡 `rounded-xl border bg-muted/20 p-4`，右列 `lg:border-l lg:pl-5`（`341, 364`）。
- `CodeBlock` 统一 `max-h-80`、`bg-muted/60`、`font-mono text-xs leading-6`、`[overflow-wrap:anywhere]`（`151`）。

**证据锚点**：`intercept-tab.tsx:5-7`；`approval-records.tsx:39-60, 102-175, 177-281, 283-516, 518-648, 650-910`。

---

### 2.9 报告 `report-tab.tsx`（90 行）

**定位**：单卡只读渲染。无轮询、无分页、无分区；只有"加载/有内容/空"三态 + 复制按钮。

#### 结构树

```
Card
├─ CardHeader（flex-row justify-between）：FileText 图标 + 「渗透测试报告（Markdown）」 [右] 复制按钮
└─ CardContent
   ├─ loading：虚线框 + 图标 + 「加载中…」
   ├─ 有内容：max-h-[60vh] overflow-auto 的灰底块 → <Markdown>
   └─ 空：虚线框 + 图标 + 「暂无报告」
```

#### 文案清单

| 位置 | 文案 | 证据 |
|---|---|---|
| 卡标题 | 渗透测试报告（Markdown） | `77` |
| 复制按钮 | 复制（复制成功后图标变 Check 1.5s） | `80-84` |
| Toast | 已复制 Markdown / 复制失败，请手动选择文本复制 | `43, 46` |
| 加载态 | 加载中… | `55` |
| 空态 | 暂无报告 | `68` |

#### 字段与徽标

无字段/徽标。Markdown 渲染器自定义了 h1-h4/p/ul/ol/strong/a/hr/blockquote/pre/code/table/th/td 的 Tailwind 样式（`markdown.tsx:9-49`），外链一律 `target="_blank" rel="noreferrer"`。

#### 交互

- 挂载时拉一次 `api.report(taskId)`，`active` 标志防卸载后 setState（`19-36`）。
- 失败静默置空 → 显示「暂无报告」，不 toast、不报错。
- 复制走 `copyText`，成功/失败都有 toast。

#### 状态映射

无。这是全组唯一没有 StatusBadge、没有轮询、没有分页的 tab。

#### 布局/样式

- 内容块 `max-h-[60vh] overflow-auto rounded-md border bg-muted/20 p-4`（`60`）。
- 三态占位框统一 `border-dashed py-16 text-sm`，图标 `size-8 opacity-40`（`53, 66`）。

**证据锚点**：`report-tab.tsx:14-90`；`markdown.tsx:9-59`。

---

## 3. 9 个 tab 共用 UI 模式

1. **统一入口签名**：9 个 tab 全部是 `"use client"` 组件，只接收 `taskId: string`（`CoverageGraphTab` 多一个 `coverageEnabled`）。任务切换靠 `page.tsx` 传新 id 或 `key={id}` 重建（`page.tsx:436`）。
2. **状态一律靠轮询/SSE，不给用户"刷新"心智**：只有覆盖图与审批有显式刷新；其余 6s~10s 静默轮询，失败保留旧值（各 tab `catch` 均为空注释）。
3. **卡片即容器**：`Card` = `rounded-xl bg-card ring-1 ring-foreground/10` + `--card-spacing: 1rem`（`ui/card.tsx:14-16`）；表格类 tab 用 `py-0` / `px-0` 把它降级为"表格外框"（assets、findings、broadcast）。
4. **标题语法统一**：`CardTitle` 常用 `flex items-center gap-2`，前面一个语义色 lucide 图标，后面可选 `text-xs font-normal text-muted-foreground` 的括号补充（如「共 N 条」「改动下一轮规划生效」「粗估，仅供参考」）。
5. **两套空态语言**：结构化空态用 `Empty`（`EmptyMedia variant="icon"` + `EmptyTitle` + `EmptyDescription`，见 retests / approvals）；轻量列表空态用一行 `text-sm text-muted-foreground`（findings / broadcast / overview 工作集）。
6. **三套分页实现并存**：`TablePagination`（审批：页大小 + `X–Y / 共 N 条` + 数字页码）；手写页脚（assets/broadcast：`N / 页` + `X–Y / total` + `‹ X/Y ›`）；纯按钮（retests：`第 X / Y 页`）；findings/report/overview 无分页。
7. **表格的三种形态**：真 `Table` + sticky 表头（assets）；真 `Table` + 可展开行（approvals，`table-fixed` + 断点隐藏列）；伪表头 div 列表（findings）或时间轴（broadcast）。只有 findings 用 `SortableHead` 的同类手写版（`findings-tab.tsx:195-212`），assets/approvals 都不排序。
8. **破坏性操作一律 AlertDialog**：`取消` + 破坏性 `AlertDialogAction`，动作进行中改文案（`移出中` / `开启中…` / `彻底删除`），并 `preventDefault` 由代码控制关闭（`assets-tab.tsx:680-704`、`sessions-tab.tsx:2172-2182`）。
9. **右侧 Sheet 是"详情/新增"的默认容器**：assets 新增（`sm:max-w-xl`）、覆盖图资产详情与折叠列表（`sm:max-w-md`，`p-0` + `border-b` 头 + `ScrollArea` + 底部操作）。
10. **Toast 文案模式**：成功用"已+动词"（已暂停/已恢复/已复制/已允许执行/已标记为「…」/已登记 N 条范围）；失败统一 `动作失败：{message}`（`新增失败：` / `移出失败：` / `发送失败：` / `更新失败：` / `加载任务资产失败：`）。
11. **来源/继承徽标是同一句话**：`来源 #{source_task_id} · 只读`（findings、coverage 引用），`来源 #{source_task_id}`（sessions Worker），`来源任务 #{id} · 只读历史`（sessions 头部），`继承`（overview 范围行）。
12. **数字与时间规范**：所有数字列 `tabular-nums`；token 用 `fmtTokens`（k/M，两处重复实现：`overview-tab.tsx:45-49`、`sessions-tab.tsx:190-194`）；字节用 `fmtBytes`（`assets-tab.tsx:113-118` 与 `transcript.tsx:557-561` 两份）；时间 `toLocaleString("zh-CN")`，播报另有相对时间。
13. **"实时"有统一视觉**：`bg-blue-500/15 text-blue-600` 小胶囊 + `size-1 animate-pulse`（sessions 列表与头部、broadcast「新」用 `bg-primary` 变体），断流时换 `WifiOffIcon + 重连中` 琥珀色（`sessions-tab.tsx:1604-1624`）。
14. **可访问性基础设施**：图标按钮几乎都带 `aria-label`（含动态上下文，如 `选择漏洞：{name}`、`将资产 {label} 移出任务`），排序用 `aria-sort`，展开用 `aria-expanded` / `aria-controls`，选中用 `aria-pressed`，表头 `aria-label` 描述表格用途。
15. **响应式断点写法一致**：列表/表格用 `hidden sm:table-cell` / `md:` / `lg:` / `xl:` 逐级加列；布局用 `grid-cols-1` → `lg:grid-cols-[a_b]`；手机端专门压高度（sessions 折叠列表、覆盖图 72vh、报告 60vh、retests 32rem）。

---

## 4. 最影响辨识度的 15 个细节

1. **顶部 10-tab 圆角分段条 + 拦截审批的琥珀角标**：`TabsList` 是 `bg-muted` 的 `rounded-lg` 分段条，`h-8`，激活项 `bg-background shadow-sm`；唯一带数字角标的是「拦截审批」，`99+` 封顶（`ui/tabs.tsx:27-28, 65-69`；`page.tsx:407-411`）。
2. **会话 tab 是"控制台"而不是"聊天"**：左 18rem 会话列表 + 右 transcript，高度用 `100svh-13rem` 算死；手机端列表可折叠成一行标题（`sessions-tab.tsx:1569-1575, 1580-1602`）。
3. **transcript 把 agent 执行压成"折叠行"**：`工具名 + 命令 + ✓/✕` 一行，展开才看 `【命令】/【输出】` 两段（`transcript.tsx:354-479`）；只有人类消息和最终答案是真气泡。
4. **Worker 意图以右对齐气泡开场**：`kind="intent"` 用 `CrosshairIcon` 代替人像，位置与用户消息完全一致，制造"任务被派给这个 Worker"的阅读感（`sessions-tab.tsx:1343-1353`；`transcript.tsx:582-633`）。
5. **审批可以内联在对话里**：琥珀色框「审批请求 `Bash` #42」+ 允许/拒绝，展开复用完整 `ApprovalDetail`（`transcript.tsx:262-347`）。
6. **页头的任务 LLM 配置链 Popover**：右上角 Brain 图标按钮显示配置名与 `+N 个备用`，耗尽时按钮变 `destructive` 并显示「配置链已耗尽」（`page.tsx:150-178`）。
7. **播报板是"日期分组的时间轴"**：左侧 HH:MM:SS + 相对时间，中间竖线 + 类型实色圆点（带 `ring-4` 挖空），右侧内容行；换日插入日期标题（`broadcast-tab.tsx:349-367, 558-565, 665-680`）。
8. **播报板的"直播位"语义**：只有第 1 页 + 最新在前才实时刷新；离开后累计未读，出现整条 `N 条新播报 · 回到最新` 按钮（`broadcast-tab.tsx:456-458, 501-510, 642-651`）。
9. **发现 tab 的"行内即可改状态"**：状态下拉按钮里直接渲染 `StatusBadge`（无边框无阴影），选中即乐观生效 + toast「已标记为「误报」」；旁边常驻「流量证据 N 条」（`findings-tab.tsx:77, 92-109, 169-180`）。
10. **复测 tab 的结论徽标语义**：`仍可复现` 用 destructive 红，`已修复`/`无法确认` 用 secondary；`#id · 时间` 与「查看会话」形成审计线索（`finding-retest-panel.tsx:129-145`）。
11. **测试资产的 6 类内嵌 tab + 每类不同列**：tab 文字后缀是计数（`根域名 12`），列集合随类型完全变化，且只有这里表头 `sticky top-0 z-10 bg-card`（`assets-tab.tsx:204, 495-501, 509-650`）。
12. **HTTP 方法/状态码的"第二套配色"**：方法 7 色实底小方块、状态码 4 档文字色，都不走 `toneClasses`（`assets-tab.tsx:49-57, 91-111`）。
13. **覆盖图的"折叠节点"是图的一部分**：折叠会生成一个真实节点 `还有 N 个服务`（24px、灰、虚线），点开是列表 Sheet + `展示更多（+20）`（`coverage-graph-tab.tsx:216-224, 397-456`）。
14. **审批表的"展开行"而不是抽屉**：整行可点，展开后 `colSpan` 内嵌两列详情；可见列数靠 `matchMedia` 精确计算，防止展开时多出空列（`approval-records.tsx:518-534, 633-641`）。
15. **总览的"任务级资产拦截 / 允许"卡**：一行里塞两个 NativeSelect + pattern + 备注 + 添加，行尾是 `Switch`；空态解释「先拦截后允许」的白名单语义（`overview-tab.tsx:1167-1317`）。

---

## 5. 摘要（5 条）

1. **结构上分三类**：单卡只读（报告）、纵向卡片流（总览）、表格/主从/图（资产、审批、复测、覆盖图、发现、播报），会话是唯一的双栏控制台。9 个 tab 共享同一个 sticky 页头与 10-tab 分段栏，只有「拦截审批」带琥珀待办角标。

2. **刷新模型统一但实现各异**：除会话（SSE + 按 session_key 分发 + 反向分页）和覆盖图（手动刷新）外，全部静默轮询（3/5/8/10s），失败一律保旧值、不打扰用户；只有审批与覆盖图给了显式刷新入口。

3. **状态语义集中在 `lib/status.ts` 的 6 个域**（task/engine/goal/intent/severity/finding），`severity` 的「严重」是唯一实心 rose 高强调；`approval` 与 `asset` **不是** StatusBadge 域——审批用 `approval-records.tsx` 内同名局部组件，资产用纯文本「已测试/未测试/范围外」与来源 Badge。

4. **交互词汇高度收敛**：破坏性操作 = AlertDialog + 进行中文案；新增/详情 = 右侧 Sheet；行内编辑 = ✓/✕ 小按钮 + Enter/Esc；所有变更都有 sonner toast（成功"已+动词"、失败"动作失败：原因"）。

5. **辨识度来自 5 个专属构件**：transcript 的折叠执行行与内联审批卡、播报板的日期时间轴与"回到最新"、资产的 6 类内嵌 tab 与 sticky 表头、覆盖图的折叠节点与图例浮层、审批表的可展开行与模型审查上下文——这五处决定"一眼认出是 ARTEX"。
