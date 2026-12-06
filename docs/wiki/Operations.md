# 运行、验证与更新

固定运行基线：Node.js 24.23.0、pnpm 12.15.0、PostgreSQL 17。安装使用锁文件：`pnpm install --frozen-lockfile`。运行步骤和环境变量以[仓库 README](https://github.com/lizhengyi3003/dsh-market-backend/blob/main/README.md)为准；真实密钥不写入仓库或 Wiki。

提交前执行 `pnpm lint`、`pnpm format:check`、`pnpm test`、`pnpm build`。数据库变更必须在专用 `dsh_market_test` 数据库执行迁移和集成测试。浏览器测试覆盖密码注册/登录、Go 拼图交互、助手选项、取消弹窗、快捷键、搜索与移动端溢出。管理员实登需要由私有环境提供测试密码。

Actions 检查与生产依赖安全审计通过后构建 GHCR 镜像，以完整提交 SHA 发布；受限 SSH 命令只接受指定项目组件及 SHA。后端发布前备份并迁移，失败时回退应用镜像。部署前检查至少 3 GiB 余量，成功后每类保留最新三个项目镜像，并保护任何容器及当前/上一配置引用；不清理其他应用或数据卷。

首位管理员只在可信服务器终端运行 `docker compose exec -it api node dist/src/provision-admin.js <邮箱>` 初始化。密码通过隐藏输入提示录入，不放进参数、环境变量或日志；该事务仅在没有管理员时成功，并写入系统审计记录。网页端不提供首位管理员注册或提权入口。

检查源站与公网 `/healthz`、`/readyz`、`/api/v1/plugins?page_size=1`、`/marketplace.json`。Go 服务通过专用网络别名接入，API 不应使用同一别名。`robots.txt` 与 sitemap 负责搜索引擎索引，权限仍由 API 会话校验。

[完整部署、备份与恢复](https://github.com/lizhengyi3003/dsh-market-backend/blob/main/docs/OPERATIONS.md)

最新安全与部署验证结果见[审查记录](https://github.com/lizhengyi3003/dsh-market-frontend/blob/main/docs/AUDIT.md)。
