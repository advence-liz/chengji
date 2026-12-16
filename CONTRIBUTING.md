# 参与贡献

感谢愿意改进澄记 Chengji。提交改动前，请先确认问题是否已有 issue，并尽量让每个 pull request 聚焦一个可验证的目标。

## 开发环境

要求 Node.js 24 和 `package.json` 指定的 pnpm 10.33.0。Web/API 完整测试需要 Docker 和本地 PostgreSQL；端到端测试需要 Playwright 浏览器。

```bash
pnpm bootstrap
pnpm run doctor
pnpm dev
```

- `pnpm bootstrap` 按根目录与 `apps/mobile` 的 lockfile 安装依赖，不读取个人凭据。
- `pnpm run doctor` 会实际启动并渲染测试浏览器。
- `pnpm dev` 启动 Web `http://127.0.0.1:4343` 与 API `http://127.0.0.1:4342`。
- 独立桌面开发使用 `pnpm desktop`；文档预览使用 `pnpm docs:dev`。

本地自动转写需要 `ffmpeg` 与离线 Whisper 模型。先运行 `pnpm exec tsx scripts/prepare-transcription-model.ts`，再按 `doc/development.md` 启动。模型只从固定公开来源下载并校验，不发送用户数据。

## 开发方式

- **测试先行。** 修复缺陷或增加行为前，先写一个能在缺少该行为时失败、实现后通过的测试；依赖缺失或编译失败不能当作业务红灯。
- **缩小反馈环。** 研发迭代可运行 `pnpm test:affected`（可加 `--dry-run` 查看映射），并运行 `pnpm typecheck`、`pnpm lint`。
- **交付前跑完整门禁。** `pnpm verify` 串行执行非付费门禁并生成 `test-results/verify-*/report.json`。UI 改动还需要实际启动应用或浏览器操作验证。
- **不要伪造证据。** 明确区分单元测试、浏览器旅程、真实设备、实际打包产物、签名分发和真实模型调用，不把未执行的项目写成通过。

## 数据与凭据

- 不要把 API Key、密码、个人笔记、附件或真实用户数据提交到 Git、issue、日志或测试夹具。
- 测试使用合成数据和临时目录；真实付费模型调用只在明确授权和合适环境中进行。
- 报告安全问题请使用 [SECURITY.md](SECURITY.md) 中的私下渠道，不要公开提交敏感细节。

## Pull request

请说明：

1. 变更解决了什么问题，以及用户可见行为是否改变；
2. 执行的测试、类型检查和 lint 命令及结果，使用模拟或真实设备/模型时写清楚；
3. 未验证的边界或后续工作。

文档改动请同时运行 `DOCS_BASE=/chengji/ pnpm docs:build`，并确认站内链接、手机布局和图示未破坏。

## 许可

提交贡献即表示你有权按本项目许可证提供该贡献：代码按 [Apache License 2.0](LICENSE) 授权，文档按 [CC BY 4.0](LICENSE-DOCS) 授权。第三方组件和模型继续遵循 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 所列许可。
