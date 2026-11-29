# 探索引擎（Exploration Engine）

把 ARTEX 的「双图 + 事件驱动 planner/worker」工作流做成一个**领域中立的 DSH 插件**：
内核固定、领域由 profile 注入。内置两个 profile：代码库审计、文档资料调研。

## 能做什么

- **双图**：实体图（profile 定义的种类与规范化 key）+ 探索图（goal / intent / fact / finding / hint，带血缘边）；
- **编排**：任务会话是 commander；planner 每轮只规划（创建意图后结束回合），worker 由引擎按 `workers` 并发派发、直接挂在任务会话下；worker 全部结束后再唤醒 planner；
- **任务绑定会话**：一个会话一个任务；多任务就开多个会话；
- **历史与待办**：主区「历史」按钮列最近任务；planner 可用 `explore_set_todo` 维护跨轮待办，`/explore status` 显示待办与最近活动；
- **工具**：`explore_start`、`explore_overview`、`explore_list_nodes`、`explore_expand_digest`、`explore_get_node`、`explore_list_entities`、`explore_coverage`、`explore_add_goal`、`explore_add_hint`、`explore_create_intents`、`explore_prove_goal`、`explore_record_fact`、`explore_record_finding`、`explore_upsert_entity`、`explore_finish_work`；
- **/explore 命令**：`start`、`goal`、`hint`、`goals`、`status`、`pause`、`resume`、`stop`；
- **主区「探索」视图**：与「对话 / 轨迹 / GIT / 统计」并列的顶部 tab，ARTEX 风格的卡片式分层图（目标 → 意图 → 事实/发现 → 实体），支持拖动平移、滚轮缩放、拖动卡片、迷你地图；
- **右栏面板**：同一数据的紧凑列表版（状态、轮次预算、目标、发现、最近事实、覆盖、报告路径），带暂停/继续/停止；
- **收尾报告**：任意状态（done/stopped/failed）都按 profile 生成 `report.md`，并提供只读 `GET /dsh-explore/api/report?sessionId=&format=md|csv|json` 现渲染与 findings 导出；

## 怎么用

1. 新建一个会话，作为任务会话；
2. 设定目标后启动：

   ```
   /explore start E:\some-repo --goal "审计鉴权与输入校验" --goal "检查依赖风险" --hint "重点看 src/parser"
   ```

   - `--goal` 可重复；不写时默认生成一个「探索并审计：<目录>」；
   - `--hint` 可重复，进入下一轮 planner 上下文；
   - `--description "…"` 可选：作为任务描述，并优先成为 origin 根节点的摘要；
   - `--profile doc-research` 切换到文档调研。
3. 运行中追加：`/explore goal <文本>`、`/explore hint <文本>`、`/explore goals`；
4. `/explore status` 查看进展与报告路径；`/explore pause|resume|stop` 控制任务；
5. 点顶部「**探索**」标签查看卡片关系图：**从左到右**分层（层号按实际边的最长路径算），绿=目标、蓝=意图、橙=事实、红=发现、青=实体；每条连线带关系备注（派生意图链/产出/证明/关联），右上「备注 开/关」可隐藏（偏好存本地）；**拖动空白平移、滚轮缩放、拖动卡片移动**；点击卡片看完整内容。

报告位置：默认 `~/.dsh/storages/dsh_explore_reports/<taskId>.md`（不再写进任务工作区）；插件 Config 的 `reportDir` 可覆盖。`done` / `stopped` / `failed` 都会生成报告。

## 配置

在 `cordis.patch.yml` 的 `dsh-explore` 行里改 `config`：

| 字段 | 默认 | 说明 |
|---|---|---|
| `maxRounds` | 20 | 单任务规划轮次上限 |
| `maxIntents` | 50 | 单任务意图上限 |
| `maxWallclockMs` | 7200000 | 墙钟上限（真正生效） |
| `workers` | 1 | 引擎每轮并发派发的 worker 上限 |
| `reportDir` | 空 | 报告目录；空则用 `~/.dsh/storages/dsh_explore_reports` |
| `digest` | true | 是否把冷的已结束意图/事实折叠成 digest（压缩）节点 |
| `digestThreshold` | 10 | 未压缩事实达到多少条时触发一次压缩 |

## 当前状态

v0.6.0（ARTEX 任务详情保真改造）：

- 10 个 tab：会话、总览、探索链路、播报板、发现、复测、测试资产、资产覆盖图、拦截审批、报告；
- 任务派生状态（created/queued/running/paused/done/failed/timeout）、目标/约束/scope、origin 根节点；
- intent 8 态 + CAS；finding 双层（节点 confirmed/dismissed + 业务 9 处置态）；独立复测（status 5 + verdict 3）；审批记录（决策 4 态 + 执行 6 态）与高危 confirmed 闸门；
- 会话台账 + 真实 transcript（`sessionQuery`）+ steer/kill + 意图暂停/删除/重跑；
- scope 口径覆盖、覆盖图、播报节点分页、findings-only 报告与 md-single/md-zip/csv/json 导出；
- UI：full-bleed 三行头、状态徽标、表格/Sheet/分页/相对时间、10 tab 切换。

## 限制

- 不做 MITM 流量录制、不兼容 Postgres、不含渗透专用工具；
- 并行 worker 由引擎按 `workers` 并发派发，不再依赖 planner 的工具调用批次；
- 暂停会中止当前 activation 并把在跑意图置为 `paused`；`/explore resume` 会把 `paused` 意图重开为 `open` 再领取。宿主重启后运行中的任务标记为 `paused`（原因 `interrupted by restart`），同样用 `/explore resume` 继续；
- 面板轮询 2s，不推送；
- token 预算已从配置面移除（宿主暂无 usage 计量），只保留墙钟与轮次/意图/并发预算；
- 流量证据（HTTP 报文）、任务继承、6 类渗透资产、LLM 故障转移链未实现；资产用 profile 的 entity kind；
- 写路由目前是 JSON/Origin 跨站缓解，不是 principal 身份认证；
- 10 个 tab 的像素级视觉验收需在 GUI 刷新后人工完成。
