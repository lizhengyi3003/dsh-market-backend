# 架构与设计决策

前后端各自独立 Git 仓库。前端只依赖 HTTP 契约，API 与 Worker 属于后端同一代码版本、不同进程。Nginx 在一个域名下路由前端、API、索引和 npm 镜像；Cloudflare Tunnel 连接 Nginx，业务服务不开放公网端口。

```mermaid
flowchart LR
  Browser[浏览器与 DSH] --> Cloudflare[Cloudflare HTTPS]
  Cloudflare --> Tunnel[独立 cloudflared]
  Tunnel --> Web[Nginx 与 Vue]
  Web --> API[NestJS API]
  API --> DB[(PostgreSQL)]
  API --> Captcha[Go 通用验证码服务]
  API --> Email[SendPulse 专属发件身份]
  Worker[后台 Worker] --> DB
  Worker --> Sources[真实公开来源]
  Worker --> Files[(快照与已校验文件)]
  Worker --> DSH[受限 DSH 运行时]
  DSH --> Provider[配置的模型服务]
```

## 市场与管理权限边界

公开目录由 `Catalog` 显式选择字段并组装 DTO，只返回展示和安装所需内容。来源概况仅公布启用来源，公共统计不包含缓存容量和命中数。同步记录、恢复游标、请求重试、错误诊断、快照存储位置、上游 tarball URL 与缓存空间指标仅由 `/api/v1/admin/*` 管理接口提供。

管理会话保存哈希令牌并绑定用户账号；每次请求重新检查账号状态与权限。权限名集中定义在 `permissions.ts`，管理员拥有全部权限，运营和审计角色采用独立最小权限集合。首位管理员只能通过服务器端交互命令初始化；命令以数据库事务锁保证一次性，并记录无账号操作者的系统审计事件。公开 API 不创建未绑定用户的管理会话，数据库迁移会清除旧会话并将 `AdminSession.userId` 设为必填。

## 数据一致性

管理概览由独立 `AdminOverview` 只读服务汇总，`GET /api/v1/admin/overview` 要求绑定账号的有效管理会话，响应禁止缓存。用户统计、审计记录、来源、同步和缓存分别检查原有权限；没有权限的部分返回 `null`，对应数据库查询也不会执行。总量由数据库聚合计算，不从最多 40 条同步或 100 条缓存的列表估算；来源最多返回 6 项，同步和审计最多各 5 项，只选择概览需要的字段，不包含存储路径、快照或凭据。同步成功率按最近 24 小时完成的成功、失败、中断任务计算，无完成记录时返回 `null`。

来源获取和校验、完整快照、规范化暂存、事务发布形成明确边界。任务中断不让目录处于部分新旧混合状态。SourceSnapshot、StagedPlugin 和 SyncRecord.cursor 保存恢复依据。进程崩溃后 Worker 识别失去心跳的任务，管理员恢复已保存进度。

唯一约束分别为 Plugin(sourceId,upstreamId)、PluginVersion(pluginId,version)、StagedPlugin(syncId,upstreamId)、CachedArtifact(versionId)。数据库 advisory transaction lock 串行化同来源触发和同文件创建；条件更新只允许一个 Worker 领取任务。数据库约束保障最终幂等，不依赖消息只投递一次。

增量模式先比较元数据哈希。未变条目复用已有 npm manifest，变化条目验证真实 npm bundle 和 dist。固定 A/B HTTP 实验比较请求次数与最终结果；整个上游 JSON 仍需要获取时如实计入字节数。

## 文件状态

元数据、结构化安装来源、缓存文件分别保存。npm 元数据提供预期 SRI，下载内容计算实际哈希，一致后原子重命名才进入 ready。部分文件保留 .part、ETag 和字节数；Range 不支持时覆盖完整下载，绝不拼接 200 响应。只有目录中存在的 npm 包可进入镜像路径，未缓存依赖继续由 registry 原始地址获取。

## Agent

星驰 API 当前密钥仅列出 gpt-6.1-sol，并明确限制脚本直连。默认以真实 DSH 0.2.2-rc.5 sdk-minimal profile 执行，关闭文件、Shell 和工作目录工具，仅加载本站 search_plugins、get_plugin_details、compare_plugins。回调通过随机鉴权的 loopback HTTP 服务，只在本次执行期间存在。子进程不继承数据库密码、管理员密码或模型密钥，只持有临时回调令牌。每个回答保存真实工具参数、结果、时间与耗时。

任务持久化联网、思考深度和 Fast 选项。DSH 请求由同一 loopback 服务的固定 `/v1/responses` 路径转发，保留真实 SDK 请求头，在服务器添加选定的 `reasoning.effort`、`service_tier` 及可选的原生 `web_search`。SSE 逐块转发并解析搜索调用、引用和实际服务档位；来源按 URL 去重并限制数量。原生搜索没有提供耗时时存为 0，界面标为「原生联网」。服务器只访问已配置的模型提供方，不抓取模型生成的 URL。Fast 请求与实际服务档位分别记录，允许如实呈现提供方回落。

助手支持各种话题，普通问题无需调用工具。应用不设置每日或每 IP 每小时的提问配额，公开查询与提问也不使用管理员写接口的 HTTP 频率限制。三个工具的能力始终只读，话题范围不会扩大其权限；后台保存任务与工具日志是服务自身行为。请求体大小、单次执行时限和工具循环保护用于约束一次任务的资源消耗，不限制用户累计提问次数。每次问题仍是独立任务，不自动延续前次上下文。返回文本由 Vue 文本插值展示，不作为 HTML 执行。

## 工程边界

`controllers/` 按 catalog、admin、identity、agent、public 划分 HTTP 边界，管理用户与角色接口归入 admin，身份控制器只负责公共账号验证。控制器负责严格解析参数和检查来源；IdentityService 负责验证码的一次消费、密码校验和角色边界；BehaviorCaptchaService 只适配私有 Go 服务且裁掉答案字段，EmailService 只处理邮件投递。验证码证明与 IP 绑定，注册与重置的 OTP 用途隔离。密码采用随机盐 scrypt，重置后注销全部普通会话。迁移保留历史 `user/admin` 验证码记录，并允许新的 `register/reset` 用途，应用镜像回退无需删除历史数据。

界面样式按全局职责分为 `style.css`（聚合 `styles/` 下的基础、布局、共享元素、页面及响应式文件）、`components.css`（共享控件外观）和 `motion.css`（统一时长、交互状态和动画）。需要测量元素尺寸的展开动效集中在 `motion.ts`，读取相同 CSS 动画变量，并遵循系统减少动态效果设置。Vue 组件不定义局部样式表。

PostgreSQL 同时承载业务与 pg-boss 任务，适配单台 2 核约 3.4 GiB 服务器。缓存有 1 GiB 上限，单文件 64 MiB，Worker 按队列串行领取。此部署不是多机高可用；更新可能有短暂切换。数据库迁移先采用可兼容结构变更，应用回退不等于数据库自动回退。

界面采用自定义 Vue/CSS 组件，使用 Material 风格的清晰导航、表单和反馈；没有引入首版计划中的 Vuetify。同步与 Agent 进度使用有界轮询，没有申报 SSE。上述调整减少运行依赖并使最终实现与实际验收一致。

## 边缘保护与发布检查

Cloudflare 配置以主机名 `dsh-market.feichuan.ltd` 限定：动态页面和 API 不缓存，静态哈希资源保留长缓存；免费托管 WAF、仓库/环境文件与 CMS 探测拦截、旧 TLS 拦截分别验证。注册验证码继续复用 Go 服务，应用层保留验证码、登录尝试和敏感写请求保护。不得因免费速率规则的表达式限制而扩大到同区域其他服务。

管理、身份与助手响应统一 `private, no-store`，TLS early-data 写请求返回 425。管理查询缓存绑定账号和权限，登出取消并移除私有查询。GitHub CodeQL 扩展扫描、Dependabot 和 secret scanning 补充本地单测、隔离数据库集成与浏览器回归，均不替代人工边界检查。

新密码使用 scrypt N=32768, r=8, p=3。旧 N=16384, r=8, p=1 哈希保留可登录，并在登录成功时用 compare-and-swap 升级。参考 OWASP Password Storage Cheat Sheet。
