# 飞船 DSH Market · Backend

[![CI](https://github.com/lizhengyi3003/dsh-market-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/lizhengyi3003/dsh-market-backend/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

从真实公开来源同步 DSH 插件，以 PostgreSQL 作为日常查询入口，输出可加载的 format 1 市场索引。包括可恢复同步、安装文件校验与缓存，以及通过真实 DeepSeek Harness 调用本地工具的推荐助手。

- 网站：[dsh-market.feichuan.ltd](https://dsh-market.feichuan.ltd)
- 接口：[Swagger UI](https://dsh-market.feichuan.ltd/api/docs) · [OpenAPI](docs/openapi.json)
- DSH 索引：[marketplace.json](https://dsh-market.feichuan.ltd/marketplace.json)
- 前端：[dsh-market-frontend](https://github.com/lizhengyi3003/dsh-market-frontend)

管理首页使用 `GET /api/v1/admin/overview` 汇总全量统计与有界近期记录。每个数据区块按当前管理权限读取，响应禁止缓存；接口不会执行同步、下载、清理或权限变更。

## 环境与启动

固定基线：Node.js 24.19.0、pnpm 12.15.0、PostgreSQL 17、DSH 0.2.2-rc.5、format 1。具体库版本见 `pnpm-lock.yaml`。

```sh
pnpm install --frozen-lockfile
cp .env.example .env
# 填写自己的数据库 URL 和至少 32 字符的会话秘密。
pnpm db:migrate
pnpm db:seed
pnpm build
pnpm start
# 另一个进程运行持久化后台任务
pnpm worker
```

API 默认端口 4311；前端开发端口 4300。`PUBLIC_URL` 必须等于浏览器实际使用的前端 origin，避免登录被来源检查拒绝。初始来源配置不伪造业务数据，管理员在普通浏览器同步中心触发真实同步后才建立目录。

## 模块和业务流程

`src/catalog.ts` 查询本地目录；`sync.ts` 获取、规范化、暂存和事务发布；`market.ts` 使用官方解析器；`cache.ts` 管理安装文件；`agent.ts` 控制预算与工具依据；`dsh-runtime.ts` 启动仅开放目录工具的真实 DSH 子进程。`worker.ts` 消费 PostgreSQL 中的 pg-boss 持久任务。

每次同步保存原始快照 SHA-256、获取时间、来源、解析器版本与任务记录。完整验证与发布前不改变已有可用目录。插件按来源和上游标识去重，版本按插件和精确版本去重。多来源导出时按较小 priority 优先，同包同版本只输出一条；其它来源的独有版本可合并。

增量同步使用条件请求、内容哈希和 npm manifest 复用；带新增、更新、失效条目的固定 A/B 实验见 `docs/evidence/incremental.json`。失效判定只在完整源快照成功后执行。目录条目上限是明确配置：公共大索引默认取前 300 个，不宣称镜像整个生态。

## 数据来源与快照

默认四个真实公开来源：

| 来源            | 地址                                                | 输入                         |
| --------------- | --------------------------------------------------- | ---------------------------- |
| DSH.SO          | https://cdn.dsh.so/market/index.json                | format 1 索引，默认前 300 个 |
| Calculator      | https://registry.npmjs.org/@qqiqiq%2Fdsh-calculator | npm 真实版本与 dist 完整性   |
| Auto Collapse   | https://registry.npmjs.org/dsh-auto-collapse        | npm packument                |
| Math Calculator | https://registry.npmjs.org/dsh-math-calculator      | npm packument                |

原始响应持久化到 `DATA_DIR/snapshots/<sha256>.json`，数据库 `SourceSnapshot` 保存获取时间与路径；转换读取真实包名、准确 SemVer、npm publish time 和结构化来源。毫秒时间在索引中取整数 Unix 秒。原始来源标签仅代表发布方元数据，不视为本站重新安全审计。第三方插件与数据保留原许可证；本仓库许可不重新授权上游作品。

## 查询与接口

`GET /api/v1/plugins` 支持 `keyword`（名称/描述/包名、不区分大小写）、`tag`、`source_id`、`page`（默认 1）、`page_size`（默认 12、最大 100）和 `sort=name|synced|relevance`；relevance 当前兼容为最近同步排序，界面只提供已实现的名称和时间排序。返回 `items,total,page,pageSize,pages`，稳定排序含 ID。

`GET /api/v1/plugins/:id` 返回明确筛选的公开版本与来源，不包含上游请求游标、缓存错误、上游 tarball URL 或内部存储路径。`/versions` 单独查询版本。`GET /api/v1/tags`、`/sources`、`/stats` 提供筛选数据与公开概况。公开来源仅返回已启用来源的名称、地址、类型、插件数量和最近更新时间；公开统计不含缓存容量与命中记录。

管理会话通过 `POST /api/v1/auth/login` 创建 HttpOnly Cookie，绑定到具体用户账号，并要求账号密码与邮箱验证码。首位管理员只能通过服务器端的一次性初始化命令创建；网站不提供公开初始化或自助提权入口。后台 API 统一位于 `/api/v1/admin/*`：`GET|POST /admin/sources`、`GET /admin/sync/status`、`POST /admin/sync`、`POST /admin/sync/:id/resume`、`GET /admin/cache`、`GET /admin/cache/versions?keyword=...`、`POST /admin/cache/jobs`、`DELETE /admin/cache/:id`、`GET /admin/users` 与 `GET /admin/audit`。旧版无前缀任务和缓存接口已删除，统一返回 404；前后端应发布对应版本。

权限名集中定义为 `sources.read/manage`、`sync.read/run`、`cache.read/manage`、`users.manage` 和 `audit.read`。管理员拥有全部权限；运营人员可读写同步与缓存；只读审计员可以查看来源、任务、缓存及审计记录。后端每次请求重新验证账号角色和所需权限，前端隐藏入口不作为授权。管理会话角色或密码变更后会撤销。

`GET /api/v1/admin/cache` 返回校验/续传状态；`POST /api/v1/admin/cache/jobs` 传 `version_id`。缓存仅覆盖少量真实 npm 包；Git 版本继续使用固定提交。`/marketplace.json?mirror=1` 只把已验证版本改为本站 `/npm` registry，元数据中 tarball 指向已验证本地文件；不可用版本保留上游地址。

使用助手前需在 `/account` 验证邮箱登录。`POST /api/v1/agent/runs` 与 `GET /api/v1/agent/runs/:id` 均要求有效的普通用户会话；任务归属于创建者，其他账户无法读取回答和工具轨迹。提交 `prompt` 时可选 `webSearch`、`fast`（默认 false）及 `reasoningEffort=low|medium|high|xhigh`（默认 low）；读取结果会返回实际 `serviceTier`、网页 `sources` 和工具轨迹。真实提供方为星驰 API 的 `gpt-6.1-sol`。该服务禁止脚本直接请求，默认 `AGENT_TRANSPORT=dsh` 通过真实 DSH 运行时调用；不伪装客户端。密钥使用环境变量，不写入 profile。无匹配、缺兼容信息和工具失败均保留真实结果。

联网通过该提供方原生 Responses `web_search` 实现，只有开启时才挂载，搜索记录和公开 HTTPS 来源保存到任务。模型提供的 URL 只作为来源链接展示，服务器不会据此抓取页面。Fast 请求 `service_tier=priority`，保持所选思考深度；提供方返回 `default` 时页面如实显示回落标准档，不承诺一定加速。DSH 的随机鉴权 loopback 网关只转发固定提供方的 Responses 路径，保留真实运行时归属头，并在宿主进程注入密钥；子进程只持有本次临时令牌。

助手不设每日或每 IP 每小时提问额度，也不按话题限制回答。普通问题可以不调用工具；本站插件查询按需使用搜索、详情和对比三个只读工具，保留真实轨迹。公开 GET 查询不计入应用 HTTP 频率限制；助手请求需登录，但也不计入该频率限制。管理员写操作和登录仍有频率保护。请求体大小、单次执行时间及工具循环保护继续生效，提供方自身的频率、余额和会话限制仍可能导致失败。前端在每条回答下方固定显示「内容由AI 生成,请仔细甄别」。

非法参数 400，未登录 401，跨站请求 403，不存在 404，冲突 409，受保护写接口请求过快 429；内部错误只返回通用信息。完整调试说明见 Swagger。

## DSH 接入与实测

在 DSH 0.2.2-rc.5 的 Plugins → Experimental 开启 Custom plugin indexes，进入 Discover → Manage index sources，添加 `https://dsh-market.feichuan.ltd/marketplace.json`。或在目标 profile 的 `cordis.patch.yml` 配置：

```yaml
- id: plugin-market
  config:
    indexes:
      - https://dsh-market.feichuan.ltd/marketplace.json
```

真实验收插件为 `@qqiqiq/dsh-calculator@1.2.0`，安装和加载隔离在专用 `DSH_HOME`。公开索引识别、安装版本及 `calculate` 工具注册见 [DSH 验收记录](docs/evidence/dsh-installation.json)。索引必须直接返回 200 JSON，不能重定向或要求登录。

## 邮箱验证码和管理员

在 SendPulse 验证发件域名和专用发件地址后，将 `SENDPULSE_API_KEY`、`SENDPULSE_FROM_EMAIL` 和 `SENDPULSE_FROM_NAME` 写入后端私有环境。验证码 10 分钟内有效，五次验证失败后失效，成功后只能使用一次。发信配额按邮箱、IP 和站点计数，管理员验证码有独立的配额余量。

`/account` 注册使用邮箱验证码并要求设置至少 12 位密码；常规登录只使用邮箱与密码。遗留的无密码账户可以用邮箱验证码设置新密码，密码重置会注销该账户的现有会话。所有用户/管理员邮件验证码发送前都必须通过位于独立内部 Docker 网络的 Go 通用滑块验证码；答案只在服务端验证，证明绑定 IP、5 分钟有效且一次一用。密码使用带随机盐的 scrypt，登录失败按邮箱与来源 IP 计数并暂时锁定。生产环境的 `go-captcha-service` 继续由原项目管理，DSH 通过 `dsh-common-captcha-client` 网络别名复用，避免改变其他服务的容器名和配置。

首位管理员由可信服务器终端运行 `node dist/src/provision-admin.js <邮箱>` 创建。命令只在尚无管理员时执行，密码在交互终端中输入；已存在的同邮箱账号会被提升并更新密码。网站只允许已有权限的账号登录，任何公开请求都不能创建管理员会话或授予管理员角色。管理员登录需要个人邮箱、密码和邮箱验证码。角色可分为普通用户、管理员、运营人员和只读审计员；审计记录保存操作者、操作、目标、结果和时间。

## 验证

```sh
pnpm lint
pnpm format:check
pnpm test
pnpm build
# 必须使用独立且可清空的 dsh_market_test 数据库；测试不会接受生产数据库名。
DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/dsh_market_test pnpm db:migrate
DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/dsh_market_test pnpm test:integration
DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/dsh_market_test pnpm benchmark
```

测试中的 `dsh-fixture-*` 为受控 HTTP 实验条目，只进入独立测试数据库，不冒充真实插件。覆盖去重、A/B 增量请求量、坏数据保留、恢复进度、重连查询、真实工具查询、并发缓存合并、Range 续传、非 Range 回退、哈希错误和容量回收。

## 部署、文档和交付

[部署和恢复](docs/OPERATIONS.md) · [架构与决策](docs/ARCHITECTURE.md) · [验收矩阵](docs/ACCEPTANCE.md) · [学习与问题记录](docs/LEARNING.md) · [贡献](CONTRIBUTING.md) · [安全](SECURITY.md)。

代码与文档使用 Codex/AI 辅助实现和审查，真实数据来自上游，测试记录来自实际执行。模型没有训练；项目调用现有模型，Agent 能力来自本地工具集成。请根据代码和原始证据解释实现，勿将 AI 辅助记录写成未发生的人工训练或独立审核。

AGPL-3.0-only。运行修改版网络服务时按许可证向交互用户提供对应源码；允许商业使用。详见 [LICENSE](LICENSE)。

## Wiki

[文档导航](docs/wiki/Home.md) · [GitHub Wiki](https://github.com/lizhengyi3003/dsh-market-backend/wiki)。Wiki 源文件与代码一同版本管理。

本轮安全、代码、接口与部署检查见 [docs/AUDIT.md](docs/AUDIT.md)。


## 项目维护

[开发与自动化约定](docs/DEVELOPMENT.md) · [项目导航](https://github.com/lizhengyi3003)
