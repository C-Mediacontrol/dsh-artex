# chain-demo（探索测试靶场）

一个故意留有多层缺陷的小服务，用来验证探索引擎的**链路串联**：
第一轮发现的事实应当成为第二轮意图的 `parents`，目标最终由事实经 `proves` 边证明。

## 模块地图

| 模块 | 作用 | 已知可疑点 |
|---|---|---|
| `src/config.js` | 默认配置 | `debug` 默认开启；内置 admin/admin 凭证；metrics token 有默认值 |
| `src/auth/session.js` | 会话签发/校验 | TTL 单位错误（秒当成毫秒）；过期会话不清理 |
| `src/auth/guard.js` | 鉴权中间件 | `requireAdmin` 直接信任 `x-role` 请求头，绕过会话 |
| `src/api/routes.js` | HTTP 路由 | 调试登录后门；`/admin/export` 只挂 `requireAdmin`；`/users` 拼接 SQL |
| `src/api/export.js` | CSV 导出 | `path.join(dataDir, name)` 未规范化，可路径穿越 |
| `src/api/uploads.js` | 上传 | 与 export 相同的文件名拼接方式，可写任意路径 |
| `src/db/query.js` | 查询封装 | 字符串拼接，无参数化 |
| `src/util/retry.js` | 重试工具 | DNS 错误时无限重试，无退避/上限 |
| `src/clients/metrics.js` | 指标上报 | session token 放在 URL query；配合无限重试反复发送 |
| `src/index.js` | 启动装配 | 调试日志打印会话 token |

## 因果链（跑探索时应被发现）

1. `config.debug=true` 且内置 admin 凭证 → `/debug/login` 直接签发 admin 会话；
2. `requireAdmin` 信任 `x-role: admin` → 即使没有会话也能访问 `/admin/export`；
3. `/admin/export` 与 `/uploads` 都把用户输入直接 `path.join(dataDir, …)` → 路径穿越；
4. `/users` 把 `q` 拼进 SQL → 注入；
5. `metrics` 把会话 token 拼进 URL，`retry` 在 DNS 失败时无限重试 → 凭证被反复发送/记录。

## 建议的探索目标

- 鉴权链：默认配置 → 调试登录 → 管理员越权
- 输入处理：路径穿越与 SQL 注入
- 可靠性：无限重试如何放大凭证泄露

期望：第二轮出现 `derived_from` 指向第一轮事实的新意图；目标被证明时出现 `proves` 边；主区图从左到右延伸成链。
