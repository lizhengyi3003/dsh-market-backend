# 部署和恢复

## 配置

在 Linux 服务器创建 `/opt/dsh-market`，放置 `deploy/compose.yaml` 为 `compose.yaml`，将 `.env.example` 复制为权限 600 的 `.env`。填写 PostgreSQL、会话密钥、PUBLIC_URL 和模型配置。PostgreSQL 服务主机名为 postgres，API 内部端口 4311。配置 `POSTGRES_USER=dsh_market`、`POSTGRES_DB=dsh_market`、`POSTGRES_PASSWORD`，并使 DATABASE_URL 匹配。

账户注册、重置密码和管理员邮箱验证码都需要 Go 通用验证码服务。生产 `.env` 设置 `CAPTCHA_ENABLED=true`、`CAPTCHA_SERVICE_URL=http://dsh-common-captcha-client:8080`。首次部署前运行 `deploy/ensure-captcha-network.sh`，它建立独立 bridge 网络并将现有 Go 验证码容器以别名 `dsh-common-captcha-client` 接入；该别名只属于验证码容器，API 不能重复声明。网络不发布主机端口，现有验证码容器的名称和其他应用连接保持可用。用户注册使用邮箱验证码设置密码，后续登录使用邮箱与密码；遗留账户可通过邮箱验证码设置密码。验证码证明绑定来源 IP、短时有效且一次一用。

发件地址使用本服务专属的 `dsh-market@feichuan.ltd`，通过 SendPulse 已验证发件身份发送。Cloudflare Email Routing 负责收件转发；它与 SendPulse 出站邮件是两条独立链路。转发目标必须由域名持有者完成验证，不能把发件身份激活当作收件箱存在的证明。

服务器实际 IP、SSH 用户和密钥存储在 GitHub Actions Variables/Secrets；README 不包含个人 SSH 私钥路径。使用项目专用 Ed25519 公钥，在 authorized_keys 加 `restrict,command="/opt/dsh-market/deploy-entry.sh"`，只接受 deploy frontend|backend 加 40 位提交 SHA。入口和发布脚本由管理员维护，不能由这个密钥任意替换。

Cloudflare 新建项目独立 Tunnel，将 `dsh-market.feichuan.ltd` 路由到 `http://web:8080`，添加 404 catch-all。代理 CNAME 指向 Tunnel UUID 的 cfargotunnel.com 地址。将 token 存为服务器 `tunnel-token` 私有文件，使用 Compose secret 挂载；容器内 cloudflared 必须能读取该文件。根域名无须改变。

## 首次启动

明确指定两个已经通过 CI 的镜像 SHA：

```sh
FRONTEND_IMAGE=ghcr.io/OWNER/dsh-market-frontend:FRONTEND_SHA
BACKEND_IMAGE=ghcr.io/OWNER/dsh-market-backend:BACKEND_SHA
docker compose pull
docker compose up -d --wait postgres
docker compose --profile maintenance run --rm migrate
docker compose run --rm api node dist/scripts/seed.js
docker compose up -d --wait api worker web tunnel
```

以上镜像变量写入 `.env`，或明确 export 后执行。数据库和应用文件使用独立命名卷。部署并验证后，在可信服务器终端创建首位管理员：

```sh
cd /opt/dsh-market
docker compose exec -it api node dist/src/provision-admin.js ADMIN_EMAIL
```

命令仅在数据库尚无管理员时成功，可创建新账号或将同邮箱的普通账号提升为管理员。密码通过交互终端输入，不进入命令参数、环境变量或日志。成功后使用该邮箱、密码和邮箱验证码登录 `/admin/login`；网站不提供公开管理员注册或提权入口。管理员在 HTTPS 管理后台同步真实来源。检查 `/healthz`、`/readyz`、`/api/v1/plugins` 和直接返回 JSON 的 `/marketplace.json`。

## 更新和回退

两仓库 Actions 检查通过后推送 GHCR 完整 SHA 标签，使用受限 SSH 执行 release.sh。后端更新前 pg_dump，运行迁移，再更新 api、worker 和依赖它们的 web；前端更新只替换 web。`.env.previous` 保存上一应用镜像配置，失败时回退镜像。发布记录写入 deployments.log。

将 `prune-project-images.sh` 一同安装到 `/opt/dsh-market` 并设为可执行。发布锁覆盖拉取镜像与切换配置；磁盘可用空间不足 3 GiB 时在拉取前中止。成功验证公网后只清理本项目前后端的历史镜像，每类至少保留最新三个镜像，并保留当前/上一配置和任何容器引用的镜像；不会清理其他项目或数据卷。构建应在 GitHub Actions 进行，服务器不保存构建缓存。

应用发布使用锁避免两仓库同时切换。受限 SSH 命令在服务器检查源站首页、健康端点、目录 API 和市场索引，源站检查失败时回退镜像。成功后记录实际版本，再通过 Cloudflare 公网 HTTPS 检查同一组端点。公网检查失败会使 Actions 报错，便于排查边缘或 Tunnel。管理员变更服务器脚本时应先校验 `bash -n`，维护 Compose 与脚本版本。备份不包含模型密钥；秘密应另行安全保管。

## 备份与恢复

`backup.sh` 以 PostgreSQL custom 格式保存完整业务库，权限 600，保留 14 天；systemd timer 每天北京时间 03:20 附近运行。只清理本项目备份目录中的过期 dump。备份位于同机磁盘，异地副本需要部署者配置额外存储，不能把同机备份描述为异地容灾。

恢复演练应首先创建独立数据库：

```sh
docker compose exec -T postgres createdb -U dsh_market dsh_market_restore
docker compose exec -T postgres pg_restore -U dsh_market -d dsh_market_restore < backups/TIMESTAMP.dump
docker compose exec -T postgres psql -U dsh_market -d dsh_market_restore -c 'SELECT count(*) FROM "Plugin";'
```

生产恢复先停止 API/Worker 写入，确认目标数据库、备份和镜像版本，再由管理员执行恢复。不要运行 `docker compose down -v`，它会删除命名卷。缓存文件可重新获取；原始快照与 app_data 卷应另行备份以保留原始输入。

## 故障定位

- 公网 502：检查 Tunnel connector、web 健康与 Nginx → API 连通。
- 登录 403：PUBLIC_URL 必须等于浏览器 origin；检查 HTTPS/同站 Cookie。
- 同步失败：查看任务 error、快照 hash、来源可达性和允许域名；目录应保持上一成功状态。
- 中断任务：等待心跳恢复检测，然后管理员从保存快照恢复。
- 缓存失败：区分传输错误与 SRI 不一致，错误内容不会进入 ready。
- Agent 失败：检查真实 DSH runtime、提供方权限、模型、提供方余额或限流和工具记录；本站不设提问次数配额，不通过伪装客户端头绕过提供方限制。
- 星驰 API 对单一会话最多允许 100 轮。市场每次提交启动独立会话。DSH 在第 12 次模型回复结束时停止本次查询，Responses 模式最多发送 7 轮。仅识别到提供方的 100 轮错误时，DSH 模式在原有时间预算内新开会话重试一次，只保留用户问题。Codex 经 CC Switch 的会话由 Codex 自行压缩。
- DSH 使用独立临时目录、最小子进程环境和本地目录工具。命令式输入按普通文本处理。公开答案按文本显示，插件链接必须来自本次成功查询。模型文字仍需核对。
