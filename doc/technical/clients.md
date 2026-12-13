# 四个客户端共享业务契约，不共享全部交互

**Web 是完整浏览器工作台，Desktop 复用随包 Web 界面并承载本机运行时，Mobile 是独立原生客户端，CLI 只处理授权磁盘原文件。** 共享 TypeScript 文档和服务合同不意味着四端功能、存储位置或验证证据完全相同。

## 数据位置先决定客户端的连接方式

```mermaid
flowchart LR
  Web[Web 浏览器] -->|同源认证请求| API[Fastify 业务 API]
  Mobile[Mobile 原生界面] -->|所选服务根地址| API
  API -->|业务事务| PG[PostgreSQL 与私有对象目录]
  Desktop[Desktop 随包界面] -->|app 协议与本机桥接| Local[本机 API worker]
  Local -->|单连接事务| PGLite[PGlite 与 profile 资料目录]
  CLI[CLI 原文件工具] -->|授权根与确认提案| Files[本机原文件与独立状态目录]
  Desktop -->|显式授权目录| Files
```

*Desktop 的默认本机空间与 Web/Mobile 的服务端空间不自动同步；远程模型推理也不改变资料的本体位置。*

| 客户端 | 当前入口 | 数据与认证 | 主要差异 |
| --- | --- | --- | --- |
| Web | `apps/web/src/App.tsx` | 同源 session；服务端 API 和数据库 | 全资料工作台、版本、语义索引、内容包与运行配置 |
| Desktop | `apps/desktop/src/main.ts` | 默认 `app://notes/`、本机 identity、profile PGlite | 系统钥匙串、本机原文件、独立运行与完整空间迁移 |
| Mobile | `apps/mobile/App.tsx`、`apps/mobile/index.ts` | 所选服务地址；原生凭据存储 | 原生媒体与系统分享、显式手动保存；部分管理入口不同 |
| CLI | `apps/cli/src/main.ts` | 显式目录与独立状态，不连接完整笔记 API | read/propose/agent/show/accept/reject/restore |

## Web 通过保存队列保护人工草稿

编辑器使用 Tiptap/ProseMirror，结构合同来自 `packages/core`。图片、音频、表格和文本是文档节点，不把 HTML 当作权威笔记存储。

- `apps/web/src/save-queue.ts` 串行保存同一笔记；下一次写入使用上次成功 revision。
- 切换笔记、改变视图或发起相关操作前先 flush；失败保留草稿，不以跳转代替保存。
- Agent 返回笔记更新时，若仍有未保存人工草稿，显示冲突并支持另存，不静默覆盖。
- 来源引用、版本下载和视觉预览绑定指定 revision；来源回收、失效或无权读取时不偷偷换为最新版本。
- 资料库操作与助手、任务、运行管理是独立状态模块。批量响应逐项对账，不将部分成功包装成全部成功。

主要源码：`apps/web/src/App.tsx`、`editor.tsx`、`save-queue.ts`、`library.tsx`、`assistant.tsx`、`background-tasks.tsx`。

## Web 与随包 Desktop 展示过程，但只信正式业务结果

助手默认支持流式回显：Master 部分正文、工具开始/结束和 Worker 状态来自真实事件；刷新和重连读取持久事件，不重复执行已受理请求。关闭流式或连接不可用时，保留 JSON/状态轮询兜底；导航断开读取不等于取消任务。

| 内容 | 当前呈现 | 权威边界 |
| --- | --- | --- |
| Master / Worker 正文 | 安全 Markdown，禁用原始 HTML 和远程图片；宽表格在自身容器滚动 | 部分输出标为尚未提交，不另存成正式回复 |
| Worker 子任务 | 有界短标题、可展开任务摘要、状态和最终结果；完成父消息以持久快照为准 | 只读研究完成不代表修改或保存成功 |
| 时间建议 | 显示机器核验状态、完整结构化时间表、冲突、限制和来源版本 | 只覆盖所列来源；来源变化降级，模型自称“无冲突”不授予通过 |
| 写入与批准 | 沿用原有回执、确认和失败状态 | 工具调用结束或用户批准不代表业务已提交 |

Desktop 复用这些 Web 组件，本机协议通过受控 IPC 将响应头和正文分块交给界面；不新增 HTTP 监听端口。只有受支持的会话 POST 与事件重放 GET 在协商 SSE 后启用分块路径，普通请求保持原有 JSON 行为。Mobile 是独立客户端，不能从共享类型推导它已有相同流式或卡片交互。

### Desktop 的读取结束与执行结束是两个独立条件

```mermaid
flowchart TD
  UI[随包 Web 界面] -->|app 协议请求 / 按需 pull| M[主进程有界 ReadableStream]
  M -->|stream request / 单个读取额度| W[本机 API worker]
  W -->|payloadAsStream 注入，不监听端口| API[Fastify 与本机 PGlite]
  API -->|响应头与可读正文| W
  W -->|stream-start / 有序分块| M
  M -->|按需交付正文| UI
  UI -->|离开页面或关闭读取| C[stream-cancel]
  C -->|只结束读取器| W
  API -->|已受理执行的 promise 真正结束| E[stream-operation-end]
  E -->|标记业务执行结束| G[主进程请求槽]
  W -->|读取结束或已脱离| G
  G -->|两项条件均满足才释放| R[可接收下一请求]
```

*分块读取可以先结束，已受理执行也可以先结束；只有两者都结束才释放持有的请求额度，不把关闭页面当作取消业务。*

- **数据有界**：单块最多 64 KiB，主进程以字节计量队列，worker 只有单个读取额度；序号错误、超长块或异常响应保守终止读取。主进程与 worker 保留八个请求额度，原上传上限不变。
- **执行有独立生命周期**：关闭读取仅发 `stream-cancel`；已受理 POST 的执行与请求槽保持到实际 promise 结束。用户明确取消任务、模型配置停用、运行时关闭或原有请求期限触发时，仍可中止执行。
- **兼容路径不删除**：普通 JSON 请求、SSE 协商返回 JSON、事件重放与正式业务回执继续使用；无模型配置时不伪造答复。分块响应不是修改成功凭证。
- **验证分层**：跨进程行为测试与真实 Electron 开发窗口使用生产 IPC 和测试专用合成 runtime；生产包独立运行另验。合成模型窗口不等于实际 provider、签名或下载产物已验收。

桥接依据：`apps/desktop/src/api-process.ts`、`api-worker-runtime.ts`、`api-worker.ts`、`runtime.ts`、`apps/api/src/conversation-routes.ts`。行为测试：`apps/desktop/src/api-process.test.ts`、`api-worker.test.ts`、`tests/desktop-stream-ipc.test.ts`；显式开发窗口验收：`tests/desktop-stream.smoke.ts`。

主要源码：`apps/web/src/agent-stream.ts`、`stream-reply.tsx`、`worker-cards.tsx`、`worker-title.ts`、`markdown.tsx`、`schedule-verification.tsx`。事件与业务提交合同见[Agent API](../architecture/agent-api.md#流式事件只负责展示最终提交仍是权威结果)；机器核验合同见[受控 Agent](agent-runtime.md#时间建议由应用核验来源与完整方案模型文字不能授予通过状态)。

## Desktop 用跨进程隔离承载本机能力

Desktop 主进程负责应用协议、菜单、受约束 IPC、profile 生命周期和系统钥匙串。业务 API 和文件任务运行在受控 worker 中；renderer 不直接取得宿主 Shell 或任意磁盘能力。

| 边界 | 当前设计 | 失败时的保守行为 |
| --- | --- | --- |
| 启动 | 默认随包界面与本机 API；只有显式远程模式才初始化远程认证客户端 | 本机 API 不可用时提示重新连接，不把失败导向云端注册 |
| 数据库 | PGlite 先 ready，再建立单连接池；事务复用同一 client | 不在事务里重新向 pool 借连接 |
| 刷新与取消 | 普通刷新断开界面等待，服务端持久回合继续 | 停用模型、超时或关闭运行时才取消；提交时再检查取消 |
| 密钥 | 进程环境或按 profile 隔离的系统钥匙串；UI 不回显 Key | worker 更新失败时停用 AI，不以“钥匙串已保存”证明可调用 |
| 原文件 | 显式目录授权、差异预览、系统确认、冲突复核 | 撤销授权停止任务；外部修改时拒绝覆盖 |
| 迁移 | 仅备份关闭 profile 的 workspace，恢复到新目标 | 不迁移密钥、Cookie 或原文件目录授权 |

主要源码：`apps/desktop/src/main.ts`、`runtime.ts`、`api-process.ts`、`api-worker.ts`、`file-worker.ts`、`contracts.ts`、`workspace-transfer.ts`。

## Mobile 用原生操作替代浏览器交互

Mobile 使用 Expo/React Native，不是把 Web 工作台套进 WebView。服务地址在首屏明确选择；正式模式要求 HTTPS，开发 HTTP 只放行受支持的本地/模拟器地址。

- 纯文本笔记可以替换；已有富文档主要允许追加，避免轻量编辑器破坏未理解的结构。
- 用户点击保存，先上传附件再 PATCH 笔记；两步不是客户端事务。冲突、超时和断网时保留或复制草稿，并核查服务端结果。
- 当前内存草稿不是离线数据库；不能承诺系统杀进程后恢复所有未保存内容。
- 支持资料库基本操作、文字 Skill、参考范围、批准、后台任务与个人记忆；不承诺具备 Web 所有版本、内容包和运行管理入口。
- 系统导出使用临时缓存与分享面板。打开面板不等于用户已保存成功。

主要源码：`apps/mobile/src/client.ts`、`document.ts`、`MaterialsScreen.tsx`、`ConversationScreen.tsx`、`TaskScreen.tsx`、`RunControls.tsx`。

## CLI 不提供完整工作台或隐式写入

`pnpm cli --help` 是权威命令目录。`agent` 必须显式允许模型上传；`propose` 与 `agent` 生成差异，不替换原件；`accept` 才在安全条件下写入。恢复仍需当前状态、原件指纹和授权检查。

目录状态放在授权根之外；不要把其他设备的凭据或目录授权当作笔记数据一起迁移。底层保证与不能保证的外部写入竞争见[权限与凭证](security-and-credentials.md)。

## 客户端验收按载体分别报告

| 验收 | 当前入口 | 不应推导的结论 |
| --- | --- | --- |
| Web 真实浏览器旅程 | `pnpm verify` 的 `web-browser` | 真实麦克风、原生设备、模型质量全部通过 |
| Desktop 指定实际包 | `standalone.smoke.ts`、`native.smoke.ts`、`migration.smoke.ts` | unsigned 开发包已完成签名、公证与正式升级 |
| Windows x64 实际包 | `windows.smoke.ts` 与同 `.exe` 的迁移脚本 | 已有正式安装器、系统凭据全链路或物理音频认证 |
| Mobile 状态与组件 | Mobile 独立测试、原生驱动测试、组件脚本 | Android/iPhone 真机或签名安装包已验收 |
| Mobile 专用设备 | `pnpm native:doctor` 后指定平台验收脚本 | 使用默认设备或其他人的 profile 也安全 |

构建命令、环境与分发限制统一见[工程与交付](engineering-and-operations.md)。用户操作见[使用手册](../guide/index.md)。
