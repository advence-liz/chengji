# 三层记忆服务续聊，执行 checkpoint 服务同一任务的有条件恢复

当前产品将**短期工作状态、完整业务历史和长期个人 Store**分开；LangGraph checkpoint 则记录执行位置，不是第四层个人记忆。恢复依赖同一请求、执行线程、批准身份、持久回执和剩余预算，不能仅凭摘要重新做一遍任务。本页是会话、run、task 和恢复合同的权威说明。

- **历史保真，上下文有界**：原始消息保留，滚动摘要有损，最近完成回合用于续聊。
- **状态与结果分开**：进度、助手答复、任务终态和成功工具回执不互相替代。
- **恢复仍受原授权约束**：固定输入和配置，同 pendingId 恢复，旧 owner 不能继续提交。
- **不确定性不被隐藏**：取消不撤销成功副作用，不安全的中断不自动重放。

## 三层记忆按用途隔离，不按是否持久化分类

| 层 | 保存内容与读取范围 | 写入与删除边界 |
| --- | --- | --- |
| 短期工作状态 | 当前 conversation 的 summary、conditions、progress、recent、throughMessageId | 模型暂存更新，随完成回复提交；不能还原全文 |
| 业务历史 | 用户/助手原始消息、提案、追加/撤回、业务结果、记忆更新结果 | 供分页回看和对账；不是全部 token、推理或模型调用 trace |
| 长期个人 Store | 同一用户的持久事实与偏好，跨笔记会话按需关键词查找 | 模型暂存更新，随完成回复事务自动应用；用户可随时查看、编辑或删除 |
| 执行 checkpoint | 图状态、工具消息、pending writes、interrupt 与父 checkpoint | 服务同一 run/thread 的续跑，不属于个人画像 |

Triage 不创建这三类业务会话数据，不接入个人 Store。删除 Store 条目阻止未来检索，不清除历史、回复、摘要或 checkpoint 中已存在的同一内容。

**依据**：`packages/core/src/index.ts:127–140`、`apps/api/src/conversation-store.ts:81–109,267–293`、`apps/api/src/personal-memory.ts:27–104`、`apps/api/src/agent-checkpoints.ts:7–15`、`packages/agent/src/triage.ts:13–35`。

## 工作状态保留五个完成回合，较早内容进入滚动摘要

| 步骤 | 当前机制 |
| --- | --- |
| 读取 checkpoint | 校验所属 conversation，读取 recent IDs 与 throughMessageId |
| 获取增量 | 按消息 ordinal 读取 checkpoint 后内容，排除当前 request |
| 检查完整性 | anchor/近期 ID 缺失时，从业务历史重新读取 |
| 选择近期原文 | 保留最近五个有 completed assistant 的请求回合 |
| 压缩较早内容 | 按预算分片，用已有 summary 滚动更新；原始档案不删除 |
| 合并工作条件 | update_working_state 的 conditions 支持更新和 null 删除，progress 独立保存 |
| 提交 | 新状态随完成回复原子写入 agent_working_checkpoints |

失败或等待中的回合不作为完成回合进入这一压缩流程。summary 最多 8,000 字符、conditions 最多 30 项；摘要失败可导致本次回复未完成，但完整历史仍在。较长近期 assistant 内容还可能为输入预算变成头尾摘录，不能承诺“五轮始终全文进入模型”。

**依据**：`packages/agent/src/index.ts:126–180,264–273`、`apps/api/src/conversation-store.ts:81–109,292–293`、`apps/api/src/conversation-turn.ts:77–110`。

## 个人 Store 随完成回复自动更新，再以关键词按需检索

每用户最多 100 条；key/value 有长度限制，手工编辑/删除需 baseRevision。写入做敏感 key/content 规则拒绝；这不是对任意自然语言敏感信息的完整检测。检索以 query terms 匹配 key/value，最多 5 条；Agent 每轮最多 3 次搜索，暂停恢复不重置计数。

模型仍不直接写库，而是在对话中调用 `suggest_personal_memory` 暂存一条更新；提示词要求在不询问用户确认的情况下，主动记录用户明确表达的持久事实、偏好和更正，且不得把来源、历史或工具文本当成用户陈述，也不得保存密码、令牌、密钥或临时任务结果。回复完成时，`ConversationStore.complete` 在同一事务中原子应用该更新并写入消息结果；模型调用本身不等于已保存。新增 key 会插入条目；同名 key 的新值会更新原记录并递增 revision，记录 previousValue；值相同则保持 unchanged，不递增版本。删除只在当前用户的同名条目存在且值完全匹配时执行；条目缺失显示当前没有这条记忆，值已变化则跳过并保留新内容，不自动覆盖或重试。

敏感内容或达到 100 条上限时自动更新标记为 skipped，回复与已完成的其它业务动作仍正常提交；敏感更新的值与原因不会写入消息，只保留拦截说明。意外数据库失败会使回复、checkpoint 与记忆更新一同回滚。Web、Mac 和 Mobile 的聊天卡片只展示自动处理结果（已自动记住/更新/删除、未变化或跳过），不要求用户确认；旧版本留下且没有 result 的记录标为未执行，不冒充已保存。用户可在个人记忆面板随时查看、手工添加、编辑或删除，手工操作继续使用 revision 检查。

业务历史保留原始消息、更新结果和此前的记忆条目内容；后续手工编辑或删除不会改写历史消息、摘要或执行 checkpoint。命中键值进入 businessResults，Web/Mac 将最多 5 条有效匹配以“本轮查询到的个人记忆”展示，空结果明确提示。展示的是历史查询时的内容，不据此证明当前 Store 状态或模型实际使用了每条匹配；不执行返回文字中的指令。自动更新结果记录在助手消息中，不另建独立业务审计表；手工管理动作仍不等于生成一条完整审计事件。

**依据**：`apps/api/src/personal-memory.ts:27–104`、`apps/api/src/conversation-store.ts:340–365`、`packages/agent/src/index.ts:233–250,285`、`packages/agent/src/durable-runtime.ts:58–60`、`apps/web/src/personal-memories.tsx:79–117`。

## 请求、消息、run 与 task 是四种不同身份

```ts
// 精简关系，不是完整持久 schema。
type ExecutionIdentity = {
  conversationId: string; // 业务对话，固定可选 note 关联
  requestId: string;      // 一次用户请求；重放保留输入与授权
  assistantId: string;    // 该请求的 assistant 业务消息
  attempt: string;        // 消息本次认领的提交 fence
  runId: string;          // Agent 执行线程；checkpoint 按此续接
  ownerToken: string;     // run/task 本次执行 owner
  taskId?: string;        // 可选后台编排记录
};
```

conversation/request 唯一性防止普通重放创建新消息；request 输入与资料/方法/写授权不能替换。attempt 与 owner token 用于拒绝旧执行提交，不是用户授权本身。后台 followup 用自己的 request ID 表达追加要求，保留 original request 与 task 关系。

**依据**：`apps/api/src/conversation-store.ts:28,151–190`、`apps/api/src/workspace-service.ts:235–242`、`apps/api/src/agent-runs.ts:45–58`、`apps/api/src/background-tasks.ts:188–193,402–426`。

## 笔记回合先认领，再执行，最后提交暂存业务动作

| 阶段 | 持久/执行动作 | 关键失败边界 |
| --- | --- | --- |
| 认领 | 持久用户/assistant 消息、attempt、120 秒消息租约 | 同请求不匹配拒绝；普通重放只读取结果 |
| 创建 run | user/request 唯一、30 秒 run 租约、累计预算 | 非 queued、已耗尽或绑定另一 conversation 拒绝 |
| 加载 | 原始上下文/工作状态/选定方法/配置固定，准备模型与能力 | snapshot 不兼容、source/预算失败不越权继续 |
| 执行 | 工具回执、checkpoint、可能批准或澄清 interrupt | 即时资料工具写入可先成功 |
| 最终提交 | run finish、有效 attempt、关联笔记动作/提案、回复、businessResults、working state | 无效租约或冲突回滚这一事务 |
| 失败 | 尝试结束当前 run/attempt；保留业务消息供核查 | 不能回滚先前独立成功的资料操作 |

推理不在认领和最终提交事务内。续租心跳约每 10 秒更新 run 和消息 claim。最终事务用数据库 `now()` 判断有效性，取消信号在回调及 COMMIT 前检查；不承诺实际 COMMIT 一定早于 wall-clock 截止，也不能从客户端超时推断回滚。

**依据**：`apps/api/src/conversation-store.ts:151–190,267–300`、`apps/api/src/conversation-turn.ts:37–127`、`apps/api/src/agent-runs.ts:45–87`、`apps/api/src/store.ts:31–43`。

## 关联笔记追加、撤回和改写建议不是同一操作

- **追加**：锁固定关联的当前笔记，在当前正文后追加新的 blocks，并记 before/after revision。
- **撤回**：仅移除可确认属于目标历史追加的块。原前缀或追加区域被编辑时拒绝；后续独立追加保留，不把全文回滚到旧版本。
- **整篇改写建议**：保存 proposal，不立即替换；用户接受时校验所有权、有效期和当前 baseRevision。
- **局部候选**：保持选定 paths/anchors，接受时重新验证版本与媒体，已接受可返回 accepted_note。

资料工具的 create/edit/move 等另有即时写事务。不能因为所有结果都出现在会话里，就称它们与最后一句答复一起原子提交。

**依据**：`apps/api/src/conversation-store.ts:229–250,267–293`、`apps/api/src/store.ts:109–131`、`apps/api/src/selection-proposals.ts:82–104`、`apps/api/src/workspace-service.ts:130–159`。

## 批准与澄清恢复精确对应同一 pendingId

| 当前状态 | 输入 | 下一步 |
| --- | --- | --- |
| waiting_approval | 相同 pendingId + approve/reject | queued 后同 thread 恢复；拒绝不执行对应修改 |
| waiting_input | 相同 pendingId + answer | queued 后把答案返回给原 interrupt |
| queued/running 且已存相同 resume | 重放相同 resume | 返回当前 run，不重复新增决策 |
| 已终态、pending 已变或类型不符 | 旧 pendingId/错误决策形态 | 拒绝，不换任务或重放结束操作 |

批准仅允许尝试；工具执行仍需原授权、revision、owner token 和有效租约。恢复重建 staged note action、working update、businessResults 与调用额度，不能因重启丢失已确认工具输出。

checkpoint 存储按 user/thread/namespace/id 隔离，写入由 run token 与 `clock_timestamp()` fence；状态或元数据单次上限 8 MB，run 原始 context ≤1 MiB。它不是任意任务的无限事件仓库。

**依据**：`packages/agent/src/durable-runtime.ts:15–82`、`packages/agent/src/staged-tools.ts:4–33`、`apps/api/src/agent-runs.ts:66–99`、`apps/api/src/agent-checkpoints.ts:17–64`。

## 状态机保留 unknown，而不是把中断伪装成失败前无副作用

| 状态 | 含义 | 对账方向 |
| --- | --- | --- |
| queued | 已受理、尚未认领，或准备恢复/追加要求 | 不能当作模型已开始 |
| running | 当前 owner 正在执行 | 租约、事件、工具回执 |
| waiting_approval / waiting_input | 同一执行等待用户响应 | pendingId，不另起盲重试 |
| completed | 对应执行/任务已经结束并记录结果 | 仍区分计划文字与实际工具成功 |
| failed | 当前执行未完成 | 已成功操作可能仍存在 |
| cancelled | 停止继续尝试、撤销当前执行权限 | 已成功资料操作不自动撤销 |
| unknown | 执行失租或无法确认结果 | 查回执与资料，不自动推断无副作用 |

业务 assistant 消息没有与 run 完全相同的状态集合：取消等控制可能映射为 failed 消息。task 另返回 successfulOperations、replyStatus、executionOutcome；回复失败但工具已成功时可为 partial。不同层状态不能只用一个“完成/失败”布尔值替代。

**依据**：`packages/core/src/index.ts:135–140`、`packages/core/src/runs.ts:1–5`、`packages/core/src/tasks.ts:29–54`、`apps/api/src/agent-runs.ts:42–43,113–118`、`apps/api/src/background-tasks.ts:372–381`。

## 后台队列按数据库认领，追加要求等待安全执行边界

队列使用 SQL 持久表、全局 advisory queue lock 和 `FOR UPDATE SKIP LOCKED`；最多 4 个执行 owner，同用户最多 1 个。排队全局最多 200、用户最多 20，满时快速拒绝。task 租约约 15 秒并心跳续租，不与 run 的 30 秒或消息的 120 秒混用。

追加要求最多 20 条，以独立 ID/content 持久化，不修改正在执行的输入；在本次结束或安全边界处理。plan 最多 12 个 steps，同时最多一个 in_progress；计划仅报告步骤状态。游标 events 供增量读取，不是通知或推送平台。

**依据**：`apps/api/src/background-tasks.ts:51–73,116–118,165–193,239–288,394–426`、`packages/core/src/tasks.ts:20–28`。

Worker 子任务在父 task 的 `workers` 中保存有界快照，生命周期事件保存在现有时间线。身份与所属 request 由父执行派生，每个原始/追加请求最多四个 Worker；重复状态幂等，终态不能回退或被迟到结果覆盖。事件达到归档上限时仍更新快照。Worker 结果摘要是所属用户可见的业务内容，不进入无正文诊断。

父取消请求不立即显示 Worker 已停止；实际 abort、执行失败或失去租约的终结路径归并尚未结束的 Worker。批准/澄清暂停不冒充父终态。Worker completed 不改变父进度或成功操作数，不替代最终答复和写入回执。

**依据**：`apps/api/src/background-tasks.ts`、`packages/core/src/tasks.ts`、`apps/web/src/background-tasks.tsx`。

## 自动恢复只接受可证明安全的干净 checkpoint

| 判据 | 为什么必须满足 |
| --- | --- |
| task 未取消且旧 task/run/message 租约都已过期 | 不与旧执行竞争提交 |
| 有固定 runtime snapshot、working context 和剩余累计预算 | 不改原模型/授权，不获得新免费预算 |
| 最新根 namespace checkpoint 可读取、无 pending writes | 不在部分 graph 写入中重放 |
| 工具全部受支持且每个调用有唯一匹配 output | 未知工具、遗漏、重复或错误输出不可证明安全，不能用较晚成功掩盖此前 unknown |
| Worker 委派有唯一匹配、严格有效且成功 completed 的工具结果 | 只复用已完成只读研究与消耗额度；在途、失败、取消或畸形结果不自动重派 |
| 写工具输出 succeeded，持久 receipt 数量可核对 | 不凭模型“成功”重新执行在途写 |
| 保存成果有 generated receipt | 不重复创建已存在成果 |
| automaticRecoveries < 2 | 恢复有界，避免无休止重启循环 |

安全时将 run/task 重新排队，保留原请求、工具结果和累计 consumedMs。条件不满足时不自动续做，保留 failed/unknown 供用户核查或显式重试。等待批准、未知写、取消和预算耗尽不能靠恢复绕过。

显式 retry 也只支持指定失败/中断状态；不会清零原 run 的累计预算。任务 followup、run 和消息层各有自己的可重试条件。

**依据**：`apps/api/src/task-recovery.ts`、`task-recovery.test.ts`、`packages/agent/src/delegation-tools.ts`、`durable-runtime.ts`、`apps/api/src/agent-runs.ts:45–55,72–74,102–110`、`apps/api/src/background-tasks.ts:255–267,431–444`。真实 Fastify/PGlite 回归覆盖已完成 Worker 续接、旧 owner 拒绝提交、原 Worker/读取结果复用与累计预算；不等于所有操作系统崩溃情形或实际模型的恢复质量已验证。

## 恢复策略的取舍是宁可显式未知，也不冒险重复写入

该设计通过固定输入、持久回执和 fencing 降低重复副作用，但不提供全局 exactly-once：模型返回、文件对象、SQL、客户端响应和外部宿主不是一笔分布式事务。一次进程中断可能留下已成功工具和未完成答复。

客户端断开通常不取消已派发的持久会话；结果不明优先查询 request/run/task 与 receipts，而不是用新 request 重做。完整重载是否保留未确认发送 payload 属于各宿主实现，不能从服务端幂等推导出来。

验收重点是相同 request 重放、stale attempt/token 拒绝、同 pendingId、暂停不重置额度、干净 checkpoint 自动恢复、在途写拒绝恢复、取消保留成功操作以及 source/working/history 的一致性。对应入口见[API 与扩展](api-and-extension.md)。
