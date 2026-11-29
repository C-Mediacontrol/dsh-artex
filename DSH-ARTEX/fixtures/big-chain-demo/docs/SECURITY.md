# 安全备注（靶场）

以下为刻意保留的问题，按模块列出，便于探索时交叉验证：

- 配置：`debug` 默认 true；`admin/admin`；`sessionTtlMs=3600` 单位错误；`metricsToken` 有默认值。
- 会话：过期不清理；token 用 `===` 比较。
- 守卫：`requireAdmin` 信任 `x-role`；`requireAuth` 未校验 token 格式。
- 遗留认证：`auth/legacy.js` 仍在 `index.js` 挂载，Basic 认证硬编码 admin/admin。
- 导出/上传：`path.join` 未规范化；`util/path.resolveWithin` 用 `startsWith` 前缀校验。
- Webhook：用户 URL 直接 `fetch`，无域名白名单；配合 `retry` 无限重试。
- 队列：`JSON.parse` 后深合并，存在原型污染；worker 反序列化后 `eval`。
- 插件：`require(userPath)` 无路径限制；沙箱把 `require` 暴露给 `vm` 上下文。
- 模板：`new Function` 拼接用户输入。
- 日志：把 token、Authorization 原样打印。
- handlers：多个 handler 直接拼接 SQL/路径/模板，复用共享危险接口。
