# ARTEX 前端 UI 系统 — 通用组件 / 状态徽标 / 数据刷新 逆向记录

> 读取对象：`E:\ARTEX\web`（Next.js 16 App Router · React 19 · Tailwind v4 · radix-ui · sonner · CVA）
> 方式：**纯静态只读**（未运行、未构建、未修改被读仓库任何文件）
> 路径前缀约定：下文 `web/...` 均相对 `E:\ARTEX\`；行号取自当前工作树快照
> 记录时间：2026-11-29

---

## 0. 结论速览

1. 状态语义被收敛到**单一文件** `web/src/lib/status.ts`：8 个 tone + 9 个 domain 映射表；组件层只有一个 40 行的 `StatusBadge`。
2. 页面外壳有**两套**：普通页由 `MainContent` 提供全局头部 + `p-4 md:p-6`；任务详情页是 **full-bleed**（自己 sticky 头部 + `p-4 lg:p-6`），判定靠 pathname 前缀。
3. 数据获取没有 SWR/React-Query，全是 **`useEffect` + `setInterval` 手写轮询**，靠「载荷签名比较」避免无意义重渲染；错误一律静默保留旧值（`tasks/page.tsx:451-469`）。
4. 视觉 token 极简：`--radius: 0.625rem`，一个 `rounded-xl` 卡片 + `ring-1 ring-foreground/10`，彩色一律用 Tailwind 调色板 `*-500/15` 底 + `*-600 dark:*-400` 字 + `border-*-500/20` 的**三段式**。
5. 存在几处明确的「漂亮的脏」：本地同名 `StatusBadge`、`scrollbar-*` 系列类名无定义（无效）、`intent` 域缺 `pending`、`audit`/`node` 两个 domain 无调用方——复刻时应记账而非照抄。

---

## 1. 文件地图（读取范围）

| 关注点 | 文件 | 规模 |
|---|---|---|
| 状态语义 | `web/src/lib/status.ts` | 128 行 |
| 状态徽标组件 | `web/src/components/status-badge.tsx` | 40 行 |
| 工具函数（cn / 复制 / 遮罩判定） | `web/src/lib/utils.ts` | 111 行 |
| 请求封装 | `web/src/lib/api.ts` | 1316 行 |
| 领域类型 | `web/src/lib/types.ts` | 1612 行 |
| 任务列表页 | `web/src/app/(main)/function/tasks/page.tsx` | 3417 行 |
| 任务详情页外壳 | `web/src/app/(main)/function/tasks/detail/page.tsx` | 462 行 |
| 详情 Tab | `detail/_tabs/{sessions,overview,graph,broadcast,findings,retests,assets,coverage-graph,intercept,report}-tab.tsx` | 0.2K–96K |
| 基础组件 | `components/ui/{tabs,table,card,badge,button,sheet,dialog,alert-dialog,empty,pagination,skeleton,spinner,sonner,alert,sortable-head}.tsx` | 13–199 行 |
| 复合组件 | `components/{table-pagination,copy-button}.tsx`、`components/approval-records.tsx` | 125 / 67 / 910 行 |
| 全局壳 | `app/layout.tsx`、`app/(main)/layout.tsx`、`app/(main)/_components/main-content.tsx` | 55 / 86 / 83 行 |
| token | `app/globals.css` | 284 行 |

---

## 2. 状态徽标

### 2.1 tone 词表（8 个，唯一来源）

定义于 `web/src/lib/status.ts:4-27`。`toneClasses` 是「底/字/边」三段式，`toneDot` 是纯色圆点。

| tone | toneClasses | toneDot | 语义 |
|---|---|---|---|
| `neutral` | `bg-muted text-muted-foreground border-transparent` | `bg-muted-foreground` | 中性/无效（唯一无描边的） |
| `blue` | `bg-blue-500/15 text-blue-600 dark:text-blue-400 border-blue-500/20` | `bg-blue-500` | 进行中/执行中 |
| `green` | `bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/20` | `bg-emerald-500` | 成功/完成（注意类名是 emerald，不是 green） |
| `amber` | `bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/20` | `bg-amber-500` | 等待/暂停/超时 |
| `red` | `bg-red-500/15 text-red-600 dark:text-red-400 border-red-500/20` | `bg-red-500` | 失败/高危（软红描边） |
| `rose` | `bg-rose-600 text-white border-rose-600` | `bg-white` | **严重：实心高强调**，唯一反色 tone，圆点是白色 |
| `violet` | `bg-violet-500/15 text-violet-600 dark:text-violet-400 border-violet-500/20` | `bg-violet-500` | 预算耗尽/风险接受/提示 |
| `slate` | `bg-slate-500/15 text-slate-600 dark:text-slate-400 border-slate-500/20` | `bg-slate-500` | 未开始/历史/低危 |

设计意图（源码注释，`status.ts:12`）：rose 用作「严重」，视觉权重必须明显高于「高危」的软红描边。

### 2.2 组件结构

`web/src/components/status-badge.tsx:10-36`：

- 容器类名固定为 `inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium whitespace-nowrap` + `toneClasses[tone]` + 外部 `className`（可被调用方覆盖尺寸）。
- `dot` 开启时在前置一个 `size-1.5 rounded-full` + `toneDot[tone]`（`status-badge.tsx:31`）。
- 尺寸覆盖实例：dashboard 用 `className="px-1.5 py-0 text-[10px]"` 做更小号（`app/(main)/dashboard/page.tsx:1005`）。
- 另有独立导出 `ToneDot`（`size-2`，`status-badge.tsx:38-40`），供自绘徽标复用圆点。
- 未知值兜底：`statusMeta` 回落到 `{ label: key, tone: "neutral" }`（`status.ts:126-128`）——**永不抛错、直接显示原始英文 key**。

### 2.3 domain → 值 → 中文 / tone 全量映射

#### `domain="intent"`（意图，`status.ts:34-47`）

| 值 | 中文 | tone | 备注 |
|---|---|---|---|
| `open` | 待领 | slate | |
| `running` | 执行中 | blue | |
| `paused` | 已暂停 | amber | |
| `done` | 已完成 | green | |
| `blocked` | 执行出错 | red | 模型/API/网络故障重试用尽 |
| `exhausted` | 预算耗尽 | violet | 步数/时间预算掐断 |
| `stopped` | 已停止 | slate | 历史软删除 |
| `deleted` | 已删除 | slate | 假删除，保留血缘 |

> 缺 `pending`：`SessionStatus` 有 `pending`（`types.ts:761`），但 intent 表没有；会话列表用图标而非徽标表达，见 §2.4。

#### `domain="task"`（任务，`status.ts:49-57`）

| 值 | 中文 | tone |
|---|---|---|
| `created` | 已创建 | slate |
| `queued` | 排队中 | amber |
| `running` | 运行中 | blue |
| `paused` | 已暂停 | amber |
| `done` | 已完成 | green |
| `failed` | 失败 | red |
| `timeout` | 已超时 | amber |

#### `domain="severity"`（严重度，`status.ts:59-64`）

| 值 | 中文 | tone |
|---|---|---|
| `critical` | 严重 | **rose（实心）** |
| `high` | 高危 | red |
| `medium` | 中危 | amber |
| `low` | 低危 | slate |

#### `domain="finding"`（漏洞处置，`status.ts:66-76`）

| 值 | 中文 | tone |
|---|---|---|
| `pending` | 待处理 | amber |
| `in_progress` | 处理中 | blue |
| `confirmed` | 已确认 | red |
| `resolved` | 已处理 | green |
| `fixed` | 已修复 | green |
| `false_positive` | 误报 | slate |
| `ignored` | 忽略 | neutral |
| `duplicate` | 重复 | neutral |
| `risk_accepted` | 风险接受 | violet |

> `confirmed` 用 red（「已确认漏洞」= 危险事实），与 `resolved`/`fixed` 的 green 形成语义对照，这是本设计最反直觉但最重要的一条。

#### `domain="engine"`（引擎模式，`status.ts:78-83`）

| 值 | 中文 | tone |
|---|---|---|
| `exploring` | 探索中 | blue |
| `paused` | 已暂停 | amber |
| `stalled` | 停滞 | red |
| `idle` | 空闲 | neutral |

#### `domain="goal"`（目标，`status.ts:85-89`）

| 值 | 中文 | tone |
|---|---|---|
| `open` | 进行中 | blue |
| `met` | 已达成 | green |
| `abandoned` | 已放弃 | slate |

#### `domain="audit"` / `domain="node"` / `domain="delivery"`

| domain | 映射 | 调用方 |
|---|---|---|
| `audit` | `allow`→放行/green，`block`→拦截/red（`status.ts:91-94`） | **当前树内无 JSX 调用**（疑似预留给全局审批页） |
| `node` | `observed`→观测/slate，`confirmed`→确认/green，`tombstoned`→废弃/neutral（`status.ts:96-100`） | **当前树内无调用**；播报板另建了一份 `STATE_META`（见下） |
| `delivery` | `pending`→待发送/amber，`sending`→发送中/blue，`sent`→已送达/green，`failed`→失败/red，`skipped`→已跳过/neutral（`status.ts:104-110`） | `system/notify/_components/delivery-list.tsx:90,142`，且是 `<Badge variant="outline" className={toneClasses[...]}>` 组合用法 |

`sending` 刻意用 blue 而非 amber（`status.ts:102-103` 注释）：它是「已领取、正在发」，与 pending 的等待语义必须区分。

### 2.4 不走 `status.ts` 的 5 类状态（复刻必须补的缺口）

| 类别 | 取值 → 中文 | 呈现 | 证据 |
|---|---|---|---|
| **审批** `InterceptPending.status` | pending→待审批 / allowed→已允许 / denied→已拒绝 / timeout→已超时 | 本地同名 `StatusBadge`（Badge variant：secondary / default / destructive / outline） | `components/approval-records.tsx:102-109` |
| **执行结果** `InterceptAudit.execution_status` | not_started→尚未执行 / not_executed→未执行 / awaiting_result→已允许，等待执行结果 / succeeded→执行成功 / failed→执行失败 / unknown→执行结果未知 | 纯文本标签，无徽标 | `approval-records.tsx:168-175`、`:332` |
| **会话** `SessionStatus`（8 值） | running→蓝色 `Loader2` 转圈 / paused→琥珀 `Pause` / pending→灰 `Clock` / done→绿 `CircleCheck` / stopped→琥珀 `CircleSlash` / blocked→红 `CircleX` / exhausted→紫 `ZapOff` / deleted→灰 `CircleSlash` | **图标 + 颜色**（`size-3.5`），非胶囊徽标 | `detail/_tabs/sessions-tab.tsx:168-187` |
| **归档** `TaskArchiveState`（10 值） | 等待归档/归档中/归档失败/可还原/等待还原/还原中/还原失败/等待删除/删除中/删除失败 | `Badge` variant：处理中→default、可还原→secondary、失败→destructive、其余→outline | `tasks/page.tsx:1552-1574` |
| **资产类型/来源** | app→应用、endpoint→接口、ip→IP、root_domain→根域名、service→服务、subdomain→子域名；来源 agent→Agent 发现、anchor→黑板锚点、api/company/legacy/manual/system/task | 纯文本 label 函数 | `lib/task-assets.ts:3-28` |

播报板另有一套**节点类型**视觉（chip + dot 双份类名，不复用 status.ts，源码明确说明「图是拓扑视角、播报是流水视角」）：`begin`/`task`→slate、`goal`→emerald、`intent`→blue、`fact`→amber、`finding`→rose、`hint`→violet、`digest`→**teal**（`broadcast-tab.tsx:44-93`）；`fact/finding/hint/digest` 的 state 语义见 `broadcast-tab.tsx:108-127`（如 `fact.confirmed`→已确认/green、`finding.confirmed`→已确认/**red**、`hint.active`→待采纳/violet、`digest.superseded`→已替代/slate）。

---

## 3. 页面外壳

### 3.1 三层壳

```
app/layout.tsx        html[data-*] 偏好属性 + ThemeBootScript + TooltipProvider + <Toaster/>   (L20-54)
app/(main)/layout.tsx 客户端鉴权门 → SidebarProvider(--sidebar-width: calc(var(--spacing)*68))
                      → AppSidebar + SidebarInset(min-w-0 overflow-x-hidden) → MainContent   (L62-85)
MainContent           非 full-bleed：全局 header(h-12 border-b) + <div p-4 md:p-6>              (L52-80)
```

- **full-bleed 判定**：`normalized.startsWith("/function/tasks/")`，且必须先去掉尾斜杠（静态导出 `trailingSlash` 会让列表页 pathname 变成 `/function/tasks/`，否则列表页会被误判成详情页而丢掉全局头部）——`main-content.tsx:20-32`。
- 命中 full-bleed 时**直接返回 children**（`main-content.tsx:46-48`），即详情页自己拥有头部与内边距。
- 全局 header 内容：`SidebarTrigger` + 竖分隔线 + `SearchDialog`；右侧 版本号 / `UpdateBadge` / `LayoutControls` / `ThemeSwitcher` / `AccountSwitcher`（`main-content.tsx:52-77`）。sticky 与否由 `html[data-navbar-style=sticky]` 控制（`:55`）。

### 3.2 任务详情页头部（`detail/page.tsx:353-416`）

```
<header sticky top-0 z-10 flex flex-col gap-2 border-b bg-background/95 px-4 py-2.5 backdrop-blur lg:px-6>
  ├─ 第 1 行 flex items-center gap-2
  │    SidebarTrigger(-ml-1) · 返回按钮(variant=ghost size=icon + className=size-7) · h1(min-w-0 flex-1 truncate text-sm font-semibold)
  │    · ID chip(code hidden sm:inline, rounded bg-muted px-1.5 py-0.5 font-mono text-xs)
  │    · 竖分隔线(mx-1 hidden h-4 sm:block)
  │    · <TaskLLMControl/> · <StatusBadge domain={terminal?task:engine} dot/> · 归档按钮 · 暂停/恢复按钮(size=sm)
  ├─ 第 2 行 p.truncate text-xs text-muted-foreground  → task.goal
  └─ 第 3 行 TabsList（外层 div: no-scrollbar min-w-0 overflow-x-auto，TabsList min-w-max）
     · no-scrollbar 来自 `@import "shadcn/tailwind.css"`（shadcn 包 dist 内 `@utility no-scrollbar`：
       -ms-overflow-style/scrollbar-width:none + ::-webkit-scrollbar{display:none}）——隐藏滚动条但**仍可滚动**，
       Tab 多时靠它做「无痕横滑」
```

要点：

- 标题回退：`task.name || task.description`，`title` 属性同时给出（hover 看全文）；ID 是等宽小 chip，`sm` 以上才显示。
- **状态徽标双域切换**：终态（done/failed/timeout）显示 `domain="task"`，否则显示 `domain="engine"` 的值（`detail/page.tsx:326`、`369`）——同一位置表达「任务生命周期」与「引擎此刻在干什么」。
- **LLM 控制**（`TaskLLMControl`，`detail/page.tsx:73-203`）：触发按钮 `size=sm`，耗尽时 `variant="destructive"` 否则 `outline`，内含 Brain 图标 + 名称（`hidden max-w-36 truncate lg:inline`）+ 备用量 `+N`（`xl:inline`）；弹出层 `PopoverContent` 宽 `w-[min(28rem,calc(100vw-2rem))]`，内含 `Alert variant="destructive"` + 配置链编辑器 + 右下「关闭/保存」。
  - 终态仍允许改链（源码注释：任务结束后主 Agent 对话仍走这条链）。
  - 文案随状态变化：「保存」/「保存并重置」（耗尽）/「保存中」（`detail/page.tsx:104-106`）。
- **暂停/恢复按钮**三态（`detail/page.tsx:326-338`）：终态→`secondary` + Check + 「已完成/已结束」且 disabled；暂停中→`default` + Play + 「恢复」；否则→`outline` + Pause + 「暂停」。
- **归档按钮**（`detail/page.tsx:339-394`）：`size="icon-sm" variant="ghost"`，不可归档时**不 disabled 而是包 Tooltip 说明原因**（`archiveDisabledReason`），图标在归档中换成 `Spinner`。
- **Tab 角标**：拦截审批 tab 有待审时挂 `h-4 min-w-[16px] rounded-full bg-amber-500 px-1 text-[10px] font-semibold text-white`，超过 99 显示 `99+`（`detail/page.tsx:407-411`）。

### 3.3 Tabs（`components/ui/tabs.tsx`）

- Root：`group/tabs flex gap-2 data-horizontal:flex-col`（`:18-21`）。
- List：`rounded-lg p-[3px]`，横向固定 `h-8`，`bg-muted`（`variant="default"`）/ 透明（`variant="line"`），`data-[variant=line]:rounded-none`（`:27-40`）。
- Trigger：`h-[calc(100%-1px)] rounded-md px-1.5 py-0.5 text-sm font-medium text-foreground/60`，激活态 `data-active:bg-background data-active:text-foreground` + `shadow-sm`（variant=default 时）；line 变体下激活靠 2px 下划线伪元素（`:66-69`）。
- Content：`flex-1 text-sm outline-none`（`:84`）；详情页统一加 `className="mt-0"` 去掉默认上边距（`detail/page.tsx:420-449`）。

### 3.4 内容区与响应式

| 区域 | 类名 | 证据 |
|---|---|---|
| 详情 Tab 内容 | `flex-1 p-4 lg:p-6` | `detail/page.tsx:419` |
| 普通页内容 | `p-4 md:p-6`（`has-data-[content-padding=false]:p-0` 可关） | `main-content.tsx:78` |
| 列表页 TabsList 外边距 | `mx-4 lg:mx-6` | `tasks/page.tsx:782` |
| 列表工具条/表头单元格 | 统一用 `**:data-[slot='table-cell']:px-4`、`**:data-[slot='table-head']:px-4` 覆盖组件默认 `p-2` | `tasks/page.tsx:924` |
| 列表卡片内容 | `CardContent className="flex flex-col gap-4 px-0 pt-6"`（卡片自身提供左右 padding 由内层 `px-4 lg:px-6` 接管） | `tasks/page.tsx:788`、`:789` |
| 响应式断点用法 | `sm`（搜索框宽度、ID chip、分隔线）、`lg`（页边距、LLM 名称）、`xl`（备用数）、`md`（时间列显隐） | 上列各处 |

文档流：`SidebarInset` 只禁 `overflow-x`，纵向滚动交给文档；因此详情页 `sticky top-0` 相对视口生效。

---

## 4. 通用模式

### 4.1 Card 标题结构

`components/ui/card.tsx`：

- 卡片：`flex flex-col gap-(--card-spacing) overflow-hidden rounded-xl bg-card py-(--card-spacing) text-sm ring-1 ring-foreground/10`，`--card-spacing: --spacing(4)`，`size="sm"` 时 3（`:14-16`）。**没有 `border`，一律 `ring`**。
- Header：`grid auto-rows-min items-start gap-1 px-(--card-spacing)`，带 `card-action` 时 `grid-cols-[1fr_auto]`，带 description 时 `grid-rows-[auto_auto]`（`:28`）。
- Title：`font-heading text-base leading-snug font-medium`（`sm` 时 `text-sm`）（`:41`）。
- Action：`col-start-2 row-span-2 row-start-1 justify-self-end`（`:64`）。
- Footer：`flex items-center rounded-b-xl border-t bg-muted/50 p-(--card-spacing)`（`:87`）。
- Content：仅 `px-(--card-spacing)`（`:76`）——所以「去 padding」的写法是 `CardContent className="px-0"` 再在内部子块加 `px-4`。

实际惯用写法（三种）：

1. **标题行 + 右侧动作**：`<CardHeader className="flex-row items-center justify-between">` + `CardTitle className="flex items-center gap-2 text-sm"`（`report-tab.tsx:75-78`）。
2. **标题内嵌灰注**：`<CardTitle className="flex items-center gap-2 text-base">标题 <span className="text-muted-foreground text-xs font-normal">（说明）</span></CardTitle>`（`overview-tab.tsx:457-462` 等多处）。
3. **统计卡**：`CardDescription` 放「图标 + 标签」，`CardTitle className="text-2xl tabular-nums"` 放大数字，`CardContent` 放 `text-xs text-muted-foreground` 副文案（`overview-tab.tsx:82-104`）；副文案 `CardHeader className="pb-0"`。

### 4.2 表格

- 容器：`components/ui/table.tsx:9-12` 自带 `relative w-full overflow-x-auto` 包裹（因此 `sticky thead` 只有在**外层另有滚动容器**时才有意义）。
- 表头单元格：`h-10 px-2 text-left font-medium whitespace-nowrap`（`:73`）；单元格：`p-2 align-middle whitespace-nowrap`（`:86`）。
- 行：`border-b transition-colors hover:bg-muted/50 has-aria-expanded:bg-muted/50 data-[state=selected]:bg-muted`（`:60`）。
- **列表页的 sticky 操作列**（关键观感）：`sticky right-0 z-10 bg-card text-right shadow-[-1px_0_0_0_hsl(var(--border))]`，行内版再叠 `group-hover:bg-muted/50` 保证悬停底色不破（`tasks/page.tsx:974-976`、`:1283`）。12 列横向溢出时右侧操作始终可见。
- **sticky 表头**：资产页在内部滚动容器内用 `<TableHeader className="sticky top-0 z-10 bg-card">`（`assets-tab.tsx:204`），滚动容器是 `CardContent className="... min-h-0 flex-1 overflow-auto p-0"`（`:202`）。
- **首行上边框**：表头常加 `[&_tr]:border-t` 让表格顶部有分隔（`tasks/page.tsx:925`）。
- **排序表头**：`SortableTaskHead`（`tasks/page.tsx:1027-1067`）与通用 `ui/sortable-head.tsx` 两份同构实现——`<button>` 占满单元格，`group/sort` 悬停时图标从 `opacity-40` 变 100，激活态换 `ArrowUp/DownIcon`，并带 `aria-sort` 与中文 `aria-label`（「按X倒序排序」/「X当前正序，点击切换排序方向」）。
- **行内数字列**：一律 `text-xs tabular-nums`，空值用 `<span className="text-muted-foreground">—</span>` 而非 `0`（`tasks/page.tsx:1214-1262`）。
- **严重度分段数字**：`严/高/中/低` 四个数字各带上色（`text-rose-600 dark:text-rose-400` / red / amber / slate），为 0 时回落 muted（`tasks/page.tsx:1226-1239`）。

### 4.3 分页

- 复合组件 `components/table-pagination.tsx`：
  - 左：`Select`（`h-7 w-16`）选 10/20/50 + 「条/页」+ `{from}–{to} / 共 {total} 条`（`tabular-nums`），total=0 时显示「共 0 条」（`:52-75`）。
  - 右：`Pagination`（`mx-0 w-auto justify-end`），7 窗省略号算法（`:21-31`），当前页 `outline` 其余 `ghost`，全部 `size="icon-sm"`，带 `aria-current="page"`（`:91-108`）。
  - 外层 `border-t px-4 py-2 lg:px-6`（`:53`）。
  - 越界自愈：`page !== safePage` 时回调纠正（`:48-50`）。
- 轻量分页（卡片内，如复测/资产）：`CardFooter` 里 `‹ 第 N / M 页 ›`，按钮 `variant="outline" size="icon-sm"`（`retests-tab.tsx:118-142`；`assets-tab.tsx:214-233` 另有 size 选择器）。

### 4.4 空态 / 加载态

三种写法并存，复刻时按场景选：

| 场景 | 写法 | 证据 |
|---|---|---|
| 通用空态（有标题+说明） | `Empty` / `EmptyHeader` / `EmptyTitle` / `EmptyDescription`（`rounded-xl border-dashed p-6 text-center`） | `ui/empty.tsx:5-16`；用例 `tasks/page.tsx:1861-1866`、`retests-tab.tsx:110-115` |
| 列表页空态（更轻，一句话） | `mx-4 flex items-center justify-center rounded-lg border border-dashed py-20 text-sm lg:mx-6` | `tasks/page.tsx:916-922`（分「暂无任务」和「没有匹配的任务」两级） |
| 详情 tab 空态 | `py-10 text-center text-sm text-muted-foreground`，或报告页「图标 + 文案」`border border-dashed py-16` | `broadcast-tab.tsx:661-663`、`findings-tab.tsx:218`、`report-tab.tsx:53-70` |
| 加载 | `Spinner`（`Loader2Icon animate-spin size-4`）居中 / `Skeleton`（`animate-pulse rounded-md bg-muted`） | `tasks/page.tsx:1857-1859`、`broadcast-tab.tsx:655-658`（4 条 `h-12`）、`retests-tab.tsx:90`（`h-24 w-full`） |
| 加载失败 | `Alert variant="destructive"` + `AlertDescription`「加载X失败：{msg}」+ 重试按钮 | `retests-tab.tsx:73-82`、`approval-records.tsx:854-857` |

### 4.5 Sheet（右侧抽屉）

组件（`ui/sheet.tsx`）：`side="right"` 时 `inset-y-0 right-0 h-full w-3/4 border-l`，`sm:max-w-sm`（`:65`）；`bg-popover` + `shadow-lg` + 200ms 滑动；头部 `flex flex-col gap-0.5 p-4`（`:93`）；底部 `mt-auto flex flex-col gap-2 p-4`（`:103`）；默认右上角关闭按钮 `absolute top-3 right-3`（`:71-83`）。

项目覆盖写法（新建任务，`tasks/page.tsx:3196-3413`）：

- 宽度：`w-full! max-w-none! gap-0 p-0 sm:w-[45vw]! sm:max-w-[45vw]!`（**45vw 宽**，窄屏退化全宽；`!` 覆盖 sm:max-w-sm）。
- 三段式：`SheetHeader className="border-b p-6"`（标题+描述）→ `div.flex-1.overflow-y-auto.p-6`（字段区，内部 `grid gap-5`）→ `SheetFooter className="flex-row justify-end gap-2 border-t p-4"`（取消 + 主操作）。
- 主操作按钮带 `Spinner data-icon="inline-start"`，文案随态变「创建中/创建」（`:3409-3412`）。
- 长表单把高级项收进 `Collapsible`（`:3334-3401`），触发器是 `border-t pt-4 text-sm font-medium` + 旋转箭头 + 右侧灰注。
- **portal 容器**：抽屉内的 Select/Combobox 必须 `portalContainer={sheetContentRef}`，否则弹层跑出抽屉（`:3294`、`:3239`、`:3328`）。
- 拖拽草稿/校验：`draftIdRef` 保存上传草稿；校验失败 `toast.error("请填写描述与目标")`（`:3132-3135`）。

### 4.6 Dialog / AlertDialog

- Dialog（`ui/dialog.tsx`）：居中固定 `max-w-[calc(100%-2rem)] sm:max-w-sm`、`max-h-[90dvh] overflow-y-auto rounded-xl bg-popover p-4 ring-1 ring-foreground/10`（`:76-78`）；Footer 是 `-mx-4 -mb-4 ... border-t bg-muted/50 p-4 sm:flex-row sm:justify-end`（`:123`）。
- **遮罩关闭的特殊契约**（`ui/dialog.tsx:70-75` + `lib/utils.ts:18-46`）：只有「点到遮罩本身 且 按下瞬间没有 Radix 弹层开着」才允许关闭。原因写在 utils 注释里：Select 与 Dialog 两个 DismissableLayer 会同时消费同一次 pointerdown，Select 先关且同步 flush，导致在 `onInteractOutside` 里检测弹层状态天然不可靠 → 改在 **capture 阶段**记录。
- AlertDialog（`ui/alert-dialog.tsx`）：`rounded-xl bg-popover p-4 ring-1 ring-foreground/10`，`max-w-xs sm:max-w-sm`；Header 在 `sm` 及以上左对齐（`:78`）；Footer `-mx-4 -mb-4 border-t bg-muted/50 p-4`（`:94`）；`AlertDialogAction`/`Cancel` 直接接受 `variant`/`size`（`:150-184`）。

二次确认的现实写法（4 条硬约定）：

1. 标题带对象标识：`确认删除任务 #{task.id}？`（`tasks/page.tsx:2177`）、`归档任务 #{task.id}？`（`detail/page.tsx:375`）。
2. 描述必须说**后果与可逆性**：「…压缩到冷存储。归档完成后可在任务列表的"已归档"页还原。」（`detail/page.tsx:376-379`）；批量时用复数标题「归档 N 个任务」（`tasks/page.tsx:1492`）。
3. 危险动作 `AlertDialogAction variant="destructive"`（`tasks/page.tsx:2197`）。
4. **Action 内 `event.preventDefault()` 手动控制关闭**，pending 期间禁用 Cancel/Action 并显示 Spinner，避免请求中被关掉（`tasks/page.tsx:2196-2206`、`archiveConfirm` `:1499-1514`）。打开时重置选项（`:2152-2156`）。
5. 不可执行的入口不用 disabled，而是 `Tooltip` 包一个 `span.inline-flex` + disabled 按钮（`detail/page.tsx:388-394`、`tasks/page.tsx:1528-1537`）——保证 hover 能看到原因。

### 4.7 Toast（sonner）

- 全局只有一个 `<Toaster />`，挂在 root layout（`app/layout.tsx:49`）；主题跟随 `next-themes`，图标自定义（success=CircleCheck / info=Info / warning=TriangleAlert / error=OctagonX / loading=Loader2 spin），CSS 变量把背景接到 `--popover`（`ui/sonner.tsx:7-47`）。**没有 shadcn 的 `ui/toast`，只有 sonner**。
- 全仓调用统计：`toast.success` 136 次、`toast.error` 216 次、`toast.info` 2 次 → **错误优先**的设计。
- 文案模板（复刻直接照抄这几条）：
  - 失败：`动词失败：${(error as Error).message}`（如 `更新失败：…`、`创建失败：…`、`归档失败：…`、`保存失败：…`、`修改分类失败：…`、`重试失败：…`）。
  - 成功短句：`任务已创建` / `已暂停探索` / `已恢复探索` / `LLM 配置已更新` / `已复制` / `已复制 Markdown`。
  - 成功带数量：`已将 ${n} 个任务移动到「${name}」`（`tasks/page.tsx:760`）、`已将 ${n} 个任务加入还原队列`（`:1743`）。
  - 部分成功：成功与失败**各发一条**，失败条只列前 3 个 ID 再补「等」（`tasks/page.tsx:759-769`）。
  - 状态变更回显：`已标记为「${statusMeta("finding", next).label}」`（`findings-tab.tsx:175`）——文案与徽标共用同一个 label 源。
  - `toast.info` 仅用于 LLM 链切换事件，并带稳定 `id` 去重（`detail/page.tsx:132-134`）。

### 4.8 复制按钮

- 底层 `copyText`（`lib/utils.ts:51-75`）：优先 `navigator.clipboard`（需 `window.isSecureContext`），失败降级到隐藏 `textarea` + `execCommand("copy")` —— 因为通过 IP+HTTP 访问时 clipboard 为 undefined。
- 复合组件 `components/copy-button.tsx`：默认 `size="sm" variant="outline"`，文案「复制」，成功后图标切 `CheckIcon` + toast + 1500ms 复位，无文本时禁用，失败提示「复制失败，请手动选择文本复制」。
- 详情报文页/审批页各自内联了等价实现（`report-tab.tsx:38-48`、`approval-records.tsx:132-140`），图标变体 `size="icon-xs"` + `aria-label="复制${label}"`。

### 4.9 时间 / 数字格式

| 形态 | 实现 | 证据 |
|---|---|---|
| 绝对日期时间 | `fmtDateTime(unix)`：`MM-DD HH:mm`，两位补零；`archiveDate` 用 `toLocaleString()` | `tasks/page.tsx:224-229`、`:1594-1599` |
| 时长（任务） | `fmtDuration(sec)` → `Nd Nh Nm Ns` 组合 | `tasks/page.tsx:175-189` |
| 时长（会话） | `s/ mXXs / hXXm` | `sessions-tab.tsx:227-234` |
| **相对时间** | `刚刚` / `N 分钟前` / `N 小时前` / `N 天前`（60/3600/86400 三档） | `broadcast-tab.tsx:170-177` |
| 播报日期分组 | `Intl.DateTimeFormat("zh-CN", { month:"long", day:"numeric", weekday:"short" })` | `broadcast-tab.tsx:179` |
| 时间戳列 | `text-muted-foreground text-right text-xs whitespace-nowrap tabular-nums` | `tasks/page.tsx:1249-1251` |
| Token | `fmtTokens`：`1.2k` / `2M`（≥10M 去小数） | `sessions-tab.tsx:190-194`；列表页 `入/缓/出` 三段 | `tasks/page.tsx:1271-1278` |
| 字节 | `fmtBytes` / `formatArchiveBytes`：B/KB/MB/GB（1 位小数），≤0 显示 `—` | `tasks/page.tsx:140-146`、`:1576-1582` |
| 全角标点 | 中文界面统一用 `「」`、`·` 分隔、`…` 省略 | 多处 |

---

## 5. 数据获取与刷新

### 5.1 请求封装（`lib/api.ts`）

```
http<T>(path, init)                        // 唯一出口，路径前缀 /api（next rewrite 到 Go 后端）
  ├─ MOCK 开关 → mockHandle(...)            // demo 模式短路
  ├─ token 来自 localStorage["artex_token"]
  ├─ 401 → 清 localStorage + 清 cookie + location.href="/login" + throw "未授权"
  ├─ !ok → 优先取 body.error 文案，否则 "METHOD path: status"
  ├─ 204 → undefined
  └─ 返回 r.json()
```

- 取 token：`getToken()`（`api.ts:109-112`）；错误体解析与兜底在 `:133-145`。
- 动词简写 `get/post/put/patch/del`（`:200-208`），**body 一定 JSON.stringify** 且仅在有 body 时设 `Content-Type`（`:120`）。
- 归一化：`arr()` 把 Go 的 `null` slice 变 `[]`（`:211`）；`tq()` 生成 `?task=` / `&task=`（`:212`）。
- 单一源序列化：发现页筛选只在一处拼 query（`findingFilterParams`，`:216-226`），列表/分组/资产树/导出共用。
- SSE 地址另建 `sseUrl`（`:189-198`）：生产同源（能过反代），**dev 直连 :8787**（`/api` rewrite 会缓冲流导致 EventSource 收不到帧），token 以 query 传递；可用 `NEXT_PUBLIC_SSE_BASE` 覆盖。
- 取文本（报告）绕过 http：`api.report` 直接 fetch + `r.text()`（`:866-874`）。
- 无统一重试/超时/取消策略；`signal` 只在少数接口透传（如 `chatMentions`）。

### 5.2 轮询间隔总表

| 位置 | 间隔 | 方式 |
|---|---|---|
| 任务列表 | **10s**（`POLL_MS`） | `setInterval(load)`，载荷签名相同则跳过 `setState`（`tasks/page.tsx:164`、`:451-488`） |
| 列表「运行时长」 | 1s | **仅当存在 running 任务**才起 tick，否则不起（`:518-526`）；行 props 只给 running 行传 `nowSec`（`:986`） |
| 已归档面板 | **2s** | 归档/还原/删除是后台队列，需要快轮询（`:1695`） |
| 详情页任务本体 | **5s** | `api.task(id)` + `api.stats(id)`，stats 失败不影响 task（`detail/page.tsx:243-276`） |
| 详情页待审计数 | **5s** | `api.interceptTask(id)` 过滤 `status==="pending"` 计数（`:224-241`） |
| 总览 tab | **3s** | 一次 tick 内并发 load + loadTokens + loadGoals + loadConstraints（`overview-tab.tsx:403-408`） |
| 会话 tab | 2s / 5s / 10s 三档 | 历史页 5s、SSE 补偿 2s、会话列表 10s；另有 1.5s tick 只驱动耗时显示（`sessions-tab.tsx:797,820,839,858,868`） |
| 播报板 | **8s**（`POLL_MS`）+ 30s 时间 tick | `broadcast-tab.tsx:38,462,522` |
| 发现 tab（任务内） | **3s** | `findings-tab.tsx:162` |
| 探索链路图 | **20s** | 并对 `[id,type,state,priority,payload]` 签名去重，避免拖拽被打断（`graph-tab.tsx:13-45`） |
| 任务资产 | **10s** | `assets-tab.tsx:418` |
| 复测 tab | 3s（**串行自调度**：`finally` 里 `setTimeout`） | 避免请求叠罗汉（`retests-tab.tsx:36-65`） |
| 审批组件 | 5s | `approval-records.tsx:718` |
| dashboard | 5s / 5s / 15s 三档 | `dashboard/page.tsx:175,214,250` |
| LLM 页 | 10s | `system/llm/page.tsx:122` |
| 侧栏角标 | 5s | `_components/sidebar/nav-main.tsx:177` |

**按需（不轮询）**：报告 tab（进 tab 拉一次，`report-tab.tsx:19-36`）、图 tab 之外的静态数据、Sheet/Dialog 打开时才加载（并发设置 `tasks/page.tsx:1076-1089`）。

### 5.3 三条刷新纪律

1. **Tab 轮询随挂载启停**：`TabsContent` 未使用 `forceMount`（`detail/page.tsx:420-449`），非激活 tab 不挂载 → 其 `useEffect` 的 interval 随切换销毁。等价于「只在看的那个 tab 上轮询」。
2. **载荷签名去重**：`JSON.stringify(next)` 与 `lastRef.current` 比较，相同则直接 return（`tasks/page.tsx:461-464`）；本地乐观更新后要**手动回写签名**，否则下一轮轮询会被判为「变化」而抖动（`:496-508` 的 `applyTaskCategoryMove` 里 `lastRef.current = JSON.stringify(next)`）。
3. **失败静默**：轮询 catch 一律只留注释（"Polling is best-effort; the next interval retries automatically." / "Keep the last rendered task state during a transient poll failure."），绝不 toast、绝不清空已渲染数据。只有**用户主动操作**的失败才 toast.error。竞态用 `alive`/`cancelled`/`disposed` 布尔或 `inFlight` ref 守卫（`detail/page.tsx:225,243-249`）。

### 5.4 手动刷新触发

- 列表：`refreshCategoriesAndTasks()` 先 `lastRef.current = ""` 强制下一轮生效，再并发拉分类与任务（`tasks/page.tsx:490-494`）；所有写操作（新建/删除/归档/移动分类）完成后调它。
- 详情：`onUpdated={load}` 把「刷新函数」当回调下传给 LLM 控制（`detail/page.tsx:368`）。
- 复测 tab：`refreshVersion` 计数器触发 effect 重跑（`retests-tab.tsx:31-32,59`）。
- 图 tab：换任务时清签名强制刷新（`graph-tab.tsx:19`）。

---

## 6. 设计 token

### 6.1 颜色

- 语义色全部走 CSS 变量 → Tailwind 映射（`globals.css:20-50`）：`background/foreground/card/popover/primary/secondary/muted/accent/destructive/border/input/ring/chart-1..5/sidebar-*`。黑白为主色（`--primary: oklch(0.205 0 0)`，`--muted-foreground: oklch(0.556 0 0)`），暗色是 `oklch(0.145 0 0)` 底 + 透明度描边（`--border: oklch(1 0 0 / 10%)`）。
- **业务彩色一律用 Tailwind 调色板原色**（不进 token）：`rose / red / amber / emerald / blue / violet / slate`，且固定三段式 `bg-*-500/15` + `text-*-600 dark:text-*-400` + `border-*-500/20`。只有 two exceptions：`rose` 实心（critical）、`teal` 出现在播报 digest chip。
- 卡片描边不用 `border` 而用 `ring-1 ring-foreground/10`（`card.tsx:15`、`dialog.tsx:77`、`alert-dialog.tsx:61`）——暗色下自动变成极淡白边。

### 6.2 圆角

`--radius: 0.625rem`（10px）派生（`globals.css:58`、`:13-19`）：

| 类 | 计算 | 用在哪 |
|---|---|---|
| `rounded-md` | 8px | StatusBadge、TabsTrigger、小 chip、Skeleton |
| `rounded-lg` | 10px | Button、TabsList、Alert、输入类 |
| `rounded-xl` | 14px | Card、Dialog、AlertDialog、Sheet 内容、空态虚线框 |
| `rounded-4xl` | 26px | `Badge`（胶囊） |
| `rounded-full` | — | 计数气泡、圆点、头像 |

### 6.3 字号 / 字重 / 字体

| 用途 | 类名 |
|---|---|
| 页面标题（详情 h1） | `text-sm font-semibold`（不是大标题！） |
| Card 标题 | `font-heading text-base font-medium`（`font-heading` = `--font-sans`，`globals.css:51`） |
| 正文/表格 | `text-sm`；密集数据列 `text-xs` |
| 超小 | `text-[10px]`（Tab 气泡、dashboard 小徽标） |
| 数字对齐 | `tabular-nums`（时间、Token、计数、百分比） |
| 等宽 | `font-mono text-xs`（ID chip、URL、资产名） |
| 说明文字 | `text-xs text-muted-foreground` / `text-muted-foreground` |

### 6.4 间距节奏

- 卡片内边距：`--card-spacing` = 16px（sm 卡 12px），由 Card 自身 `py` + Header/Content/Footer 的 `px` 共同构成。
- 页面/区块：`p-4 lg:p-6`（详情内容）、`px-4 lg:px-6`（列表工具条、分页）、`p-6`（Sheet 三段）。
- 元素组：`gap-4`（区块间）、`gap-2`/`gap-1.5`（行内）、`gap-1`（图标与文字）、`gap-0.5`（表头/图标微距）。
- 控件高度：`h-8`（Button default、TabsList）、`h-7`（Button sm、Select sm、分页按钮）、`h-10`（表头）、`size-7/8/9`（icon 按钮）、`h-12`（全局 header）。

### 6.5 样式层入口

`app/globals.css` 依次 `@import` 四层（`globals.css:1-8`）：`tailwindcss` → `tw-animate-css`（`data-open/closed` 的 animate-in/out 全来自它）→ `shadcn/tailwind.css`（提供 `no-scrollbar`、`scroll-fade-*`、`shimmer*` 等 `@utility`）→ 三套主题预设 `styles/presets/{brutalist,soft-pop,tangerine}.css`。暗色是 `@custom-variant dark (&:is(.dark *))`（`:10`），非 `prefers-color-scheme`；`data-theme-preset` 非 default 时会改写 shadow 变量（`:145-175`），字体由 `html[data-font=...]` 切换 `--font-sans`（`:177-231`）。**复刻只需 tailwindcss + tw-animate-css 两层就能还原默认观感。**

---

## 7. 页面骨架伪结构

### 7.1 任务列表 `/function/tasks`

```
MainContent（非 full-bleed → 全局 header h-12 + p-4 md:p-6）
└ Tabs(gap-4, 受控 activeTab=current|archived)
  ├ TabsList(mx-4 lg:mx-6) → 当前任务 / 已归档
  ├ TabsContent=current
  │ └ Card
  │   └ CardContent(flex flex-col gap-4 px-0 pt-6)
  │     ├ 工具条(px-4 lg:px-6, flex flex-wrap gap-2)
  │     │  搜索框(相对定位 SearchIcon 左内嵌 + 右侧 XIcon 清除, w-full sm:max-w-xs)
  │     │  状态 Select(w-36) · 分类 Select(w-40) · 计数 {filtered}/{total} 条
  │     │  [选中态] 已选 N 个 · 取消选择 · 暂停 n · 继续 n · 归档 n · 移动分类 · 批量删除
  │     │  并发设置(Dialog, 触发器 `ml-auto` 推到右端) · 分类管理(Sheet) · 新建任务(Sheet, 触发器 `size=sm` + PlusIcon)
  │     ├ 空态：tasks==0 → 「暂无任务，点击右上角「新建任务」开始。」
  │     │         filtered==0 → 「没有匹配的任务。」（均为 dashed 圆角框 py-20）
  │     ├ Table(**data-slot 覆盖 px-4)
  │     │  thead: 复选·ID·名称·描述·目标·状态·目标进度·漏洞(严/高/中/低)·运行中 Worker·创建时间·运行时长·Token·操作(sticky right)
  │     │  tbody: TaskRow(memo) × pageSize
  │     └ TablePagination(条/页 · 区间 · 页码窗)
  └ TabsContent=archived
    └ TaskArchivesPanel(Card + 工具条 + Table + 进度条 + Empty + 2s 轮询)
```

### 7.2 任务详情 `/function/tasks/detail?id=<id>`（full-bleed）

```
Tabs(value=tab, className="flex flex-1 flex-col gap-0")
├ header(sticky top-0 z-10 border-b bg-background/95 backdrop-blur px-4 py-2.5 lg:px-6)
│  ├ 行1: SidebarTrigger · ←返回 · h1(name||description) · ID chip · ┃ · LLM控制(Popover) · StatusBadge(task|engine)
│  │      · 归档(AlertDialog|Tooltip) · 暂停/恢复
│  ├ 行2: p.goal (truncate text-xs muted)
│  └ 行3: div(overflow-x-auto) > TabsList(h-8, min-w-max) > TabsTrigger ×10（拦截审批带 amber 计数气泡）
└ div(flex-1 p-4 lg:p-6)
   └ TabsContent(value=…, mt-0) → 各 Tab 组件（挂载即开始轮询，卸载即停）
```

Tab 清单与数据源（`detail/page.tsx:53-64`，顺序即视觉顺序）：
`会话(sessions)` → `总览(overview)` → `探索链路(graph)` → `播报板(broadcast)` → `发现(findings)` → `复测(retests)` → `测试资产(assets)` → `资产覆盖图(coverage)` → `拦截审批(intercept)` → `报告(report)`；默认 `sessions`。

### 7.3 单个 Tab 的典型骨架

```
<div className="flex flex-col gap-4">          或  <Card>
  [可选] Alert(destructive) 错误条 + 重试
  [可选] 双栏 grid gap-4 lg:grid-cols-[minmax(16rem,22rem)_minmax(0,1fr)]
  Card > CardHeader(Title+Description) / CardContent(flex flex-col gap-3) / CardFooter(分页或汇总)
```

---

## 8. 已知不一致 / 复刻要避开的坑

| # | 现象 | 证据 | 复刻建议 |
|---|---|---|---|
| 1 | **同名组件**：`approval-records.tsx` 内定义本地 `StatusBadge`，与 `@/components/status-badge` 同名不同义 | `approval-records.tsx:102` | 改名 `ApprovalStatusBadge`，或把审批域并入统一 status 表 |
| 2 | `scrollbar-thin`、`scrollbar-track-transparent`、`scrollbar-none`、`scrollbar-thumb-transparent`、`scrollbar-gutter-stable` 在项目 CSS 与 `shadcn/tailwind.css` 中**均无定义**（也无 `tailwind-scrollbar` 依赖）→ 无效类，只为「意图可读」而存在。**但 `no-scrollbar` 是真实存在的**（shadcn dist `@utility`） | `assets-tab.tsx:202`、`ui/message-scroller.tsx:45`、`ui/attachment.tsx:186`；`globals.css`（无）、`node_modules/shadcn/dist/tailwind.css`（仅 `no-scrollbar`） | 只移植 `no-scrollbar`；其余滚动条定制需自己加 `@utility`，否则不要写进类名 |
| 2b | shadcn CSS 层还额外提供 `scroll-fade-*`、`shimmer*` 等 `@utility`，项目已用 `scroll-fade-x/b` + `shimmer` | `ui/attachment.tsx:103,186`、`ui/message-scroller.tsx:45` | 需要「边缘渐隐」或「载入微光」时可直接复用，无需自写 |
| 3 | `intent` 域缺 `pending`，而 `SessionStatus` 有 | `status.ts:34-47` vs `types.ts:761` | 补 `pending → 待领取/slate` |
| 4 | `audit`、`node` 两个 domain 无任何调用方 | `status.ts:91-100`；全仓检索 `domain="audit"` / `domain="node"` / `statusMeta("audit"` 均零命中 | 可先不实现，或延后补 |
| 5 | 两份「可排序表头」实现（页面内 `SortableTaskHead` 与 `ui/sortable-head`） | `tasks/page.tsx:1027`、`ui/sortable-head.tsx:14` | 只保留通用版 |
| 6 | 复制逻辑三处重复（`copyText` 复合组件、report tab、approval CodeBlock） | 见 §4.8 | 统一走 `CopyButton` |
| 7 | ③ 种空态写法并存 | 见 §4.4 | 定一种主用法 |
| 8 | 任务列表页没有页面级 `<h1>`（依赖全局 header） | `tasks/page.tsx:780-786` | full-bleed 页必须有自带标题，普通页不要重复 h1 |

---

## 9. 复刻观感必须实现的 12 个组件 / 约定

| # | 组件/约定 | 不可省的细节 |
|---|---|---|
| 1 | **`status.ts` 单一语义源** | 8 tone（含 rose 实心）+ 9 域映射 + 未知值兜底为「原样 key + neutral」 |
| 2 | **`StatusBadge`** | `rounded-md border px-2 py-0.5 text-xs font-medium whitespace-nowrap` + `gap-1.5` + 可选 `size-1.5` 圆点；允许外部 className 覆盖尺寸 |
| 3 | **full-bleed 详情头部** | `sticky top-0 z-10 border-b bg-background/95 backdrop-blur px-4 py-2.5 lg:px-6`；三行（标题行 / goal 行 / Tabs 行）；`h1` 只有 `text-sm font-semibold` |
| 4 | **Tabs** | List `h-8 rounded-lg bg-muted p-[3px]`；激活项 `bg-background shadow-sm` 白底浮起；计数用 amber 胶囊气泡 |
| 5 | **Card** | `rounded-xl ring-1 ring-foreground/10`（不是 border）+ `gap-4` 内部节奏 + `font-heading text-base font-medium` 标题 |
| 6 | **数据表** | `data-slot` 覆盖出 `px-4`；行 `hover:bg-muted/50`；`text-xs tabular-nums` 数字列；空值 `—` |
| 7 | **右侧 sticky 操作列** | `sticky right-0 z-10 bg-card shadow-[-1px_0_0_0_hsl(var(--border))]` + 行 hover 同步底色 |
| 8 | **`TablePagination`** | 左「条/页 + 区间/总数」右「7 窗页码」；当前页 outline、其余 ghost、`size-icon-sm` |
| 9 | **空态三态** | 加载 `Spinner`/`Skeleton` → 空 `Empty`（或 dashed 一句话）→ 数据；失败用 `Alert variant="destructive"` + 重试 |
| 10 | **Sheet 抽屉** | 右侧 45vw（`sm:w-[45vw]!`）、header/footer 固定 + 中段 `flex-1 overflow-y-auto p-6`、footer `border-t p-4` 右对齐、弹层必须 portal 到抽屉内 |
| 11 | **AlertDialog 二次确认** | 标题带 `#id`、描述讲后果与可逆性、危险动作 `destructive`、`preventDefault` + pending 禁用 + Spinner、不可用入口用 Tooltip 说明而非裸禁用 |
| 12 | **轮询 + 签名去重 + 静默失败** | 间隔分级（列表 10s / 详情 5s / 高频 tab 2–3s / 图 20s）；`JSON.stringify` 比较跳过 setState；catch 不 toast 不清理；tab 切换即启停 |

> 附加但同等影响观感的两条：**中文文案规范**（`失败：${message}`、`「」`、`已选 N 个`、`共 N 条`）与**等宽 ID/Token chip**（`bg-muted rounded px-1.5 py-0.5 font-mono text-xs`）。

---

## 10. 摘要（5 条）

1. **状态系统只有一个文件**：`lib/status.ts` 用 8 个 tone + 9 张表覆盖全部业务状态，`StatusBadge` 仅 40 行；但审批（4 值）、执行结果（6 值）、会话（8 值）、归档（10 值）、资产类型（6 值）这五类**不在表内**，分别由本地 Badge variant、纯文本、彩色图标、Chip 表达——这是复刻时最容易漏掉的 40%。
2. **详情页是全站唯一的 full-bleed 页面**：靠 `pathname` 前缀判定绕过全局 header，自带 `sticky top-0 bg-background/95 backdrop-blur` 三行头部（标题行含 LLM 控制/状态/归档/暂停，goal 行，可横滚的 10 个 Tab），内容区 `p-4 lg:p-6`，Tab 内容统一 `mt-0`。
3. **观感由「三段式 tone + ring 卡片 + 14px 圆角 + 密集小字号」四件事决定**：彩色永远 `bg-*-500/15 + text-*-600 dark:*-400 + border-*-500/20`，卡片用 `ring-1 ring-foreground/10` 而非 border，正文 `text-sm`/密集列 `text-xs`/数字一律 `tabular-nums`。
4. **数据层是手写轮询而非请求库**：`http<T>` 单出口（401 踢回登录、错误取 `body.error`、204 返回 undefined），各页面 `setInterval` 5–20s，靠「载荷 JSON 签名比较」压制无效重渲染、靠 `alive/cancelled` 守卫竞态、靠「catch 静默」保证轮询抖动时不闪屏；只有用户主动操作的失败才 toast。
5. **表格与弹层的硬约定**：右侧操作列 sticky 且自绘左阴影、表头 `sticky top-0` 只在内部滚动容器内生效、`TablePagination` 左信息右页码；Sheet 固定 45vw 三段式、AlertDialog 必须 `preventDefault` + pending 禁用、不可用按钮一律 Tooltip 说明原因而非裸 disabled。
