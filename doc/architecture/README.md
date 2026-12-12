# 架构速览把业务、客户端和执行边界分开

**澄记复用 API 业务规则、数据契约和受控 Agent 骨架；客户端各自管理交互和宿主能力。** 详细技术合同统一在[技术方案总览](../technical/index.md)，本页只提供分层导航。

| 先回答的问题 | 阅读入口 |
| --- | --- |
| 系统由哪些模块组成，为什么分层？ | [总体技术方案](../technical/overview.md) |
| 四端如何运行，数据存在哪里？ | [应用与宿主速览](applications.md) · [客户端详细方案](../technical/clients.md) |
| Agent 如何注册能力、执行并提交结果？ | [API 与 Agent 速览](agent-api.md) · [运行时方案](../technical/agent-runtime.md) |
| 资料、版本、索引与成果来源怎样关联？ | [资料与检索](../technical/data-and-search.md) |
| 记忆、任务和执行 checkpoint 如何分工？ | [数据与记忆速览](data.md) · [记忆与恢复](../technical/memory-and-recovery.md) |
| 权限、批准和原文件冲突如何限制写入？ | [安全方案](../technical/security-and-credentials.md) |

## 服务端和桌面运行同一套规则，但不是同一份数据

![分层架构：Web 和 Mobile 经 HTTP 到服务端；Desktop 经本机桥接到嵌入式 API；CLI 走独立原文件路径](diagrams/layers.svg)

*API 两条路径复用代码，不复用进程或数据实例；磁盘原文件路径不经过笔记 API。*

| 层 | 职责 | 源码位置 |
| --- | --- | --- |
| 交互 | 工作台、编辑、资料与会话；宿主处理登录和原生能力 | `apps/web/src`、`apps/mobile`、`apps/desktop/src`、`apps/cli/src` |
| 业务边界 | Fastify 注册模块、校验身份与输入、管理事务和模型许可 | `apps/api/src/main.ts`、`apps/api/src/app.ts` |
| 可复用能力 | Zod 数据契约、LangChain/LangGraph 封装、授权原文件工作区 | `packages/core`、`packages/agent`、`packages/local-files` |
| 存储与运行 | 服务端 PostgreSQL、本机 PGlite、私有对象目录和可选模型 | `apps/desktop/src/runtime.ts`、`packages/agent/src/model.ts` |

## 复用执行器不等于复用所有权限

- 新增简单分类 Agent，先定义输入输出与明确工具，不继承笔记、历史或记忆。
- 新增写入能力，先定义所有权、资料范围、批准、revision、幂等和失败对账，再决定持久化路径。
- 后台任务已有共享数据库的跨实例认领、限并发与保守恢复；不提供任意 Agent 集群/委派。
- 不承诺 Desktop 与服务端自动同步、跨用户共享记忆或 Mobile 与 Web 功能等价。

运行与验收见[研发指南](../development.md)与[工程方案](../technical/engineering-and-operations.md)。既有独立 HTML 图文文件 `memory-layers.html`、`personal-capabilities.html` 保留在本目录，静态文档站的详细机制以技术章节为准，不把源码文件路径当作站点页面。
