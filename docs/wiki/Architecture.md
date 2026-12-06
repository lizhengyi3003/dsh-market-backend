# 架构与代码规范

前后端为相邻目录下的两个独立 Git 仓库。前端 Vue 3 + TypeScript + Pinia + TanStack Query；后端 NestJS + Fastify + Prisma + PostgreSQL，Worker 使用 pg-boss。Docker 管理独立 web、API、Worker、数据库与 Cloudflare Tunnel。

代码采用 Google TypeScript 风格原则及仓库 ESLint/Prettier 规则。路由页组织业务交互，共享组件处理复用行为，API 客户端负责网络边界，服务端控制器严格验证未知输入，服务类负责事务和权限。不要在 UI 中拼接 HTML 或执行模型提供的代码。

前端全局样式由 `style.css` 聚合 `styles/foundation.css`、`layout.css`、`shared.css`、`pages.css`、`responsive.css`，按基础、布局、共享元素、业务页面与响应式职责组织，`components.css` 管理共享控件外观，`motion.css` 管理时长、曲线、状态和动画。测量高度的展开动画由 `motion.ts` 统一实现；组件不写局部样式。减少动态效果设置同时覆盖 CSS 和程序动画。

Go 验证码只通过 API 代理，答案坐标不暴露给浏览器。行为验证证明绑定 IP，5 分钟有效且一次消费。邮件验证码用途隔离，10 分钟有效，最多五次验证失败。密码使用随机盐 scrypt。密码重置撤销已有用户会话。模型子进程无法获得数据库凭据或管理工具。

公开市场使用独立字段白名单；来源、同步、缓存、用户角色和审计 API 位于 `/api/v1/admin/*`，请求按集中权限表验证。管理员、运营人员和审计员拥有不同授权集合。管理 Cookie 绑定用户账号，角色或密码变更会撤销会话；管理写操作保留操作者与目标的审计记录。

管理概览由独立 `AdminOverview` 只读服务汇总，全量数据库聚合与最近记录分开查询。`/api/v1/admin/overview` 要求有效管理会话并禁止缓存，分别检查来源、同步、缓存、用户与审计权限；无权查看的部分返回 `null`，对应查询不执行。仅返回概览需要的字段，最多 6 个来源、5 项同步和 5 项审计记录，不包含快照、存储路径或凭据。

[后端完整设计](https://github.com/lizhengyi3003/dsh-market-backend/blob/main/docs/ARCHITECTURE.md) · [本仓库贡献规范](https://github.com/lizhengyi3003/dsh-market-backend/blob/main/CONTRIBUTING.md)

新账号密码使用更高工作因子的 scrypt；旧哈希会在成功登录后安全升级。审查记录见 [独立安全审查](https://github.com/lizhengyi3003/dsh-market-frontend/blob/main/docs/AUDIT.md)。
