# 参与贡献

使用 Node.js 24.19.0 和 pnpm 12.15.0。先阅读 README、接口契约和相关设计决策，再提交最小完整修改。

代码遵循 Google TypeScript Style Guide 的命名、清晰类型、模块边界和注释原则；格式由仓库 Prettier 配置统一，框架模板使用 Vue/NestJS 约定。运行 `pnpm lint`、`pnpm format:check`、`pnpm test` 和 `pnpm build`；涉及真实数据库的修改还需在专用测试数据库运行集成测试。

提交标题采用 Conventional Commits；正文写明具体问题、修改原因、结果、实际验证和仍存在的限制。按功能拆分提交，不提交真实凭据、用户数据、生成目录或未经脱敏的日志。

PR 应说明影响的 B/T/X 条目，附可复现验证。涉及接口变化时同步 OpenAPI 和前端客户端；涉及数据库变化时提交兼容迁移及恢复方案。贡献按 AGPL-3.0-only 提供，第三方材料保留原许可与来源。

Google 风格参考：https://google.github.io/styleguide/tsguide.html 。注释解释边界、原因和非显然约束，公开复用 API 使用简短 JSDoc，避免逐行复述代码。前端修改还需运行 `pnpm check:architecture` 和相关浏览器回归；所有样式放入全局分类文件，动画只在 motion 入口维护。
