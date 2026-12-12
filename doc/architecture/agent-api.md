# API 与 Agent：共享执行骨架，分开决策和写入

[架构总览](README.md) · [应用与宿主](applications.md) · [数据与记忆](data.md)

笔记助手与请求分类使用同一个执行模块，但只有笔记会话维护业务历史、工作状态和写入事务。**模型产生结果，API 决定结果是否能提交。**

## 笔记回合先持久登记，再运行模型，最后原子提交

![笔记回合流程：先认领，再执行，提交前检查租约和 attempt；普通重放与失败均可据详情对账](diagrams/turn.svg)

*认领与提交是两个事务，推理不在这两个事务内。刷新界面不同于取消业务回合。*

1. **认领。** `POST /api/conversations` 创建首次回合并固定可选笔记关联；后续发送走 `POST /api/conversations/:id/messages`。API 校验身份和归属，以会话和 request ID 识别同一请求；重发相同请求不是追加一个新回合。不匹配的请求会被拒绝，现有进行中的回合可由客户端查询。认领记录 attempt（本次执行标识）和 120 秒租约。普通重放只返回详情，不重新调用模型。超期不会自动重试，后续详情/归档读取或认领才将超期回合标为失败。只有最后一轮处于失败状态时才能重试：即使它是首次回合，也通过 `POST /api/conversations/:id/messages` 发送原 request ID、原内容及 `retry: true`，获得新 attempt。
2. **运行。** [回合执行器](../../apps/api/src/conversation-turn.ts) 取得许可后加载关联笔记、模型和工作状态，正常路径按 checkpoint 的消息 ID 重新读取近期消息、按序号读取 checkpoint 后增量。缺失 checkpoint 时仍需从历史重建；Web 默认以 `?view=recent` 获取最近 50 条，适用于详情、发送、轮询和撤回回执。用户主动展开旧消息及操作时才加载完整详情；无参数的旧客户端契约和分页归档不变。只把有界上下文交给[笔记 Agent](../../packages/agent/src/index.ts)，由 API 注入按用户检索记忆的能力。模型不直接持有 SQL 写权限。
3. **提交。** [会话存储](../../apps/api/src/conversation-store.ts) 检查所有权、attempt、运行状态和有效租约，无效的 attempt 不写入；有效时在同一事务写入业务动作、回复和 checkpoint。租约用事务时间 `now()` 校验，取消信号在事务回调内检查，不保证实际 `COMMIT` 早于截止时间。关联笔记可追加，可撤回合规的历史追加；改写则存为建议，由用户另行确认。识别到明确的只回答或只提建议的常见表达时，关闭对原文的写入能力与兜底追加；这不是覆盖所有自然语言措辞的意图分类器。独立会话不会自动改笔记，可以显式另存回复。事务中发生冲突时回滚，执行器尝试标记当前 attempt 失败；旧 attempt 不会覆盖已被重新认领的回合。
4. **恢复。** 界面断开不取消已派发的持久回合；尚未派发的 Desktop 请求不在此保证内。结果不明时查持久状态，不从超时推断已回滚。Mobile 按 request ID 对账后决定是否重放；Web 遇到发送响应丢失时先读详情，若窗口中对应 request ID 与原消息已落库则不再提示重发；显式重试还要求该轮不再是失败态；无法确认时可重放当前页面内存中的原请求。两端完整重载后都不保留尚未确认的发送载荷。认领后启动的 90 秒取消信号不是许可申请或模型初始化的硬响应时限。

接口与证据：[会话路由](../../apps/api/src/conversation-routes.ts) · [认领、重试与提交测试](../../apps/api/src/conversations.test.ts) · [Web 用户流程](../../tests/e2e/conversations.spec.ts)。

## Triage 在请求内完成，不继承笔记权限或历史

| 阶段 | 当前行为 |
| --- | --- |
| 输入 | `POST /api/agents/triage`，先认证再解析严格的 `{ text }`，去空白后 1–4,000 字符（按 schema 字符串长度计算） |
| 执行 | 申请 API 许可；仅注入一个分类结果工具，不提供笔记、文件或个人记忆工具 |
| 输出 | `{ category: 'support' \| 'feedback' \| 'other', priority: 'normal' \| 'urgent', summary }`；摘要 1–240，校验后的结果才回给调用方 |
| 失败 | 无有效分类结果返回 `502 INVALID_TRIAGE_RESULT`；超时返回 `504 TRIAGE_TIMEOUT`；请求断开触发取消，提前结束响应本身不释放 API 许可。模型初始化仍在等待时，已取得的许可继续占用；SDK 已启动时，执行器可能先返回取消并释放 API 许可，但底层任务仍占用进程内执行槽直至结束 |
| 数据 | 不创建笔记、业务会话或个人记忆，也不在 Web 保存分类历史 |

Triage 的 **90 秒路由时限**包含许可与模型初始化，和 **60 秒执行器时限**是两个边界，不相加。来源：[契约](../../packages/core/src/triage.ts) · [路由](../../apps/api/src/triage-routes.ts) · [工具](../../packages/agent/src/triage.ts) · [异常路径测试](../../apps/api/src/triage-routes.test.ts)。

## SDK 执行工具，应用持有身份、权限与恢复策略

- **运行层。** [runtime](../../packages/agent/src/runtime.ts) 默认用 LangChain `createAgent`；仅显式需要临时材料读能力时使用 Deep Agents，涉及的 LangGraph `MemorySaver` 仅限单次运行。此层接收模型、提示、消息、工具和取消信号，不为业务接数据库。进程内最多 4 个有界执行，单次 60 秒，图配置为 `maxConcurrency: 2`、`recursionLimit: 12`；不允许启用可能带出数据的 LangSmith / OpenTelemetry tracing 配置。
- **API 许可。** [许可实现](../../apps/api/src/agent-permit.ts) 中，服务端用 PostgreSQL advisory lock 做单用户互斥和全局 4 槽（共享该数据库的实例共用），桌面本机用进程内许可，不拿单连接数据库池做长时间会话锁。许可限制与业务会话租约不是一回事，两者都不提供任务队列。
- **接入第三个 Agent。** 在 `core` 定契约，在 `agent` 只注入明确授权的工具，在 [API 注册处](../../apps/api/src/agent-routes.ts) 接认证、许可和错误映射，最后增加客户端入口及[验证映射](../../scripts/verify.ts)。只有需要持久状态或写入时才设计存储合同，不能默认复用笔记权限。

**验证与运行指标。** 非付费门禁覆盖 checkpoint 窗口、回合中断后重新打开、终态副作用及浏览器的响应丢失场景。`ai-notes.conversation.stage` 是进程内 Node diagnostics channel；有订阅者时只发布阶段、耗时和执行结果，不发布正文、用户标识或异常详情。未经配置不会外发指标。真实模型质量由单独授权的 [结果评测](../../scripts/evaluate-agent.ts) 检查，可用 `--note-guardrails` 只跑两条独立笔记写入边界。
