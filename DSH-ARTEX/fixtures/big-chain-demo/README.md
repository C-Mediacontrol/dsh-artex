# big-chain-demo

比 `chain-demo` 大 3-4 倍的探索靶场：鉴权、输入、队列、插件、模板、Webhook 多条链路互相引用。
所有缺陷都是刻意保留的，禁止部署。

## 目录

- `src/config/` 默认配置与加载器（深度合并）
- `src/auth/` 会话、角色守卫、遗留 Basic 认证
- `src/api/` 路由、导入导出、上传、Webhook、管理端
- `src/db/` 查询与连接池
- `src/util/` 路径、重试、模板、日志
- `src/jobs/` 队列与 worker
- `src/plugins/` 插件加载与沙箱
- `src/handlers/` 30 个业务 handler（多数复用上面的危险接口）
- `docs/` 架构与安全备注
- `data/` 示例数据

## 期望的探索结果

至少 4 条跨模块链，每条 3 跳以上：
1. 配置后门 → 调试登录 → 管理员接口 → 数据导出；
2. 头部信任 → 管理端 → Webhook SSRF → 内网访问；
3. 上传文件名 → `util/path` 前缀绕过 → 任意路径写入 → 插件加载执行；
4. 队列反序列化 → 原型污染 → 模板注入 → 命令执行；
5. 指标上报 token 入 URL + 无限重试 → 凭证泄露放大。
