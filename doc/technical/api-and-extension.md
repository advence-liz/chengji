# API 复用业务服务与能力接口，扩展必须保持数据、授权和恢复合同

当前后端以 **Fastify 组装、Zod 契约、pg 事务、明确能力注入和 SQL 持久任务**实现个人资料业务。新增能力不应只增加一个模型工具或客户端按钮，而要同步对应 schema、注册目录、执行权限、状态与验证映射。本页是 API、数据库、扩展和维护入口的权威说明。

- **入口与业务分开**：createApp 提供基础业务服务，主入口显式注册 Agent 和可选静态网页。
- **接口按责任分族**：资料、检索、会话、执行、配置与方法分别维护合同。
- **扩展使用已有接口**：模型、工作区、脚本、embedding、checkpointer 与任务回调可注入，不能隐式继承权限。
- **门禁有可执行映射**：模块检查、全量非付费检查、设备和真实模型验收分别说明。

## 主入口注册 Agent，createApp 管理基础业务与资源

| 入口/模块 | 当前职责 |
| --- | --- |
| `apps/api/src/main.ts` | 调用 createApp，注册 Agent routes，可选静态 Web，启动服务并处理关闭信号 |
| `apps/api/src/app.ts` | database/auth、迁移、requireUser、基础笔记/目录/附件/资料/索引/配置/方法接口，组装 ApiServices |
| `apps/api/src/agent-routes.ts` | 注册会话、Triage、局部提案和整篇提案；注入模型工厂 |
| `apps/api/src/conversation-routes.ts` | 会话、个人记忆、run、后台任务、workspace/script 能力的连接 |
| `apps/api/src/store.ts` | 笔记、版本、媒体引用、提案及共用 transaction |
| `packages/core/src` | 跨业务入口的数据与输入契约 |
| `packages/agent/src` | 受控工具和 SDK 执行，不直接持有业务 SQL 写权限 |
| `packages/local-files/src` | 独立授权原文件工作区，不通过数据库笔记 API |

createApp 的调用方若不提供 `registerRoutes`，不能默认认为所有 Agent routes 已注册。注入 pool 时由调用方管理 pool 生命周期；内部创建的 pool 在 app close 时关闭。localIdentity 只接受显式嵌入式 pool。

**依据**：`apps/api/src/main.ts:1–12`、`apps/api/src/app.ts:37–58,81–135,201–207,258–259`、`apps/api/src/agent-routes.ts:14–49`、`apps/api/src/conversation-routes.ts:24–56`。

## 接口族按责任演进，不把所有功能塞入会话路由

下表是研发导航，不是独立替代源码的 OpenAPI 定义。详细 body/query 的边界以各路由的 strict schema 为准。

| 接口族 | 主要端点 | 合同所在文档 |
| --- | --- | --- |
| 身份与探针 | `/api/auth/*`、`/api/auth/providers`、`/api/health`、`/api/readiness` | [安全](security-and-credentials.md)、本页运行探针 |
| 笔记 | `/api/notes`、`/api/notes/:id`、`lookup`、`versions`、`versions/:revision/restore` | [资料](data-and-search.md) |
| 笔记提案 | `/api/notes/:id/agent`、`proposals`、`/api/proposals/:id/accept`、`reject` | [安全](security-and-credentials.md) |
| 局部候选 | `/api/notes/:id/selection-proposals`、`/:proposalId/accept` | [记忆与恢复](memory-and-recovery.md) |
| 目录与混合整理 | `/api/folders`、`/api/folders/:id`、`/api/materials/batch`、`/api/notes/batch` | [资料](data-and-search.md)、[安全](security-and-credentials.md) |
| 媒体附件 | `/api/assets`、`/api/assets/:id` | [安全](security-and-credentials.md) |
| 统一资料 | `/api/materials` | [资料](data-and-search.md) |
| 文件库 | `/api/library/files`、`/:id`、`source`、`content`、`replacement`、`versions`、`restore`、`permanent` | [资料](data-and-search.md) |
| 上传与提取 | `/api/library/uploads/:id`、`upload-sessions`、`/:id/parts/:index`、`/:id/complete`、`files/:id/extraction` | [资料](data-and-search.md) |
| 导出与来源 | `files/:id/export`、`provenance`、`/api/library/backup`、`restore` | [资料](data-and-search.md) |
| 成果预览 | `/api/library/generated-previews/:previewId/:index`、`/content` | [资料](data-and-search.md) |
| 工作区读取 | `/api/workspace/search`、`sources/:kind/:id`、`receipts` | [资料](data-and-search.md) |
| 语义索引 | `/api/workspace/semantic-index`、`semantic-search` | [资料](data-and-search.md) |
| 会话与历史 | `/api/conversations`、`/:id`、`messages`、`archive`、`working-state`、消息另存/撤回 | [记忆与恢复](memory-and-recovery.md) |
| 执行 | `/api/runs`、`/:id`、`resume`、`cancel` | [记忆与恢复](memory-and-recovery.md) |
| 后台任务 | `/api/tasks`、`/:id`、`events`、`followups`、`cancel`、`retry` | [记忆与恢复](memory-and-recovery.md) |
| Triage | `/api/agents/triage` | [Agent](agent-runtime.md) |
| 运行配置 | `/api/runtime`、`tools`、`versions`、`restore`、`prompts`、`prompts/preview`、`diagnostics` | [Agent](agent-runtime.md) |
| 文字方法 | `/api/skills`、`import`、`/:id/export` | [Agent](agent-runtime.md) |
| 内容包 | `/api/skill-packages`、`import`、`/:id/install`、更新、installation 配置/卸载、export | [Agent](agent-runtime.md) |

**依据**：`apps/api/src/app.ts:158–258`、`apps/api/src/note-routes.ts:11–92`、`apps/api/src/file-organization.ts`、`apps/api/src/library.ts:287–487`、`apps/api/src/library-processing.ts:134–233`、`apps/api/src/conversation-routes.ts:117–170`、`apps/api/src/agent-runs.ts:122–151`、`apps/api/src/background-tasks.ts:346–450`、`apps/api/src/runtime-management.ts:56–66`、`apps/api/src/skill-packages.ts:144–166`。

## 输入一致性字段各有用途，不能统一成一个通用版本号

```ts
// 示例字段形态，不是所有端点共同接受的 body。
type NoteUpdate = {
  baseRevision: number; // 正整数；匹配当前笔记 revision
  title?: string;
  document?: DocumentNode;
  folderId?: string | null;
  starred?: boolean;
};

type ConversationTurn = {
  requestId: string; // UUID；重放保持原请求内容与授权
  content: string;
  retry?: boolean;  // 显式失败重试，不是普通重复发送
};

type Resume =
  | { pendingId: string; decision: 'approve' | 'reject' }
  | { pendingId: string; answer: string };

type RuntimeActivation = {
  baseVersion: number; // 当前配置版本
  config?: RuntimeConfig;
  disabledTools?: string[];
  prompts?: Record<string, string>;
};
```

- baseRevision 保护具体 note/file/skill 更新，不代表 request 幂等。
- requestId 固定输入、上下文选择和授权；operation/toolCallId、fingerprint 防止同请求内不同副作用重放。
- pendingId 对应单个中断，不可拿旧确认恢复新执行。
- conversation 管理使用 baseUpdatedAt 的数据库时间比较；不是 note revision。
- runtime baseVersion 对应按用户的配置版本；恢复配置产生新 version。
- 普通列表、offset 分页、游标归档、recent view 返回不同结构，不能假定统一分页模型。

**依据**：`packages/core/src/index.ts:116–142`、`apps/api/src/conversation-store.ts:151–185`、`apps/api/src/conversation-management.ts:8–28`、`apps/api/src/agent-runs.ts:89–99`、`apps/api/src/runtime-management.ts:27–46`、`apps/api/src/workspace-service.ts:235–242`。

## 统一错误封装保留业务码，但不会自动替调用方解决冲突

| 类别 | HTTP/业务行为 | 调用方责任 |
| --- | --- | --- |
| 认证失败 | UNAUTHORIZED | 重新获得有效身份，不另传 userId |
| 输入错误 | Zod 统一 INVALID_REQUEST | 依据 schema 修正输入 |
| 无权或不存在 | 通常 NOT_FOUND，也有 scope 403 | 不猜测外部对象或扩大授权 |
| 版本/请求冲突 | 常见 409 与明确业务码 | 重新读取/核查原请求，不能盲覆盖 |
| 资源已满 | AGENT_BUSY、TASK_QUEUE_FULL 等快速拒绝 | 有界等待或用户选择，不无限并发 |
| 取消/失租/未知 | 查询相应 run/task/message/receipt | 不把超时当作无副作用 |
| 非预期异常 | 通用 INTERNAL_ERROR | 诊断业务状态，避免泄漏底层配置 |

默认 Fastify bodyLimit 为 2 MB，具体上传、restore 等端点可单独设置；multipart 总体 fileSize 限制不是所有业务文件路径的可接受大小。敏感读/下载使用 private/no-store 与 nosniff；具体响应以所属路由为准。

**依据**：`apps/api/src/app.ts:140–146`、`apps/api/src/library.ts:294,408–413,487`、`apps/api/src/library-processing.ts:184–187`、`apps/api/src/generated-files.ts:43–50`。

## 数据库按业务责任分表，派生数据不替代原始事实

| 数据域 | 主要表 | 关系与用途 |
| --- | --- | --- |
| 身份 | Better Auth 管理的 user/account/session 等 | 为 API 提供认证身份，OAuth 准入由策略限制 |
| 笔记与目录 | folders、notes、note_versions、assets | 当前正文、版本与私有媒体引用 |
| 提案 | proposals、selection_proposals | 待确认更改与接受快照 |
| 会话 | agent_conversations、agent_messages、agent_working_checkpoints | 业务归档与有界工作状态 |
| 个人记忆 | personal_memories | user/key 唯一、持久事实与偏好；自动更新结果随消息保存，可手工管理 |
| 工作区执行 | agent_turn_options、agent_workspace_receipts | 固定输入授权与幂等操作回执 |
| 文件库 | library_files、library_file_versions | 元数据、原件 object key、解析文本和历史快照 |
| 上传/提取 | library_uploads、upload_sessions、upload_parts、extraction_jobs | 上传状态、分片、owner 与租约 |
| 语义索引 | semantic_sources、semantic_chunks、semantic_index_jobs | model/revision 下的派生向量与覆盖状态 |
| 成果 | library_generated_previews、library_generated_receipts、library_read_sources、library_file_provenance | 未保存预览、幂等保存与来源关系 |
| 配置 | runtime_versions、runtime_active、runtime_diagnostics | 非敏感版本、当前激活与有界诊断 |
| 方法 | personal_skills、skill_package_definitions/versions/installations | 文字方法与内容包状态 |
| 持久执行 | agent_runs、agent_graph_checkpoints、agent_graph_writes | owner、预算、interrupt 与 graph 状态 |
| 后台编排 | background_tasks、background_task_events、background_task_followups | 持久队列、事件和追加要求 |

表名省略的前缀以 migration 源码为准，例如分片表为 `library_upload_sessions/library_upload_parts`。所有权以应用查询限定；版本、receipt 和 checkpoint 有自己的唯一键，不应只靠单个物理 UUID 隔离。

**依据**：`apps/api/src/store.ts:6–18`、`apps/api/src/conversation-store.ts:7–22`、`apps/api/src/personal-memory.ts:27–39`、`apps/api/src/workspace-service.ts:29–39`、`apps/api/src/library.ts:32–60`、`apps/api/src/library-processing.ts:20–25`、`apps/api/src/semantic-search.ts:37–47`、`apps/api/src/generated-files.ts:18–25`、`apps/api/src/runtime-management.ts:16`、`apps/api/src/skill-packages.ts:45–52`、`apps/api/src/agent-runs.ts:26–37`、`apps/api/src/agent-checkpoints.ts:7–15`、`apps/api/src/background-tasks.ts:51–73`。

## PostgreSQL 会话锁要求 direct connection，PGlite 依旧是独立空间

服务端使用 `pg` 连接池、手写 SQL 与 transaction；不是因依赖存在 Drizzle 就采用它作为业务 ORM，也不是因存在 pg-boss 就使用它作为当前任务队列。

连接配置拒绝 pooler host；非本机启用证书校验 TLS，只允许支持的 sslmode/channel_binding 参数。原因是 migration 与 Agent permit 使用 session advisory lock，事务池化不能提供同样会话语义。

服务端启动对认证 migration 与业务 schema 使用专用连接和 migration advisory lock；基础 schema 迁移完成后再注册路由。共享 transaction 只覆盖借出的 SQL client，不涵盖模型、宿主文件系统或全部任务生命周期。新增 migration 不能放到锁释放后的路由注册中偷跑 DDL。

桌面本机注入 PGlite pool 和 localIdentity，使用独立数据实例；本机 Agent permit 用进程内控制，不占单连接池做长时间 session lock。迁移和回滚边界见[安全](security-and-credentials.md#业务数据迁移不携带凭据也不覆盖已有空间)。

**依据**：`apps/api/src/database-config.ts:1–16`、`apps/api/src/app.ts:81–135`、`apps/api/src/store.ts:31–43`、`apps/api/src/agent-permit.ts:6–49`。

## 扩展使用能力接口，但业务策略仍由调用方承担

```ts
// 精简的能力边界；参数完整类型以对应源码为准。
interface WorkspaceCapability {
  execute(
    operation: WorkspaceOperation,
    signal: AbortSignal,
    metadata?: { toolCallId: string },
  ): Promise<unknown>;
}

type SemanticEmbedder = (
  texts: string[],
  signal: AbortSignal,
) => Promise<number[][]>;

type ScriptCapability = (
  input: ScriptToolInput,
  signal: AbortSignal,
) => Promise<unknown>;
```

| 扩展点 | 可替换什么 | 不能省略什么 |
| --- | --- | --- |
| AppOptions pool/dataDir/localIdentity | 宿主与数据实例、测试注入 | ownership、资源生命周期与迁移 |
| AppOptions registerRoutes | 新接口组合 | requireUser、schema、错误映射和验证 |
| modelFactory/BaseChatModel | 合成模型或受支持模型初始化 | 显式付费授权、预算、tracing 与凭据边界 |
| WorkspaceCapability | 业务资料工具实际执行 | scope、revision、run fence、幂等 receipt |
| ScriptCapability | 脚本执行与成果提交连接 | 受限 runtime、save grant、preview/receipt |
| SemanticEmbedder | 测试 embedding 或适配实现 | 固定向量契约、模型身份、索引版本与取消 |
| BaseCheckpointSaver | 图状态保存 | user/thread 隔离、owner fencing、pending writes 与状态大小 |
| TaskServices callbacks | 执行、取消、恢复与预算选择 | 持久队列一致性、安全恢复和有限并发 |

新增 read tool 先定义契约、注册 descriptor、实现能力和结果来源，再接装配。新增 write tool 还要定义是否批准、revision、receipt、取消/重试、恢复支持与部分成功；不能默认加入自动恢复 allowlist。

**依据**：`apps/api/src/app.ts:37–58`、`packages/agent/src/workspace-tools.ts:58–60`、`packages/agent/src/script-tools.ts:5–8`、`apps/api/src/semantic-search.ts:22–24,159`、`apps/api/src/agent-checkpoints.ts:17–22`、`apps/api/src/background-tasks.ts:20–32`、`apps/api/src/task-recovery.ts:9–30`。

## 存活、就绪与模型可用性是不同探针

`/api/health` 表示 API 存活；`/api/readiness` 检查数据库与后台 worker readiness，数据库查询有 2 秒超时，ready 时 200、不 ready 时 503。它不验证模型凭据、外部 provider、原生 embedding 或语义任务质量，也不调用付费模型。

模型默认开关、实际工具诊断和索引状态分别承担对应判断，不要为了“健康检查”主动执行一轮模型或创建资料。

**依据**：`apps/api/src/app.ts:161`、`apps/api/src/runtime-management.ts:66`、`packages/agent/src/model.ts:3–8`。

## 维护目录与验证映射是可执行的交付入口

| 入口 | 当前用途 | 不能代替什么 |
| --- | --- | --- |
| `pnpm maintain --list` | 模块、源码、检查、启动、打包、操作和前提目录 | 不运行模块验收 |
| `pnpm maintain check <module>` | 指定模块测试，加适用 typecheck/lint/安全旅程 | 不等于全量项目门禁 |
| `pnpm verify --list` | automatic steps、流程映射和 explicit acceptance | 不代表这些流程已通过 |
| `pnpm verify` | 串行全量非付费检查，失败停止并记录 report.json | 不替代设备、真实模型或下载包验收 |
| `pnpm exec tsx scripts/evaluate-agent.ts` | 单独授权的真实模型质量评估 | 非付费合成测试不能证明其结果 |

模块目录包含 core/local-files、api、agent、cli、宿主与 operations；全量验证包括根测试、Mobile 独立 tests/types/lint、原文件旅程、Web 构建与隔离浏览器回归。验证环境移除真实 model/auth/database 凭据，关闭模型与 tracing，指定测试数据库只能是本地地址。

离线语义验收还依赖校验过的本地模型资产；资产缺失时真实 native/浏览器语义旅程可能显式跳过，不能用关键词替代来称“语义已验”。本组文档没有执行全量检查，不记录旧阶段的通过状态。

**依据**：`scripts/maintain.ts:8–49`、`scripts/verify.ts:9–29,33–63,66–78`、`.claude/skills/ai-notes-maintain/SKILL.md`。

### 关键行为对应专门测试，不只靠 smoke 启动

| 合同 | 主要测试入口 |
| --- | --- |
| 资料、版本与混合列表 | `apps/api/src/materials.test.ts`、`library.test.ts`、`library-versions.test.ts` |
| 上传与解析 | `apps/api/src/document-extraction.test.ts`、`tests/e2e` 中上传资料旅程 |
| 语义索引与来源定位 | `apps/api/src/semantic-search.test.ts`、`tests/semantic-native-lifecycle.test.ts`、`tests/semantic-runtime-package.test.ts` |
| 工具目录与最终集合 | `packages/agent/src/tool-registry.test.ts`、`managed-entrypoints.test.ts`、`workspace-tool-config.test.ts` |
| Prompt/预算/诊断 | `packages/agent/src/prompt-catalog.test.ts`、`context-budget.test.ts`、`apps/api/src/runtime-management.test.ts` |
| 方法与内容包 | `apps/api/src/skill-packages.test.ts`、`packages/agent/src/workspace-tools.test.ts` |
| durable、run 与 checkpoint | `apps/api/src/agent-runs.test.ts`、`agent-checkpoints.test.ts`、`durable-conversation.test.ts` |
| 三层记忆与业务提交 | `apps/api/src/conversation-memory.test.ts`、`conversation-transactions.test.ts`、`personal-memory.test.ts` |
| 后台与自动恢复 | `apps/api/src/background-tasks.test.ts`、`background-followups.test.ts`、`task-recovery.test.ts` |
| 成果与导出 | `apps/api/src/generated-files.test.ts`、`library-export.test.ts` |
| 原件冲突保护 | `packages/local-files/src/index.test.ts`、`readonly.test.ts`、`precommit-race.test.ts`、`tests/local-files.smoke.mjs` |

这些路径用于定位行为测试，不是本轮运行结果。新增流程需同步 verify flows 和受影响模块测试；界面、原生架构、包来源与真实模型仍按各自验收入口报告。

## 开源原语与产品合同需要分别保留归属

| 依赖/资源 | 当前用途或边界 | 许可归属 |
| --- | --- | --- |
| LangChain、LangGraph、checkpoint | 工具执行、middleware、中断和 checkpoint 原语 | MIT |
| Better Auth 及宿主插件 | 认证与受支持宿主集成 | MIT |
| PGlite | 本机嵌入式 PostgreSQL 语义 | Apache-2.0 |
| Transformers.js、固定语义模型 | 本地 tokenizer、模型资产与 embedding | Apache-2.0；模型 manifest/hash 单独校验 |
| ONNX Runtime | 离线模型原生推理，线程与子进程生命周期受控 | MIT |
| PDF.js | PDF 文本解析 | Apache-2.0 |
| Mammoth | DOCX raw text | BSD-2-Clause |
| ExcelJS、fast-xml-parser、yauzl | 表格、Office XML 与受限 ZIP 解析 | MIT |
| QuickJS Emscripten/WASM 组件 | 隔离 JavaScript 计算 | 保留包内 MIT 许可与上游声明 |
| docx、PDFKit | DOCX/PDF 生成 | MIT |
| Noto CJK 字体 | PDF 文字输出资源 | SIL Open Font License 1.1 |
| Deep Agents、Drizzle、pg-boss | 在依赖清单中；当前核查的受控执行、业务 SQL、队列未因此采用其实现 | 保留各依赖原始 license/notice，不据此宣称功能已接入 |

安装包的许可证字段可作为依赖归属入口，但迁移/分发仍需保留实际 LICENSE/NOTICE、模型与字体资源声明，不能将 SDK、解析器或模型整体表述为自研。本表不是全部传递依赖法律审计。

**依据**：`package.json`、`pnpm-lock.yaml` 及对应依赖包元数据；`packages/agent/src/runtime.ts:65–73`、`packages/agent/src/quickjs-runtime.cjs:2–11`、`apps/api/src/document-extraction-worker.mjs:8–9,92–170`、`apps/api/src/library-export-worker.mjs`、`apps/api/src/semantic-search.ts:12–20,112–120`、`apps/api/src/semantic-worker.mjs:13–26`、`packages/core/resources/NotoSansCJK-LICENSE:1–8`。
