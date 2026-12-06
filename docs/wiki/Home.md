# 飞船 DSH Market · 后端

[在线网站](https://dsh-market.feichuan.ltd) · [仓库首页](https://github.com/lizhengyi3003/dsh-market-backend) · [开发说明](https://github.com/lizhengyi3003/dsh-market-backend/blob/main/README.md)

当前实现：市场前台展示公开目录与来源摘要；同步、缓存、用户权限和审计位于单独的 `/admin/*` 后台。服务端按明确响应字段和权限集合控制数据。管理员、运营人员和只读审计员使用不同权限；管理会话绑定个人账号，写操作会记录审计信息。用户注册需要 Go 通用行为验证、邮箱验证码和密码。

AI 助手先登录再使用；Enter 发送，Ctrl+Enter 换行。联网搜索和 Fast 为独立开关，思考深度有四档。每条成功回答固定展示「内容由AI 生成,请仔细甄别」。未登录弹窗左上角可取消并回到市场。

服务发件身份：`dsh-market@feichuan.ltd`。SendPulse 负责发送，Cloudflare Email Routing 负责经过验证的收件转发；两者分别配置。暂未实施消息推送。

- [架构与代码规范](Architecture)
- [运行、验证与更新](Operations)
- [安全策略](https://github.com/lizhengyi3003/dsh-market-backend/blob/main/SECURITY.md)
- [AGPL-3.0-only 许可证](https://github.com/lizhengyi3003/dsh-market-backend/blob/main/LICENSE)

Wiki 的可审查源文件保存在本仓库 `docs/wiki`，变更应与代码一起更新。

本轮安全与部署复核：[审查记录](https://github.com/lizhengyi3003/dsh-market-frontend/blob/main/docs/AUDIT.md)。
