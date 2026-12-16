---
name: ai-notes-e2e-web
description: 澄记 Chengji Web、Chromium、登录到 API 再回到页面的端到端验收；用户说验 Web、浏览器、分流页面或 Web 回归时使用。
---

# Web 端到端验收

1. 从仓库根执行 `pnpm run doctor`，确认本机 Chromium、PostgreSQL 和测试端口；不接留存实例或数据。用 `pnpm verify --list` 定位流程，并行会争用验证锁。
2. 从 `pnpm verify --list` 确认目标流程在 `web-browser` 门禁内，再运行 `pnpm verify`。不要用裸 Playwright 命令代替隔离门禁；门禁负责清理继承配置和校验测试数据库地址。
3. 以 Playwright 用例的断言为通过依据，不把页面加载或截图当通过。记录修订、报告和截图；CI 失败时优先查看已有 trace。

合成模型不等于真实模型，开发运行不等于部署验收。真实模型只在获明确授权后对官方服务提交合成输入；不要复用生产数据或打印密钥。
