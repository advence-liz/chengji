---
name: ai-notes-e2e-desktop
description: 澄记 Chengji macOS Electron 安装包、独立运行、本地协议、Keychain 与桌面真实模型端到端；说验桌面包或 Rosetta 时使用。
---

# macOS 端到端验收

1. 和项目其他窗口确认未占用桌面/Rosetta。执行 `pnpm desktop:package`，记录该修订实际生成的 `.app` 路径、架构；不拿旧包证明当前修订。不复用用户 profile。
2. 设置 `AI_NOTES_DESKTOP_PACKAGE` 为本次包绝对路径。从 `pnpm verify --list` 的 `desktop` 条目选择独立工作台或分流实包命令。默认走模型禁用路径。
3. 用户明确要求真实模型且进程已有项目专用 `DEEPSEEK_API_KEY` 时，分流命令追加 `--paid`。只提交合成样本，不启用追踪、不盲重试；不读取其他窗口凭证或写配置。Keychain、迁移、下载包校验见同仓库 `ai-notes-maintain`。
4. 报告该包的执行模式、结果、截图和报告路径。构建、arm64、Intel 原生、Rosetta 分别报告，不互相替代。
