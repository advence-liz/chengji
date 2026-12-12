# AI Notes 技术架构

AI Notes 复用 **API 业务规则、数据契约和 Agent 执行骨架**，而不是让每个客户端重新实现一套。Web、Mobile 接服务端；Desktop 默认在本机运行同一套 API；CLI 则专门处理授权目录里的原文件。本文描述当前实现，不是功能路线图。

| 从哪里读 | 能回答什么 |
| --- | --- |
| [应用与宿主](applications.md) | 各端如何启动、编辑、保存和恢复；哪些能力没有跨端复用。 |
| [API 与 Agent](agent-api.md) | 两个 Agent 如何接入，权限、超时、重试和写入由谁负责。 |
| [数据与记忆](data.md) | 笔记、附件、历史与记忆存在哪，如何防覆盖、怎么迁移。 |

## 记忆边界与个人服务端能力各有独立说明

- [三层记忆与执行状态](memory-layers.html)：解释短期记忆、长期记忆、会话历史与执行 checkpoint 的关系。
- [个人资料与助手能力](personal-capabilities.html)：说明本产品的资料管理、受控助手、运行配置与客户端边界，不保存需求对照或开发阶段记录。

## 同一套业务规则由服务端与桌面本机分别运行

![分层架构：Web 和 Mobile 经 HTTP 到服务端；Desktop 经本机桥接到嵌入式 API；CLI 走独立的原文件工作区](diagrams/layers.svg)

*两条 API 路径复用代码，不复用进程或数据实例；第三条原文件路径不经过笔记 API。*

| 层 | 负责什么 | 从哪里改 |
| --- | --- | --- |
| 交互 | 工作台、编辑与会话；宿主各自负责登录、原生交互或命令解析 | [Web](../../apps/web/src) · [Mobile](../../apps/mobile) · [Desktop](../../apps/desktop/src) · [CLI](../../apps/cli/src) |
| 业务边界 | Fastify 注册模块，校验输入和用户身份，管理模型许可，持有数据库事务 | [服务端入口](../../apps/api/src/main.ts) · [API 组装](../../apps/api/src/app.ts) |
| 可复用能力 | Zod 数据契约；LangChain / LangGraph 执行封装；授权原文件操作 | [core](../../packages/core/src) · [agent](../../packages/agent/src) · [local-files](../../packages/local-files/src) |
| 基础设施 | 服务端 PostgreSQL、桌面嵌入式 PGlite；附件文件和可配置的模型服务 | [桌面本机 runtime](../../apps/desktop/src/runtime.ts) · [模型工厂](../../packages/agent/src/model.ts) · [数据归属](data.md) |

## 复用到哪里，取决于业务是否需要副作用

- **新增简单 Agent：**参考请求分类，单独定义输入输出与工具，不为它引入笔记、历史或记忆。
- **新增能写数据的 Agent：**先决定谁有权写、哪些步骤要确认、失败能否重试，再确定是否复用笔记会话的持久化；通用执行器不替业务作这些决定。
- **没有承诺的能力：**没有 Desktop 本机与服务端的自动同步、跨用户/跨 Agent 的共享记忆、分布式 Agent 调度或 Mobile 与 Web 的功能等价。开源 SDK 提供执行原语，不提供这些产品保证。

## 不同门禁回答不同的问题

[研发与维护指南](../development.md)保存运行、测试、打包、迁移操作；[验证目录](../../scripts/verify.ts)定义哪些流程能自动跑、哪些有设备或配置前提。本文的行为说明以链接源码为依据；浏览器用例与合成模型能验证 UI 和契约，不能证明真实模型质量；设备检查、下载产物检查和 CI 构建也不能互相替代。
