# Agent 执行以最终授权工具集合为边界，而不是依靠 Prompt 自律

当前 Agent 使用 **LangChain 工具执行与 LangGraph 持久中断原语**；应用自己决定身份、可访问资料、可写对象、批准条件和结果提交。工具目录、方法内容或模型输出都不能增加权限。本页是工具装配、Prompt、Skill、输入预算与诊断的权威说明；业务状态与恢复见[记忆与恢复](memory-and-recovery.md)。

- **工具先有合同再执行**：注册目录冻结，执行 schema 必须精确匹配，SDK 不隐式补工具。
- **能力按本轮求交集**：实际注入能力、写授权、资料范围、对话模式和禁用配置共同决定最终集合。
- **Prompt 与 Skill 固定版本**：调整受支持行为，不越过安全段、批准、revision 和 scope。
- **预算与诊断有界**：输入采用保守字节上界，已知与未知用量分开，诊断不外发内容。

## 不同入口共享执行骨架，不共享业务权限

| 入口 | 输入能力 | 结果合同 |
| --- | --- | --- |
| Triage | 仅 `classify_request` | 校验后的 category、priority、summary；不创建业务会话或记忆 |
| 整篇笔记提案 | 一个替换建议工具，当前 source 与指令 | 未应用 proposal，由 API 保存并等待用户接受 |
| 局部笔记提案 | 选中 anchors/paths 与允许的替换块 | 只针对指定块，接受时再次校验版本与媒体 |
| 资料会话 | 按场景装配 note、memory、workspace、script、clarification、plan | 工具真实回执、答复与业务结果分别处理 |
| 原文件提案/发现 | 显式授权目录、受限读取与提案工具 | 不因模型生成提案而自动写磁盘原件 |
| 通用 `runAgent` | 调用方明确提供 model、prompt、messages、tools | 不自动继承笔记、记忆、数据库或写策略 |

当前通用执行使用 `createAgent`；依赖中存在 Deep Agents 并不代表这些入口启用了其隐式文件能力。`readEphemeralFiles` 参数仍在部分调用点出现，实际 `invokeAgent` 不据此增加工具。

**依据**：`packages/agent/src/runtime.ts:65–87`、`packages/agent/src/triage.ts:13–35`、`packages/agent/src/index.ts:58–61,184–300`、`apps/api/src/agent-routes.ts:14–43`、`apps/api/src/selection-proposals.ts:32–72`。

## 最终工具集合必须同时满足目录、能力和本轮限制

| 装配步骤 | 检查内容 | 被拒绝的情况 |
| --- | --- | --- |
| 冻结注册 | 唯一合法名称、描述、Zod object、scope、write permission 标识 | 未注册、重复、冻结后修改或不完整 descriptor |
| 构造能力 | 当前入口真正提供 workspace、memory、script、durable 等能力 | 没有能力不能只凭目录启用 |
| 对话模式 | 当前关联笔记、只回答/禁止直接修改/提案请求、新成果保存条件 | 不适用或被模式关闭的工具不装配 |
| 写入授权 | 本轮 `allowWorkspaceWrites`，服务端另执行 scope 和所有权 | 目录开关不替代授权 |
| 禁用配置 | snapshot 中 disabledTools 必须是注册名称 | 未知名称错误，被禁用工具过滤 |
| 契约匹配 | 执行工具 JSON schema 与注册 descriptor 深度一致 | TOOL_CONTRACT_MISMATCH |
| Skill 依赖 | requiresTools 全部属于最终工具集合 | SKILL_INCOMPATIBLE，不调用缺失能力 |

`authorizedAgentTools` 是最后的注册交集校验；业务能力执行时仍再次检查权限。它内部允许考察注册 write descriptor，不表示调用方已经获得写授权。

`GET /api/runtime/tools` 返回 supported catalog 与配置状态，不是某轮实际模型工具集。实际可用名称由 model diagnostic 的 `availableTools` 记录。

**依据**：`packages/agent/src/tool-registry.ts:4–18`、`packages/agent/src/index.ts:66–120,285–287`、`packages/agent/src/workspace-tools.ts:82–95`、`apps/api/src/runtime-management.ts:58–59`。

## 工具目录区分资料读取、即时写入和暂存业务动作

| 工具类别 | 当前名称 | 关键合同 |
| --- | --- | --- |
| 工作区读取 | semantic_search、list_notes、read_note、read_note_structure、list_folders、list_files、read_file | 用户所有权与可选 selected scope；片段、revision、offset 不代表已读全文 |
| 工作区创建/整理 | create_note、create_folder、rename_note、move_note、rename_file、move_file | 有写授权时即时执行；仍验证目标与 revision |
| 工作区敏感修改 | trash_note、trash_file、edit_note、edit_file、batch_notes | durable 执行暂停等待明确批准后尝试 |
| 关联笔记动作 | append_to_note、undo_note_append、propose_note_changes | 暂存一个追加、撤回或提案，最终由 API 提交 |
| 局部提案 | propose_selected_changes | 受给定路径和 anchors 约束，工具不直接写入 |
| 会话与个人信息 | update_working_state、suggest_personal_memory、search_personal_memories | 工作状态暂存；个人记忆建议不直接写 Store |
| 澄清与计划 | ask_user、update_task_plan | 同一执行暂停问答；计划描述不授予权限或证明成功 |
| 脚本 | run_script | 受限 JSON 计算，可预览或有授权地保存新文件 |
| 原文件 | browse_local_files、read_local_file、propose_local_file、propose_file_changes | 仅授权根内受支持文件，不直接改原件 |
| 分类 | classify_request | 只返回结构化分类 |

注册 descriptor 中部分暂存工具为 read scope，因为它不即时修改资料；不能从这个标签推断最终业务动作永远没有副作用。实际提交和原文件确认合同见[安全](security-and-credentials.md)。

**依据**：`packages/agent/src/index.ts:66–85`、`packages/agent/src/workspace-tools.ts:18–88`、`packages/agent/src/durable-runtime.ts:17–18,46–60`。

## 常见只读表达可以收紧能力，但不是完整意图分类器

`conversationMode` 区分只回答、禁止直接写入、提案模式和保留原文但请求新成果。关联笔记默认允许暂存新内容追加；独立会话不自动写笔记。只回答/只读模式关闭相关原文能力；明确要求保存新成果且保持原文的场景可单独允许 script 保存。

规则由正则识别常见表达，不覆盖所有自然语言。业务权限必须继续靠显式授权和执行检查，不能把“用户没有说禁止”当作任意资料写入许可。长 source 只提供截断引用，不能据此生成整篇替换。

**依据**：`packages/agent/src/index.ts:100–120,184–201,244–263,277–300`。

## Prompt 版本可编辑业务段，不能编辑固定保护段

命名 Prompt 包括 `triage`、`local-discovery`、`proposal`、`working-summary`、`conversation`。定义声明模板变量与 protectedPrefix；模板必须使用所有声明变量且不得引入未知变量，render 时在前面附上不可由模板更新的保护段。

运行版本将 provider/model、预算、disabledTools 与 Prompt 模板组合成非敏感 snapshot：

```ts
// 精简版本结构；凭据不属于 snapshot。
type RuntimeSnapshot = {
  version: number;
  config: {
    provider: 'anthropic' | 'deepseek';
    model: string;
    interactiveBudgetMs: number;
    backgroundBudgetMs: number;
    maxInputTokens: number;
    maxOutputTokens: number;
  };
  disabledTools: string[];
  prompts: { version: number; templates: Record<string, string> };
};
```

激活需匹配 baseVersion，恢复旧版本产生新版本，不修改旧记录。Prompt preview 使用合成变量，不调用模型。首次请求固定 snapshot，任务上下文不可中途替换；续跑仍检查其 provider/model 与当前激活配置兼容。

默认配置对象提供 interactive 90 秒、background 600 秒、input 64,000、output 8,192；provider/model 在 API 组装时从环境选择默认。不能把类型中这些默认值直接当作所有入口的实际超时。

**依据**：`packages/agent/src/index.ts:44–51`、`packages/agent/src/prompt-catalog.ts:4–32`、`packages/agent/src/runtime-config.ts:6–21`、`apps/api/src/runtime-management.ts:27–64`、`apps/api/src/workspace-service.ts:235–253`、`apps/api/src/conversation-routes.ts:31`。

## 个人 Skill 是方法和受限内容包，不是扩权插件

| 形式 | 保存与选择 | 限制 |
| --- | --- | --- |
| 文字方法 | personal_skills：名称、instructions、revision；可手动选择、导入导出 | 内容是不可信方法，不改变系统规则 |
| 内容包 | manifest、resources、hash；定义/版本/安装记录分离 | 导入不等于安装，安装不等于本轮可用 |
| 自动匹配 | manifest matchTerms 与自动状态，匹配最终工具依赖 | 不保证任意自然语言请求都选对方法 |
| 固定快照 | 选中方法和 packageHash 随 turn options 固定 | 同 request 不能换资料、方法或写授权 |

包资源只允许 `references/`、`assets/` 下受支持类型，禁止危险路径和重复路径；每资源 ≤128,000 字节、总包 ≤512,000 字节、最多 30 资源，验证 SHA256。包声明的引擎必须包含当前使用的 langchain；声明 deepagents 不代表产品切换执行器。requiresTools 校验的是本轮最终工具集合。

UTF-8 参考作为有限 contextSources 注入，二进制仅提供 metadata；不执行资源或自动识别图像。hash 用于内容一致性，不构成作者签名。每用户最多 100 个包定义，普通文字方法也有限额。

**依据**：`apps/api/src/skill-packages.ts:10–73,84–151`、`apps/api/src/workspace-service.ts:235–253,256–316`、`packages/agent/src/index.ts:88–97`。

## 受限脚本只能计算数据，不能成为宿主执行器

脚本运行于 QuickJS 的独立 runtime/context，不暴露文件系统、网络、Shell、process 或任意宿主对象。输入必须是 JSON，代码返回同步可序列化结果；`emitFile` 只接受受支持文件名、MIME 和文本。

| 限制层 | 当前上限 |
| --- | --- |
| 每轮工具 | run_script 一次；tool 输入 code ≤20,000 字符、JSON 输入约 64,000 字符 |
| QuickJS | 16 MB 内存、1 MB stack、约 1 秒执行 interrupt |
| 外围 worker | 并发 2、最长 3 秒、受限 Node worker 内存 |
| 成果 | 最多 5 个，md/txt/csv/json/html/svg，总量 ≤1 MB |
| 保存 | saveFiles 需当前写授权；仅预览不能声称已入库 |

worker 层本身还有更大的通用 JSON 输入上限；产品工具路径使用更小的门槛。暂停恢复不重置“本轮一次”的使用额度。成果的持久 preview、receipt 与 provenance 见[资料与检索](data-and-search.md#生成成果先区分预览与保存再记录来源)。

**依据**：`packages/agent/src/script-tools.ts:5–27`、`packages/agent/src/script-sandbox.ts:10–42`、`packages/agent/src/script-sandbox-worker.cjs:9–38`、`packages/agent/src/durable-runtime.ts:58–69`。

## 输入预算保护模型窗口，但不是精确 token 或成本计量

模型调用前测量序列化 system、messages 和工具 schema 的 UTF-8 字节数，加上输出预留，作为输入 token 的保守上界；每次 wrapModelCall 还检查实际 request 的消息与工具。超过预算明确报错，不删除原始资料或业务历史。

上下文优先使用有界 source/context、工作状态和近期完成消息。较早历史通过滚动摘要；近期 assistant 也可能为满足预算转为头尾摘录，并标出原始消息 ID。完整业务档案不被摘录替换。

**依据**：`packages/agent/src/context-budget.ts:7–29`、`packages/agent/src/index.ts:126–169,264–293`。

## 执行上限、API 许可和任务租约是三种不同资源控制

| 层 | 当前行为 | 不保证什么 |
| --- | --- | --- |
| 通用 bounded | 进程内最多 4 个 work，默认 60 秒，可传预算且最大 30 分钟 | 返回取消不证明底层工作已经 settle |
| 图执行 | 普通 recursionLimit 18、durable 60，maxConcurrency 2 | 递归步数不是语义任务完成度 |
| 资料工具 | 最多 12 次、同时 2 次、总回执约 16,000 字符 | 暂停恢复不重置调用额度 |
| API 许可 | PostgreSQL 同用户互斥与全局 4 槽；本机使用进程内许可 | 许可不是持久队列或业务租约 |
| 持久 run/task | token、心跳、累计预算与 fencing | 不保证任意位置安全重放 |

`bounded` 的 activeRuns 在真实 work finally 才减少，不在 Promise.race 返回时减少。Triage 使用配置 interactiveBudgetMs 创建包含许可/模型初始化的响应截止，同时把预算传给执行器；无 snapshot 的通用路径才可能使用 60 秒默认。

**依据**：`packages/agent/src/runtime.ts:11–50,65–73`、`packages/agent/src/durable-runtime.ts:58–82`、`packages/agent/src/workspace-tools.ts:90–131`、`apps/api/src/agent-permit.ts:6–49`、`apps/api/src/triage-routes.ts:18–43`。

## 诊断保留可核查身份，不保留正文和凭据

模型诊断记录 stage、duration、errorCode、configured model、observedModel、availableTools、configVersion、可获取 input/output tokens；工具诊断记录 toolName/toolCallId 与安全错误码。无法获取用量时写 null，不补成零。toolCallId 不合法时可 hash 后记录。

Runtime diagnostics 每用户保留最多 1,000 条；写诊断失败不能改变业务操作结果。LangSmith/OpenTelemetry tracing 开关被拒绝，`traceable` 调用显式关闭 tracing。本地持久诊断与进程内 diagnostics channel 不是默认远端监控平台。

**依据**：`packages/agent/src/runtime-diagnostics.ts:7–61`、`apps/api/src/runtime-management.ts:14–16,50–65`、`packages/agent/src/runtime.ts:16–23`、`apps/api/src/conversation-metrics.ts`。

## 失败应停止扩权尝试，保留可对账的结果

| 失败 | 正确处理方向 |
| --- | --- |
| UNKNOWN_TOOL / TOOL_CONTRACT_MISMATCH | 修正注册与装配，不靠 Prompt 让模型调用未注册功能 |
| TOOL_DISABLED / SKILL_INCOMPATIBLE | 更换方法或明确调整配置，不能自动打开禁用工具 |
| CONTEXT_WINDOW_EXCEEDED | 缩小资料或拆轮次，保留原始档案 |
| WORKSPACE_CALL_LIMIT / SCRIPT_CALL_LIMIT | 下一轮继续，不能靠暂停恢复刷新额度 |
| 模型/工具错误 | 区分成功 receipt、failed/rejected 和未知状态 |
| 请求超时/取消 | 查询业务状态，不推断已成功操作被回滚 |

面向扩展的工具测试应同时覆盖 descriptor、实际装配、执行校验、恢复后的禁用/额度以及诊断最终集合；入口与测试映射见[API 与扩展](api-and-extension.md)。
