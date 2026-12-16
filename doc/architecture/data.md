# 数据速览把原始事实与派生状态分开

**笔记、资料原件与业务历史是权威记录；摘要、索引和执行 checkpoint 各自服务特定用途。** 详细数据模型见[资料与检索](../technical/data-and-search.md)，完整记忆/恢复合同见[记忆与恢复](../technical/memory-and-recovery.md)。

[架构总览](README.md) · [应用与宿主](applications.md) · [API 与 Agent](agent-api.md)

## 三层记忆与执行 checkpoint 分工不同

![历史、短期工作状态与个人 Store 的读取边界](diagrams/memory.svg)

*历史长不等于模型每轮收到全文，记忆工具调用也不等于已经写入个人 Store；更新随完成回复事务自动应用。*

| 对象 | 权威用途 | 不能保证 |
| --- | --- | --- |
| 短期工作状态 | 当前会话条件、进度、近期完成回合与更早滚动摘要 | 有损摘要不能还原完整原始消息 |
| 完整业务历史 | 原始消息、提案、操作结果与分页回看 | 不是每轮全量模型上下文或完整推理日志 |
| 长期个人 Store | 同一用户跨会话，助手在回复提交时自动维护，用户可随时查看、编辑或删除 | 不是团队共享记忆；删除不擦除既有历史和摘要副本 |
| 执行 checkpoint | LangGraph 执行位置、工具消息和 interrupt | 不是第四层个人记忆，也不等于任意中断可安全重放 |

主要源码：`packages/agent/src/index.ts`、`apps/api/src/conversation-store.ts`、`personal-memory.ts`、`agent-checkpoints.ts`。

## 服务端与本机拥有独立存储实例

| 对象 | 服务端 | Desktop 默认本机 |
| --- | --- | --- |
| 笔记、版本、目录、会话与记忆 | PostgreSQL，认证身份访问 | profile 下 PGlite，本机身份访问 |
| 附件与资料原件 | 私有对象目录，SQL 保存元数据和归属 | workspace 的 assets/library 与数据库 |
| 模型密钥、目录授权和原文件历史 | 独立运行环境配置 | profile 钥匙串和宿主管理，不属于 workspace 迁移内容 |

PGlite 先等 ready，再建单连接池；事务复用已借出的 client，避免重新借连接死锁。两端复用 PostgreSQL 语义与业务 API，不自动同步数据。源码：`apps/desktop/src/runtime.ts`。

## 版本写入与原文件替换采用不同合同

- 普通笔记保存验证所有权与 `baseRevision`，保存新正文和版本；冲突不静默覆盖。
- 资料文件保留不可变原件对象与版本，解析与索引是独立派生状态；恢复旧版本产生新 revision。
- 关联笔记追加/撤回只处理可核对的目标块，无法确认原文或归属时拒绝，不回滚整篇到旧文档。
- 磁盘原文件依赖授权根、路径/身份/hash 校验、备份与确认替换；应用锁不提供所有外部程序都遵守的原子 CAS。

源码：`apps/api/src/store.ts`、`library.ts`、`conversation-store.ts`、`packages/local-files/src/index.ts`。所有权、批准与并发保证见[安全方案](../technical/security-and-credentials.md)。

## 备份范围取决于格式，不取决于“导出”按钮名称

单篇 JSON、资料快照、完整 Desktop workspace、服务端数据库备份是不同格式。Desktop 只备份关闭 profile，并恢复到新目标；密钥、Cookie、原文件授权与 file-history 不随业务数据迁移。校验和用于防损坏，不证明来源可信。

操作与限制见[备份手册](../guide/backup-and-troubleshooting.md)与[研发迁移指南](../development.md#业务数据迁移只写新目标)。
