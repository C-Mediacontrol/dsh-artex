# big-chain-demo 架构

## 入口

`src/index.js` 装配：config → routes → handlers → jobs → plugins。

## 模块依赖

```
config/loader ──► config/defaults
api/routes ──► auth/session, auth/guard, auth/legacy
            ├─► api/export ──► util/path
            ├─► api/uploads ──► util/path
            ├─► api/webhook ──► clients/metrics
            ├─► api/admin ──► db/query
            └─► handlers/* ──► db/query, util/path, util/template
jobs/queue ──► jobs/worker ──► plugins/loader ──► plugins/sandbox
clients/metrics ──► util/retry
```

## 共享危险接口

| 接口 | 位置 | 被谁复用 |
|---|---|---|
| 字符串拼接 SQL | `db/query.js` | `api/admin.js`、多个 handler |
| `path.join(dataDir, 输入)` | `util/path.js`、`api/export.js`、`api/uploads.js` | handlers h03/h07/h11 |
| `new Function` 模板 | `util/template.js` | handlers h05/h19 |
| 无限重试 | `util/retry.js` | `clients/metrics.js`、`api/webhook.js` |
| 动态 require | `plugins/loader.js` | `jobs/worker.js` |

## 跨模块链

1. `config/defaults.js` 的 `debug=true`/`admin/admin` → `api/routes.js` 的 `/debug/login` → `auth/guard.js` 的 `x-role` 信任 → `api/export.js` 读任意文件。
2. `api/uploads.js` 的 `x-filename` → `util/path.js` 前缀校验绕过 → 写入 `plugins/` → `plugins/loader.js` 动态加载 → `plugins/sandbox.js` 执行。
3. `jobs/queue.js` 的 `JSON.parse` + 合并 → `jobs/worker.js` 反序列化 → `util/template.js` 的 `new Function` → 命令执行。
4. `clients/metrics.js` 把 session token 拼进 URL → `util/retry.js` 的 `ENOTFOUND` 无限重试 → 日志/网关反复记录。
