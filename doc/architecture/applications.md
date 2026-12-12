# 应用与宿主：同一业务，不同交互与运行边界

[架构总览](README.md) · [API 与 Agent](agent-api.md) · [数据与记忆](data.md)

Web 与 Desktop 复用工作台；Mobile 使用原生界面接服务端；CLI 不连接笔记 API。新增功能时先确定是共享业务、哪一端的交互，还是宿主专有能力。

| 入口 | Web | Desktop（默认本机） | Mobile | CLI |
| --- | --- | --- | --- | --- |
| 笔记编辑、历史会话与个人记忆 | Web 工作台 | 复用 Web 工作台 | 原生界面，编辑能力不同 | — |
| 请求分类（Triage） | 分类弹窗 | 复用分类弹窗与本机 API | 无入口 | — |
| 审阅并应用笔记改写建议 | 有 | 复用 Web | 只显示标题、摘要和状态，不能预览完整差异或应用；服务端仍可执行追加/撤回 | — |
| 原文件改写提案、确认和恢复 | — | 授权目录 | — | 授权目录 |

## Web 的保存队列保证请求顺序，版本冲突仍由 API 裁决

- **工作台与编辑器。** [App](../../apps/web/src/App.tsx) 组织笔记、目录、编辑和助手；[editor](../../apps/web/src/editor.tsx) 将 Tiptap 文档转换成工作台可保存的内容。客户端通过 [api](../../apps/web/src/api.ts) 调用 HTTP 接口，登录态由服务端验证。
- **典型行为。** 编辑 → [保存队列](../../apps/web/src/save-queue.ts) 串行提交同一队列的草稿 → 用上一次成功的 revision 作为下一次的基准。别的客户端先保存时，队列不能消除冲突；API 返回 `409 REVISION_CONFLICT`，客户端不能把这次保存视为成功。
- **分开的功能入口。** [assistant](../../apps/web/src/assistant.tsx) 管会话、工作状态与历史；[triage](../../apps/web/src/triage.tsx) 只展示当前分类结果，不进入会话列表。回归入口：[工作台](../../tests/e2e/workbench.spec.ts)、[会话](../../tests/e2e/conversations.spec.ts)、[分类](../../tests/e2e/triage.spec.ts)。

## Desktop 复用 Web 界面，但将系统权限留在宿主

- **本机 API。** 启动 `app://notes` 界面 → Electron main 将本机 API 请求转给受管理的 API worker → worker 使用嵌入式数据库和本机附件目录。Renderer 使用 sandbox / context isolation，不开放 Node，由 [main](../../apps/desktop/src/main.ts) 和 [preload](../../apps/desktop/src/preload.ts) 控制可用入口。PGlite 是嵌入式 PostgreSQL，不是 SQLite。
- **显式远程模式。** 正常打包使用时通过 `AI_NOTES_DESKTOP_SERVICE_URL` 显式选择服务端；`AI_NOTES_DESKTOP_DEV=1` 的开发模式未配置 URL 时也可选用 loopback 服务；这不是本地库的备份或同步开关。笔记和会话可本机持久化；本机存储不等于本机推理：若配置远程模型，笔记 Agent 会将相关笔记（或限长片段）及有限会话上下文提交给模型；原文件 Agent 须经显式授权才能发送文件路径、内容和指令。模型密钥与原文件目录授权不随业务数据迁移。
- **原文件与笔记分开。** [原文件适配层](../../apps/desktop/src/local-files.ts) 与 [文件 worker](../../apps/desktop/src/file-worker.ts) 使用共享工作区；编辑数据库笔记不等同于改写磁盘原文件。验收入口：[Desktop E2E](../../.claude/skills/ai-notes-e2e-desktop/SKILL.md)。

## Mobile 的成功保存以服务端为准，未提交草稿不是离线数据库

- **连接。** [Expo 入口](../../apps/mobile/App.tsx) 接受服务地址，在非开发环境要求 HTTPS；会话保存在按服务地址隔离的 SecureStore。客户端从 `/api/auth/providers` 发现登录方式，再走 Better Auth；发现失败时重试，而不是猜测登录方式。
- **编辑。** [文档模型](../../apps/mobile/src/document.ts) 支持纯文本替换；已有富文档在此编辑器中只能追加。带附件时先上传，再以 `baseRevision` PATCH 笔记；两步不是一个事务，失败可保留在内存中的草稿与已确认上传以便重试。超时不代表服务端一定未保存，冲突不能靠盲写解决。
- **会话。** [ConversationScreen](../../apps/mobile/src/ConversationScreen.tsx) 发送后轮询进行中的回合，用 request ID 对账不确定的提交；可以查看历史与工作状态、另存回复和管理个人记忆。网络请求和附件预览边界见 [client](../../apps/mobile/src/client.ts)。验收入口：[Android](../../.claude/skills/ai-notes-e2e-android/SKILL.md) · [iOS](../../.claude/skills/ai-notes-e2e-ios/SKILL.md)。

## CLI 直接操作授权原文件，模型只能先产出提案

[命令入口](../../apps/cli/src/main.ts) 的 `file read/show` 读取，`file propose/agent` 暂存提案，`file reject` 拒绝，`file accept` 确认后备份并写原件，`file restore` 创建并应用反向改动。`file agent` 需显式传 `--allow-model-upload`；会把所选文件路径、内容和指令交给配置的模型，但不会因此直接改原件。[原文件写入条件](data.md)与 Desktop 共用；CLI 的动作边界由[命令测试](../../apps/cli/src/main.test.ts)和[工作区测试](../../packages/local-files/src/index.test.ts)覆盖。
