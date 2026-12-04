# 实现与主要问题记录

## 数据模型和来源

题目要求的 Plugin、Version、Source、SyncRecord 是核心链路。真实包名与展示标题必须区分；下载 URL 变化不创建新插件；Git 来源必须固定提交。DSH format 1 由官方 0.2.2-rc.5 解析器校验，避免自行猜测协议。

npm 发布时间带毫秒，首次同步被 DSH 解析器拒绝。保存时间仍保留原精度，导出 publishTimestamp 转为整数 Unix 秒，并增加回归测试。真实 Calculator、Auto Collapse 与 Math Calculator 的多版本输入通过 npm 元数据获取。

## 并发与恢复

最初仅使用 Prisma upsert，两个同文件请求在真实 PostgreSQL 集成测试中出现唯一约束竞争。加入按 versionId 的事务 advisory lock，条件领取保证只执行一次下载。同步同样按 sourceId 限制触发。

同步使用快照暂存和发布事务。受控实验从 A 转 B 包含新增、修改与撤下，比较增量和全量的请求量及最终数据；断点恢复复用保存快照与条目进度。来源失败不会写入一半目录。

## 模型提供方和 DSH

用户授权在 Edge 中读取专用密钥。只返回提供方、模型和状态，真实密钥进入仓库外的私有配置。GET models 成功不等于模型生成可用：Responses 直连返回明确的 client_not_allowed。改为真实 DSH SDK 运行时，而不是伪造客户端头。

DSH 自定义插件行的模块名需在配置加载阶段是可解析的真实文件 URL；仅将 name 写为运行时表达式会导致未激活。修正后实际工具依次执行 search_plugins、get_plugin_details 和 compare_plugins。运行时没有挂载文件写入、Shell 或安装工具。

## 浏览器和工程

本机 API 计划端口被其他服务占用，改为 4311，保留用户原服务。浏览器登录发现 localhost 与 127.0.0.1 的 origin 不同，统一 PUBLIC_URL 与测试入口。比较页测试使用内容包含定位代替把含子链接的单元格误认为纯文本节点。

Windows Prisma engine 在被运行进程加载时无法重生成，构建前先停止本项目持有引擎的进程。pnpm 构建脚本按实际需要逐项启用。CI PostgreSQL health command 使用 runner 支持的双引号传参。

## AI 使用范围

Codex 辅助需求拆解、代码、文档、测试和部署。真实证据来自 PostgreSQL、HTTP、Edge、DSH 和服务器。没有进行模型训练，没有把上游安全标签冒充本项目审计，没有把配置正确等同于实际功能通过。
