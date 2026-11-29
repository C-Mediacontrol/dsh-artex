# DSH-ARTEX 探索引擎

面向 [DeepSeek Harness](https://github.com/) 的自主探索插件。它以 ARTEX 的任务详情为交互蓝本，把「目标 → 规划 → 多 Worker 探索 → 事实/发现 → 复测 → 报告」做成一个可观察、可干预、可审计的闭环；内核保持领域中立，通过 profile 适配代码审计、文档调研和通用任务。

## 主要能力

- **10 个任务详情 tab**：会话、总览、探索链路、播报板、发现、复测、测试资产、资产覆盖图、拦截审批、报告。
- **多 Worker 并发**：planner 每轮创建意图，引擎按 `workers` 预算并发派发；进度、会话、事实写入可实时观察。
- **任务状态机**：`created / queued / running / paused / done / failed / timeout`，支持暂停、继续、停止；宿主重启后任务保留为 paused，可恢复。
- **意图 8 态**：`open / running / paused / done / blocked / exhausted / stopped / deleted`，领取使用 CAS，避免重复执行。
- **Finding 双层模型**：图节点（confirmed/dismissed）+ 业务处置态（9 态），支持发现列表、详情、导出。
- **独立复测**：对单条 finding 发起 verifier 会话，记录 verdict（reproduced/fixed/inconclusive），只有 `completed + fixed` 才回写 finding。
- **审批拦截**：高危 finding 转 confirmed 需要人工审批，记录决策与执行态。
- **会话与 transcript**：main/planner/worker/verifier/system 台账，读取真实宿主 transcript，支持 steer、中断、意图暂停/恢复/删除/重跑。
- **资产与覆盖**：scope 口径覆盖、覆盖图、资产列表；大 scope 的实体会在后台分批补写，任务创建不会被阻塞。
- **报告与导出**：findings-only Markdown 报告，以及 `md-single / md-zip / csv / json` 导出。
- **交互式创建任务**：没有任务时直接填写目标目录、目标列表、profile、轮数/意图/并发/墙钟，不必记命令。

## 目录结构

```text
.
├─ AGENTS.md                 # 工作区约束
├─ README.md
└─ DSH-ARTEX/                # 插件包
   ├─ client.js              # 浏览器端：10 tab、图、表格、Sheet
   ├─ src/                   # Host 端：引擎、存储、工具、路由、profile
   ├─ docs/                  # 设计、计划、调研与详细说明
   │  ├─ DESIGN.md
   │  ├─ DETAIL.md
   │  ├─ specs/
   │  ├─ plans/
   │  └─ research/
   └─ tests/                 # node:test 测试
```

## 安装

要求本机已安装并可运行 DeepSeek Harness（DSH）。

```powershell
# 将插件目录作为 bundle 安装到当前 DSH profile
plugin_manager install_bundle "E:\DSH-ARTEX\DSH-ARTEX"
```

安装后确认插件已启用：

```text
plugin_manager list_plugins
```

当前版本：`0.6.13`。

## 使用

### 图形界面

1. 打开一个会话（工作区设为目标项目目录）。
2. 进入「探索」tab。
3. 没有任务时填写表单：
   - 目标目录
   - 任务描述
   - 目标（每行一条）
   - 任务类型（代码库审计 / 文档调研 / 通用任务）
   - 轮数、意图上限、并发 Worker、墙钟上限
   - 提示 / 约束
4. 点击「创建并开始探索」。

已有任务时，顶部可暂停 / 继续 / 停止、查看历史；左侧 10 个 tab 查看全过程。

### 命令

```text
/explore start <目标目录> [--profile generic] [--description "…"] \
  [--goal "…"]… [--hint "…"]… [--rounds 20] [--intents 50] [--workers 3] [--wallclock 86400000]
/explore status
/explore pause
/explore resume
/explore stop
```

`--wallclock` 单位是毫秒。墙钟指一次运行的真实经过时间（包含模型、工具与等待），不是 token；默认 2 小时，单次上限 24 小时。到点任务变为 `timeout`，数据保留；继续/恢复会开启一个新的窗口。

## Profile

Profile 是「任务类型模板」，决定提示词、覆盖单位与报告措辞；引擎本身 domain-neutral。

| id | 名称 | 覆盖单位 | 适用 |
|---|---|---|---|
| `code-audit` | 代码库审计 | file | 代码审计、缺陷与风险 |
| `doc-research` | 文档/资料调研 | doc | 文档、资料、规范梳理 |
| `generic` | 通用任务 | file | 迁移、重建、工程实施、调查 |

新增 profile：在 `src/profiles/` 添加模块，导出 `title / entityKinds / coverageUnit / prompts / scopeFor / normalizeKey / parentOf / report`，然后在 `src/plugin.js` 的 `PROFILES` 中注册即可，表单会自动列出。

## 开发

```powershell
cd DSH-ARTEX
node --check client.js
node --check src/plugin.js
npm test
```

测试使用 Node 内置 `node:test`，当前 **243** 个用例。主要文档：

- [设计说明](DSH-ARTEX/docs/DESIGN.md)
- [使用与限制](DSH-ARTEX/docs/DETAIL.md)
- [ARTEX 保真设计](DSH-ARTEX/docs/specs/2026-11-29-artex-parity-design.md)
- [实施计划](DSH-ARTEX/docs/plans/2026-11-29-artex-parity.md)

## 数据与隐私

- 任务、节点、实体、发现、审批等数据存放在 DSH 本地存储域 `dsh_explore`。
- 报告默认写入 `~/.dsh/storages/dsh_explore_reports/`。
- 插件不主动外发数据；模型调用走 DSH 配置的 provider。

## 已知边界

- 写路由使用 JSON + Origin 的跨站缓解，**不是 principal 身份认证**。
- scope 是建任务时的文件快照；新增文件需要重新登记 scope。
- 报告展示 Markdown 渲染/源码两种视图；导出始终使用原始 Markdown/CSV/JSON。
- 复测 verifier 的「查看会话」是只读 transcript；暂不支持内联审批卡。
- 暂未实现流量证据、任务继承、渗透专用 6 类资产、LLM 故障转移链。

## License

本仓库未附带独立开源许可证；第三方依赖与宿主（DeepSeek Harness）遵循其各自许可。
