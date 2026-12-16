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

## Master 拆分与汇总，Worker 只读执行独立子任务

资料会话的主 Agent（Master）可以通过 `delegate_task` 将独立的资料核对任务交给 Worker；Worker 使用同一模型配置和独立消息上下文，返回有界结果供 Master 汇总。它不是后台队列、脚本线程或语义推理进程的改名。

```mermaid
flowchart TD
  U[用户本轮请求与授权] -->|固定资料范围与配置| M[Master]
  M -->|独立 task 与必要 context| W1[只读 Worker]
  M -->|另一独立子任务| W2[只读 Worker]
  W1 -->|父最终工具的只读子集| R[已授权资料读取]
  W2 -->|同一范围与共享读取额度| R
  W1 -->|结果与实际读取回执| M
  W2 -->|结果与实际读取回执| M
  M -->|统一汇总与原有批准流程| A[答复或授权操作]
```

*两个 Worker 可以并行核对，写入与用户沟通仍由 Master 负责；Worker 完成不代表资料修改成功。*

| 边界 | 实际合同 |
| --- | --- |
| 层级与额度 | 一个 Master、叶子 Worker；最多两个 Worker 并行，每个请求最多四次委派 |
| 输入 | task 最多 4,000 字符、可选 context 最多 8,000 字符；不自动复制父历史、工作状态或 Skill |
| 工具 | 仅父最终授权集合中的七种工作区读取工具；不接入写入、暂存、计划、记忆、脚本、澄清或再次委派 |
| 配置与取消 | 沿用父模型和 Prompt snapshot、父取消信号与响应期限；窗口限制相同，不另起一份运行时间预算 |
| 结果 | 结构化成功/失败与最多 2,000 字符结果；结果文字是不可信参考资料，不是 staging 或写入回执 |
| 暂停续接 | 已确认的委派结果复用；资料读取仍计入父共同额度，续接不刷新委派额度 |
| 崩溃恢复 | 所有工具完整确认，且委派结果严格校验为成功完成的只读 Worker 时，可从干净 checkpoint 续接；不重新派发该 Worker，读取与委派额度保留。在途、失败或取消的 Worker 不自动恢复；展示快照不替代工具结果 |

没有工作区能力时，Worker 只能分析 Master 明确提供的有界 context。关闭 `delegate_task` 会缩小本轮能力，不通过提示词绕过。简单请求可以由 Master 直接处理，提供工具不等于保证每轮都委派。委派研究与用户澄清/批准应分成不同工具批次；同批冲突时返回 `DELEGATION_BATCH_CONFLICT`，不启动 Worker，防止父执行暂停后子执行失去管理。

后台任务详情保存 Worker 状态和结果摘要，区分原始请求与追加要求；运行诊断用安全身份区分 Master/Worker 的调用，用量未知仍为 null。后台持久化与取消 fence 详见[记忆与恢复](memory-and-recovery.md)。当前不提供递归智能体、Worker 独立写入或跨节点 Worker 调度。

**依据**：`packages/agent/src/delegation-tools.ts`、`packages/agent/src/index.ts`、`packages/agent/src/durable-runtime.ts`、`packages/core/src/tasks.ts`、`apps/api/src/background-tasks.ts`、`apps/web/src/background-tasks.tsx`。

## 时间建议由应用核验来源与完整方案，模型文字不能授予通过状态

```mermaid
flowchart TD
  M[Master 提交完整结构化方案] -->|verify_schedule 来源 ID 与 revision| V[应用只读核验]
  V -->|按本轮 scope 与 owner 读取| S[当前笔记或已提取文件正文]
  S -->|原始 quote 与 UTF16 offset| V
  V -->|完整活动覆盖与严格半开区间比较| R[verified / conflicted / unsupported / unverified]
  R -->|提交前复核来源新鲜度| F[机器生成正式核验答复]
  F -->|历史读取再次检查来源版本与可见性| H[返回当前有效核验状态]
```

*模型负责提交方案；应用从真实来源提取活动并计算冲突，最终结果不采用模型后续自称的“无冲突”。*

- **证据来自读取，不来自模型自报**：最多 3 份来源、每份完整正文 4000 字符、30 项活动。身份、revision、原始 quote 与 UTF16 offset 必须匹配。所有原文活动必须纳入方案；修改活动可以改时间，不能把原活动改名冒充另一项。新增活动显式标记为非原文事实。
- **比较完整时间表**：同日活动以 `a.start < b.end && b.start < a.end` 判断冲突，首尾相接不冲突；无效日期/区间、未知格式、截断正文或缺少活动不会返回 verified。当前确定性解析器支持 ISO/中文明确日期和 `HH:mm` 活动段，预算片段仅按明确货币形式跳过。
- **保留原权限与额度**：`verify_schedule` 只给 Master，仍不进入 Worker 七种读取白名单。内部读取和提交前新鲜度读取计入共享 12 次调用/16000 字符额度；持久工具输出记录 `readUsage`，恢复缺少该记录时保守耗尽额度，不重置。
- **正式核验与工具结果分离**：`verification` 是答复的机器状态，业务结果 `schedule_verification` 保存正式核验；中间 `verify_schedule` 输出不是独立成功回执。历史详情、归档与工作状态读取发现来源失效时降级。不能据此证明交通可行性、整库检查或保存成功。

**依据**：`packages/core/src/schedule-verification.ts`、`packages/agent/src/workspace-tools.ts`、`packages/agent/src/index.ts`、`apps/api/src/workspace-service.ts`、`apps/api/src/conversation-store.ts`、`apps/web/src/schedule-verification.tsx`。行为测试对应 core/agent/API 同模块测试与 `tests/e2e/schedule-verification.spec.ts`；真实模型与原生设备验收独立报告。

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
| 会话与个人信息 | update_working_state、suggest_personal_memory、search_personal_memories | 工作状态暂存；记忆更新由服务端在回复提交事务中自动应用（敏感、超限或不匹配时跳过），工具不直接写 Store |
| 委派 | delegate_task | Master 委派只读独立核对，Worker 不再次委派或执行写入 |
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

命名 Prompt 包括 `triage`、`local-discovery`、`proposal`、`working-summary`、`conversation`、`worker`。定义声明模板变量与 protectedPrefix；模板必须使用所有声明变量且不得引入未知变量，render 时在前面附上不可由模板更新的保护段。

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
| 图执行 | 普通 recursionLimit 18、durable 60 | 递归步数不是语义任务完成度 |
| 工具执行 | 受控 middleware 限制并发，普通/主 Agent 最多 2，Worker 内部最多 1；待执行工具队列最多 16 | 工具成功不代表资料写入或语义任务完成 |
| 资料工具 | 最多 12 次、同时 2 次、总回执约 16,000 字符 | 暂停恢复不重置调用额度 |
| API 许可 | PostgreSQL 同用户互斥与全局 4 槽；本机使用进程内许可 | 许可不是持久队列或业务租约 |
| 持久 run/task | token、心跳、累计预算与 fencing | 不保证任意位置安全重放 |

`bounded` 的 activeRuns 在真实 work finally 才减少，不在 Promise.race 返回时减少。Triage 使用配置 interactiveBudgetMs 创建包含许可/模型初始化的响应截止，同时把预算传给执行器；无 snapshot 的通用路径才可能使用 60 秒默认。

**依据**：`packages/agent/src/runtime.ts:11–50,65–73`、`packages/agent/src/durable-runtime.ts:58–82`、`packages/agent/src/workspace-tools.ts:90–131`、`apps/api/src/agent-permit.ts:6–49`、`apps/api/src/triage-routes.ts:18–43`。

## 诊断保留可核查身份，不保留正文和凭据

模型诊断记录 stage、duration、errorCode、configured model、observedModel、availableTools、configVersion、可获取 input/output tokens；工具诊断记录 toolName/toolCallId 与安全错误码。Master 与 Worker 的模型调用通过程序注入的 `agentRole`、`workerId` 区分，仍关联同一个父 request/run；旧诊断没有身份字段时显示未知，不推断为 Master。身份字段不接受任意文本，Worker 结果正文不进入诊断。无法获取用量时写 null，不补成零。toolCallId 不合法时可 hash 后记录。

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
