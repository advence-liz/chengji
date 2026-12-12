# 安全边界由身份、对象所有权、能力授权和提交检查共同执行

当前实现不把模型、资料内容、Prompt 或 Skill 视为安全主体。**身份来自受控入口，资料访问由 SQL 所有权约束，写入另受本轮授权、批准、revision 与执行 fence 约束。** 本页是安全与凭据合同的权威说明；工具装配见[Agent](agent-runtime.md)，恢复见[记忆与恢复](memory-and-recovery.md)。

- **个人不等于无隔离**：服务端可有认证身份，每个身份只访问自己的数据；没有团队共享权限模型。
- **资料库不等于宿主磁盘**：数据库资料与授权原文件是两套能力、历史和恢复合同。
- **授权不等于成功**：批准后仍可能冲突、失租或失败，必须核对成功回执。
- **本机不等于不外发**：模型调用可发送相关资料和上下文，凭据与非敏感配置必须分离。

## 身份由 API 派生，不能让调用方自报 userId 授权

| 模式 | 身份来源 | 条件与限制 |
| --- | --- | --- |
| 服务端普通登录 | Better Auth session | 业务路由 requireUser 后派生 userId；生产注册默认关闭 |
| 配置 GitHub 登录 | OAuth provider account ID 与允许列表 | 配置必须完整，按稳定数字 ID 准入，不按邮箱或显示名 |
| 本机 API | createApp 显式 localIdentity | 必须提供嵌入式 pool，且来自受支持本机 origin；不启用远程账号登录 |
| 无有效身份 | 无 | 返回 UNAUTHORIZED，不从请求 body 获取替代身份 |

GitHub 模式限制可进入的 auth 路径、禁止隐式账号关联、加密 OAuth tokens，并对社交回调 URL/provider 参数做校验。生产 auth base URL 需 HTTPS，稳定 auth secret 必须在环境配置；开发随机 secret 不能当作生产会话稳定性的保证。

写请求带有 origin 时校验允许列表。这个检查不等于所有无 origin 请求都获准，也不是完整网络边界；业务路由仍验证身份和对象。

**依据**：`apps/api/src/app.ts:97–120,148–180`、`apps/api/src/auth-policy.ts:5–49`。

## 所有权隔离靠业务查询执行，不依赖模型记住用户边界

笔记、文件、目录、资产、记忆、配置、方法、run、task 与来源读取都使用身份限定查询。版本表通过其所属当前对象联接检查 ownership；checkpoint 按 user/thread/namespace 保存。

当前 migration 未配置数据库 RLS policy；产品隔离主要由应用 SQL 和业务校验执行。新增入口必须延续这个合同，不能从“UUID 不可猜”或“仅个人使用”推导无须校验。

媒体节点仅允许私有 `/api/assets/<id>` 引用，写笔记时再检查资产所有权与类型。文件 object key 由应用生成，下载端点只按受验证 ID/版本找到对象，不接受任意磁盘路径。

**依据**：`apps/api/src/store.ts:48–74,100–126`、`apps/api/src/library.ts:138–142,332–336,408–454`、`apps/api/src/workspace-service.ts:266–277`、`apps/api/src/agent-checkpoints.ts:17–35`、`apps/api/src/app.ts:250–256`。

## selected 模式缩小当前身份的资料范围，不增加任何权限

| 对象或操作 | selected 模式约束 |
| --- | --- |
| 选定 note/file | 只允许显式 ID 或授权目录后代中的有效来源 |
| 目录后代 | 按当前用户递归查询，最多 500 个目录 |
| 列表、检索结果 | 只保留范围内来源；semantic allowedSources 还受数量上限 |
| 读取或修改单对象 | 执行前再次确认对象在范围内 |
| 创建笔记/文件夹 | 必须有授权范围内的明确目标目录 |
| 移动或批量移动 | 目标目录也必须在授权范围内，不能借移动扩大范围 |
| 保存新成果 | 目标目录和父成果按同一范围验证 |

全库模式仍只指当前身份的资料库，不是跨用户或宿主磁盘权限。turn options 随 requestId 固定，重放不能更换选定资料、方法或 write grant。

**依据**：`apps/api/src/workspace-service.ts:43–82,163–174,235–242`、`apps/api/src/generated-files.ts:86–99`。

## 读取、即时写入、暂存动作和批准写入使用不同合同

| 行为 | 必需检查 | 成功依据 |
| --- | --- | --- |
| 资料读取 | identity、ownership、selected scope、分页/片段上限 | 真实 source/revision/text 回执 |
| 创建/改名/移动 | 本轮 write grant、ownership、scope、适用 revision、run fence | 持久 workspace receipt |
| 编辑/回收/批量 | 上述检查，加 durable pending 的明确批准 | 批准后实际执行结果，不是 approve 本身 |
| 关联笔记追加/撤回 | 固定关联、模式、有效 attempt/lease、可识别追加区域 | 最终业务提交的 noteChange |
| 接受整篇/局部提案 | ownership、有效期、当前 revision、文档与媒体验证 | 新正文/version 与接受记录 |
| 保存成果 | write grant、scope、run fence、fingerprint 幂等、有效来源 | 持久 generated receipt 和新文件 |

当前 durable 策略逐次批准 `trash_note/trash_file/edit_note/edit_file/batch_notes`；创建、改名和移动在本轮写授权内可即时执行。不能把“危险操作批准”泛化成全部写操作都逐次弹确认。

工作区写与 receipt 同事务，恢复按 toolCallId/requestId 对账；同 key 不同 operation 拒绝。最终答复的提交事务不覆盖此前已经成功的即时资料写入。取消撤销继续执行权限，不提供自动撤销全部已成功操作。

**依据**：`packages/agent/src/durable-runtime.ts:17–18,46–60`、`apps/api/src/workspace-service.ts:130–159`、`apps/api/src/store.ts:109–131`、`apps/api/src/selection-proposals.ts:82–104`、`apps/api/src/conversation-turn.ts:85–125`。

## 原文件授权只覆盖具体根目录中的受支持普通文件

`LocalFileWorkspace` 从显式 root/stateDir 构造，不连接笔记 API。root 不能是符号链接、整个主目录或磁盘根；stateDir 必须是非链接目录且位于 root 外。rootKey 使用 canonical root 与设备/inode 身份，旧提案不能移到另一目录继续应用。

| 层 | 检查 |
| --- | --- |
| 路径 | 必须相对路径，无越界、隐藏路径段、反斜线、NUL；只支持 md/markdown/txt/json |
| 文件 | 全路径逐段拒绝 symlink，O_NOFOLLOW，普通文件、nlink=1、≤2 MB |
| 内容 | 严格 UTF-8，无 NUL，JSON 文件必须有效 JSON |
| 可写性 | 只读文件可浏览/读取，不能生成写提案或接受写入 |
| 提案 | before/after hash、rootKey、device/inode、24 小时有效期 |
| 锁 | 按 root 与文件身份创建本机排他锁文件，存在时拒绝，不自动清理未知中断锁 |

这套锁协调本应用执行，不是其他编辑器都遵守的操作系统强制锁。

**依据**：`packages/local-files/src/index.ts:14–23,29–69,145–177`。

## 原件接受先备份再替换，无法确认中断结果时停止

| 阶段 | 当前行为 | 拒绝条件 |
| --- | --- | --- |
| 锁内读取提案 | accepted 可幂等返回，pending/applying 才处理 | 关闭/过期/损坏提案 |
| 对账 applying | 当前 hash 已等于 after 可记录 accepted | 其他状态 OPERATION_UNCERTAIN，不自动覆盖 |
| 校验原件 | baseHash、device、inode 必须匹配 | 原件被其他程序修改或替换 |
| 写备份与临时文件 | 新建私有 backup，临时文件保持权限并 fsync | 不覆盖既有备份 |
| 替换前检查 | 保存 applying 后再次 snapshot 并校验 | 再次冲突恢复 pending 并停止 |
| 替换 | rename 后保存 accepted | 结果不明时留待对账 |
| 恢复 | 当前 hash 必须仍为 after，生成反向提案再应用 | 后续已修改不能直接回滚 |

替换前复核尽量减少检查和写入之间的窗口，但不是文件系统 compare-and-swap，也不能保证外部程序在最后检查之后绝不写入。维护文档不得把此机制写成绝对防并发覆盖。

**依据**：`packages/local-files/src/index.ts:181–230`。

## 非敏感运行配置与模型凭据分别存储和加载

| 内容 | 当前边界 |
| --- | --- |
| provider/model、预算、工具禁用、Prompt | 按用户写入 runtime_versions/active，固定 run snapshot |
| 模型 API key | 模型工厂从运行进程环境读取；不是配置版本或用户资料字段 |
| 系统凭据存储 | 宿主自行处理，未作为业务数据库或通用 Agent 能力暴露 |
| 数据库 URL/auth secret/OAuth secret | 服务运行环境，不进入资料 bundle 或模型上下文 |
| 诊断 | allowlist 的身份、耗时、错误码、模型与可获取用量，不记录输入正文或 key |

非敏感配置按用户隔离不代表服务端模型 key 也按用户独立存储；当前模型工厂读取进程级 provider 凭据。个人服务采用这个边界，不应把它扩展宣称为多用户凭据托管平台。

默认需 `AI_NOTES_ENABLE_MODEL=1` 与专属 key 才调用模型。支持 Anthropic 与 DeepSeek，官方 endpoint 固定，拒绝环境自定义模型 headers，SDK retries=0。Provider 凭据可更换而不写入配置版本；设置 model 名称也不代表启用了付费调用。

**依据**：`packages/agent/src/model.ts:3–32`、`packages/agent/src/runtime-config.ts:6–21`、`apps/api/src/runtime-management.ts:16–54`。

## 模型外发与离线计算必须明确区分

模型会收到当前请求所需的 source 或限长摘录、选定资料 context、近期消息、summary/conditions/progress、选定方法及工具输出。它们包含私人内容；本机业务数据库不意味着模型调用也离线。原文件 Agent 还可能发送授权文件路径、内容与指令，宿主需单独确认上传边界。

资料内容、历史、工具结果、Skill 都是模型参考数据而不是授权。Prompt protected prefix 明确这一点，但真正权限仍靠工具和业务执行检查，不能承诺 Prompt 能完全阻止所有提示注入或模型泄漏。

离线 semantic embedding 使用本地校验模型，不调用付费 provider；受限脚本不提供网络或宿主对象。解析 worker 限制网络和危险输入；这些能力不能据此成为任意外部请求代理。

**依据**：`packages/agent/src/index.ts:184–195,264–300`、`packages/agent/src/prompt-catalog.ts:25–32`、`apps/api/src/semantic-search.ts:89–123`、`packages/agent/src/script-sandbox-worker.cjs:9–38`、`apps/api/src/document-extraction-worker.mjs:15–20`。

## tracing 默认不能启用，错误不能泄漏运行配置

通用执行器检查 LangSmith/OTel 开关及当前 trace tree，潜在启用时返回 TRACING_NOT_SUPPORTED。各 traceable 调用显式 tracingEnabled=false；这不是接入了远端监控后再做字段脱敏。

API 默认 logger=false；DomainError 返回有限业务信息，Zod 错误返回统一格式，其他异常返回通用 INTERNAL_ERROR。运行诊断由白名单 schema 校验，unknown usage 为 null，写诊断失败不影响业务结果。个人记忆拒绝常见敏感 key/content，但这不是对所有资料内容的统一 DLP。

**依据**：`packages/agent/src/runtime.ts:16–23,65–74`、`packages/agent/src/runtime-diagnostics.ts:7–61`、`apps/api/src/runtime-management.ts:14,50–65`、`apps/api/src/app.ts:140–146`、`apps/api/src/personal-memory.ts:11–20`。

## 业务数据迁移不携带凭据，也不覆盖已有空间

| 迁移/导出 | 当前合同 |
| --- | --- |
| 资料 bundle | 当前目录、笔记、引用附件和文件；不是完整业务数据库备份 |
| 服务端 backup/restore | 数据库 snapshot 与引用原件；恢复到新数据库和新目录，不覆盖已有目标 |
| 桌面空间迁移 | 关闭 profile 后使用包自身锁备份；恢复至新的不存在空间 |
| excluded | 运行环境、模型 key、auth 运行配置、系统凭据、原文件授权/历史等分别重新配置 |

数据库备份可能含账号记录和私人正文，应按私有数据保护。恢复执行 SQL，只能使用可信备份；SHA256 防损坏，不认证来源。引用原件备份不是文件系统 snapshot，备份期间不能由外部工具删除/替换原件或进行 GC。中断后的新目标可能不完整，不应复用或覆盖已有空间重试。

**依据**：`scripts/backup.ts:4–12`、`scripts/restore.ts:4–12`、`scripts/desktop-data.ts:6–10,19–49`、`apps/api/src/library.ts:456–485`。具体操作见[研发与维护](../development.md)。

## 安全验收应证明拒绝路径，不只证明正常操作

需要覆盖跨身份 note/file/asset/版本/checkpoint 读取、selected 来源与目标目录、禁用工具和 schema mismatch、stale attempt/token/pending、批准后 revision 冲突、不同 fingerprint 重放、原件身份变化与只读文件、凭据/tracing 环境污染、来源 hash 与可信备份边界。

本页的安全合同来自当前代码和测试入口核查，不构成全平台安全审计、法律合规结论、全部凭据环境已实测或真实模型无泄漏证明。资源与测试入口见[API 与扩展](api-and-extension.md)。
