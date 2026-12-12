# 数据与记忆：保存原始事实，按用途提供有限上下文

[架构总览](README.md) · [应用与宿主](applications.md) · [API 与 Agent](agent-api.md)

笔记和会话由当前工作区持有。**完整历史供人追溯，工作状态供当前对话继续，个人记忆只跨同一用户的笔记会话。** 三者不能用同一个「记忆」概念替代。

## 三类会话数据的读取范围不同

![三类会话数据：业务归档提供显示和上下文整理来源；工作 checkpoint 提供短期上下文；个人 Store 按用户按需检索](diagrams/memory.svg)

*历史长不等于模型每轮收到全文；记忆建议也不等于已写入个人 Store。*

| 数据 | 行为 | 核对入口 |
| --- | --- | --- |
| 短期工作状态 | 按会话保存最近 5 个已完成回合和更早内容的滚动摘要，并保存工作进度等上下文。摘要有损，不能据此还原消息全文 | [Agent 上下文](../../packages/agent/src/index.ts) · [working-state 路由](../../apps/api/src/conversation-routes.ts) |
| 原始业务归档 | 记录用户/助手消息及业务结果等；会话列表、单条详情、消息归档分开读取。列表按更新时间及 ID 排序，列表和归档提供分页；不等于完整模型 token、调用 trace 或推理日志 | [会话存储](../../apps/api/src/conversation-store.ts) · [会话历史 UI](../../apps/web/src/assistant.tsx) |
| 长期个人记忆 | 按 `user_id` 隔离；用户手工管理或明确确认 Agent 建议后才写入。每用户最多 100 条，Agent 按需检索，每轮最多 3 次、每次最多 5 条。命中键值随 `businessResults` 入档，也可能进入回复或后续摘要；删除 Store 条目阻止后续检索命中，不清除已保存的归档、回复、checkpoint 或摘要副本。不是团队/跨 Agent 内存，Triage 不接入 | [个人 Store](../../apps/api/src/personal-memory.ts) · [会话记忆测试](../../apps/api/src/conversation-memory.test.ts) |

## 服务端与 Desktop 拥有独立数据实例，不相互同步

| 对象 | 服务端模式 | Desktop 默认本机模式 |
| --- | --- | --- |
| 笔记、版本、目录、会话与记忆 | PostgreSQL，API 用认证身份访问 | 当前 Electron profile 的 `workspace/postgres/`；PGlite，API 用本机身份 |
| 应用附件 | API 数据目录下的 `assets/`；数据库保存元数据，API 校验归属 | `workspace/assets/`，由本机 API 管理 |
| 模型凭证、外部目录与原文件历史 | 服务的模型环境独立配置 | 模型密钥可走系统钥匙串，原文件授权及历史按宿主管理，不是 workspace 业务数据 |

[PGlite 本机启动](../../apps/desktop/src/runtime.ts) 先等 `waitReady`，再建单连接池；事务使用已借出的 client，不在事务里重复借连接。这样可以复用 PostgreSQL 语义和服务端 API 组合，而无需另装数据库服务；这不是将本地数据接到服务端 PostgreSQL。Desktop 迁移使用关闭的 profile，恢复到新目标，不包含钥匙串、登录 Cookie、授权或原文件历史。服务端备份使用另一套格式，具体见[迁移操作](../development.md#业务数据迁移只写新目标)。

## 正文改写、Agent 追加、磁盘原件是三种不同的写入合同

- **普通笔记保存与接受改写建议。** [NotesStore](../../apps/api/src/store.ts) 在事务内验证归属和 `baseRevision`，保存新正文及版本；过期建议或已变化的 revision 不覆盖当前值。冲突应先重新加载并核对内容。
- **会话追加和撤回。** [ConversationStore](../../apps/api/src/conversation-store.ts) 锁住固定关联的笔记，把新块追加到当前正文；撤回只移除可确认属于该次追加的块。前缀被编辑或版本无法核对时拒绝，不回滚成旧文档，也不删掉后续追加。提交原子性见[回合流程](agent-api.md)。
- **授权原文件。** [LocalFileWorkspace](../../packages/local-files/src/index.ts) 把读、预览、接受/拒绝分开；接受时校验路径、文件身份与内容，备份再写，无法确认上次中断写入状态时拒绝。恢复通过反向提案，当前文件必须仍匹配已接受的结果。这不是数据库笔记的版本恢复。
