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

## 流式事件只负责展示，最终提交仍是权威结果

普通会话的创建和追加接口支持 `Accept: text/event-stream`，原 JSON 请求继续可用；请求体、身份校验和 `requestId` 幂等边界不变。`GET /api/conversations/:id/requests/:requestId/stream?after=N` 只读取当前用户的持久事件，不启动模型或重试执行。

```mermaid
sequenceDiagram
  participant UI as 对话页面
  participant API as 会话 API
  participant Agent as Master / Worker
  participant DB as 持久状态
  UI->>API: POST 原请求，协商 SSE
  API->>DB: 认领唯一回合，登记流序号
  API->>Agent: 启动本轮执行
  loop 真实正文、工具边界与 Worker 状态
    Agent-->>API: 有界、白名单事件
    API->>DB: 按序持久记录
    API-->>UI: SSE 读取并展示部分输出
  end
  API->>DB: 提交正式结果与终态凭证
  API-->>UI: 终态事件
  UI->>API: 读取正式对话
  API-->>UI: 回复、状态与实际回执
```

事件包括 `text_delta`、替换部分文本的 `text_final`、工具开始/结束、Worker 状态及回合开始/结束。Worker 事件携带独立身份；消息和工具标识按 Master/Worker 隔离。事件没有提示词、隐藏推理、原始工具参数或结果、凭证字段。部分正文不能充当成功回执或正式保存内容。

断流只关闭读取器；重新连接按序号补齐，不重发已受理的执行。存储故障、额度或兼容性问题降级到普通请求和状态轮询；明确重试的受理结果不确定时不自动重发。终态事件校验业务提交凭证、attempt 和 run version，不能靠旧执行发布新状态。

临时 `STREAM_UNAVAILABLE` / `CURSOR_EXPIRED` 通知不是持久日志记录，不推进客户端恢复游标，也不因附带序号较旧而被忽略；重连仍从最后实际消费的持久事件开始。`STREAM_LIMIT` 由事件存储写入日志，保留正常的序号推进与去重。JSON 兜底沿用原请求身份与正文，并同时受用户取消和 120 秒等待上限约束；停止客户端等待不证明服务端未受理，不据此追加第三次提交。

每个请求的事件上限为 2000 条、2 MiB；事件保留七天，清理保留序号账本，缺口明确提示游标过期。读取器有连接上限、背压和 60 秒生命周期；传输限制不扩大模型、工具或写入权限。

源码：`packages/core/src/agent-stream.ts`、`packages/agent/src/runtime-stream.ts`、`apps/api/src/agent-stream-store.ts`、`agent-stream-sse.ts`、`apps/web/src/agent-stream.ts`。

## 分类入口不继承工作区写权限

`POST /api/agents/triage` 先认证，再校验严格文本输入；最终只注入 `classify_request`。分类输出必须符合 category、priority、summary 合同；不创建笔记、会话历史或个人记忆。

当前路由传入版本配置的 `interactiveBudgetMs`，不能用固定“90 秒 + 60 秒”描述所有配置路径。超时返回与底层任务停止不同，真实工作未 settle 前不能把有界资源槽当作已经释放。

源码：`packages/core/src/triage.ts`、`packages/agent/src/triage.ts`、`apps/api/src/triage-routes.ts`。

## 执行骨架不隐式增加 SDK 工具

普通运行使用 LangChain `createAgent`；注册目录、实际注入能力、资料范围、本轮写授权、对话模式与工具开关共同决定最终集合。SDK 不隐式补入 `read_file` 等工具，同名但不同参数契约的工具也不能替换应用合同。

普通运行与 durable 运行采用各自的 recursion 上限；超时和输入/输出预算由运行配置约束。Prompt 命名版本、Skill 内容 hash 和本地诊断只管理受支持行为，不授予权限。配置模型与观察到的响应模型、未知工具/用量分别记录。

源码：`packages/agent/src/runtime.ts`、`tool-registry.ts`、`durable-runtime.ts`、`prompt-catalog.ts`、`runtime-diagnostics.ts`。

## Master 委派只读核对，不转交写入权限

资料会话的 Master 通过受控 `delegate_task` 调用独立上下文的 Worker，统一汇总结果并保留原有写入和批准责任。Worker 只使用父最终授权工具中的资料读取子集，不得到暂存、记忆、脚本或再次委派工具。它不是 SQL 队列或底层执行线程。

委派额度、父取消、工具读取配额与续接结果的权威合同见[Master/Worker 执行](../technical/agent-runtime.md#master-拆分与汇总worker-只读执行独立子任务)。后台详情中的 Worker 状态是业务展示快照，不替代执行 checkpoint、操作回执或最终答复。

## 持久后台任务是独立于请求许可的队列

SQL 队列使用跨实例认领、并发与用户上限，持久 run、计划、followup、时间线和操作回执分别保存。取消不撤销成功修改；unknown 或未确认的操作不自动重放。只有清洁、已确认的 checkpoint 与旧租约过期等条件同时满足，才允许有限次数自动恢复。

API 的即时执行许可与任务队列不是同一个机制，前者限制资源，不代表后者不存在。源码：`apps/api/src/background-tasks.ts`、`task-recovery.ts`、`agent-permit.ts`。

新增 Agent 应先定 `core` 契约与授权工具，再接认证、许可、持久化和错误映射，最后补客户端与验证映射，详见[API 与扩展](../technical/api-and-extension.md)。
