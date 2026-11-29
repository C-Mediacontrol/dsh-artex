# chain-demo 架构与因果链

## 请求数据流

```
client
  │  x-role / x-session-token / query.q / query.name / x-filename
  ▼
src/index.js  ──►  src/api/routes.js
                     │  /login        ──► auth/session.js
                     │  /debug/login  ──► auth/session.js
                     │  /users        ──► db/query.js
                     │  /admin/export ──► api/export.js ──► config.dataDir
                     │  /uploads      ──► api/uploads.js ──► config.dataDir
                     ▼
               src/auth/guard.js ──► auth/session.js
                     │
                     └── src/clients/metrics.js ──► util/retry.js
```

## 模块依赖

| 调用方 | 被调用方 | 传递的危险输入 |
|---|---|---|
| `api/routes.js` | `auth/guard.js` | `x-role` 请求头（未校验会话） |
| `api/routes.js` | `auth/session.js` | 用户名/密码 → 会话 token |
| `api/routes.js` | `db/query.js` | `query.q` 直接拼进 SQL |
| `api/routes.js` | `api/export.js` | `query.name` 直接 `path.join` |
| `api/uploads.js` | `fs` | `x-filename` 直接 `path.join` |
| `clients/metrics.js` | `util/retry.js` | 无限重试的 URL（含 session token） |
| `clients/metrics.js` | `config.js` | metrics token 放在 query string |

## 跨模块因果链（探索应逐层发现）

1. **默认配置开启后门**
   `config.debug=true` + 内置 `admin/admin` + `sessionTtlMs=3600`（单位错误）→
   `/debug/login` 无凭证签发 admin 会话；会话 3.6 秒即过期，逼迫客户端频繁重登。

2. **头部信任导致越权**
   `guard.requireAdmin` 只看 `x-role: admin`，不验证会话 →
   `/admin/export` 可被任意调用者访问，绕过 `requireAuth`。

3. **同一路径拼接模式复制到上传**
   `export` 与 `uploads` 都使用 `path.join(dataDir, clientName)` →
   读取与写入都可路径穿越；修一个点不修另一个仍可写文件。

4. **SQL 注入的入口与汇聚点**
   `/users?q=` 把输入拼进 SQL，`db.query` 不做参数化 →
   任何新增的拼接调用点都会复用同一危险接口。

5. **可靠性缺陷放大凭证泄露**
   `metrics.report` 把 session token 拼进 URL；`retry` 在 `ENOTFOUND` 时无限重试 →
   token 被反复发送/记录，且客户端无法退出重试循环。

## 建议优先阅读

1. `src/config.js`（默认值）
2. `src/auth/session.js` + `src/auth/guard.js`（会话与角色）
3. `src/api/routes.js`（入口与挂载）
4. `src/api/export.js` + `src/api/uploads.js`（同一模式的两处复制）
5. `src/db/query.js`（危险接口）
6. `src/clients/metrics.js` + `src/util/retry.js`（放大链路）
