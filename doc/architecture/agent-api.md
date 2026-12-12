# API 决定权限与提交，Agent 负责受控执行

**模型产生提案与工具调用，应用持有身份、资料范围、批准、revision 和持久状态。** 完整机制统一见[Agent 方案](../technical/agent-runtime.md)、[记忆与恢复](../technical/memory-and-recovery.md)及[安全方案](../technical/security-and-credentials.md)。

[架构总览](README.md) · [应用与宿主](applications.md) · [数据与记忆](data.md)

## 认领、执行和最终提交不是一个长事务

![笔记回合：认领、执行、检查 attempt 与租约后提交](diagrams/turn.svg)

*推理不在认领和最终提交事务里；此前成功的资料工具写入也不包含在最终答复事务中。*

1. **持久认领**：API 校验会话所有权与 request ID，登记 attempt 和租约；不匹配的重发拒绝，同请求通过状态与回执对账。
2. **冻结执行输入**：读取关联笔记与有界上下文，固定配置、Prompt、资料范围和选定 Skill，再构建最终工具集合。模型不持有任意 SQL 或磁盘权限。
3. **操作与批准**：部分资料工具立即执行并保存持久回执；需要确认的操作先暂停。批准后仍需所有权、scope、revision 与租约检查。
4. **最终提交**：检查当前 attempt、有效租约与取消状态，提交合法关联笔记动作、回复、工作状态与执行结果。最终提交失败不会撤销此前已成功的资料工具写入。
5. **恢复与重试**：刷新只断开界面等待；不从超时推断回滚。重试沿原 request ID、原输入和已成功回执继续，不能重复已完成副作用。

源码：`apps/api/src/conversation-routes.ts`、`conversation-turn.ts`、`conversation-store.ts`、`agent-runs.ts`、`store.ts`。

## 分类入口不继承工作区写权限

`POST /api/agents/triage` 先认证，再校验严格文本输入；最终只注入 `classify_request`。分类输出必须符合 category、priority、summary 合同；不创建笔记、会话历史或个人记忆。

当前路由传入版本配置的 `interactiveBudgetMs`，不能用固定“90 秒 + 60 秒”描述所有配置路径。超时返回与底层任务停止不同，真实工作未 settle 前不能把有界资源槽当作已经释放。

源码：`packages/core/src/triage.ts`、`packages/agent/src/triage.ts`、`apps/api/src/triage-routes.ts`。

## 执行骨架不隐式增加 SDK 工具

普通运行使用 LangChain `createAgent`；注册目录、实际注入能力、资料范围、本轮写授权、对话模式与工具开关共同决定最终集合。SDK 不隐式补入 `read_file` 等工具，同名但不同参数契约的工具也不能替换应用合同。

普通运行与 durable 运行采用各自的 recursion 上限；超时和输入/输出预算由运行配置约束。Prompt 命名版本、Skill 内容 hash 和本地诊断只管理受支持行为，不授予权限。配置模型与观察到的响应模型、未知工具/用量分别记录。

源码：`packages/agent/src/runtime.ts`、`tool-registry.ts`、`durable-runtime.ts`、`prompt-catalog.ts`、`runtime-diagnostics.ts`。

## 持久后台任务是独立于请求许可的队列

SQL 队列使用跨实例认领、并发与用户上限，持久 run、计划、followup、时间线和操作回执分别保存。取消不撤销成功修改；unknown 或未确认的操作不自动重放。只有清洁、已确认的 checkpoint 与旧租约过期等条件同时满足，才允许有限次数自动恢复。

API 的即时执行许可与任务队列不是同一个机制，前者限制资源，不代表后者不存在。源码：`apps/api/src/background-tasks.ts`、`task-recovery.ts`、`agent-permit.ts`。

新增 Agent 应先定 `core` 契约与授权工具，再接认证、许可、持久化和错误映射，最后补客户端与验证映射，详见[API 与扩展](../technical/api-and-extension.md)。
