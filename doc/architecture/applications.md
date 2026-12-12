# 应用速览先区分载体、数据位置和写入方式

**Web 与 Desktop 复用工作台，Mobile 使用独立原生界面，CLI 只操作授权磁盘原文件。** 完整方案与源码依据见[客户端技术方案](../technical/clients.md)，操作步骤见[使用手册](../guide/index.md)。

[架构总览](README.md) · [API 与 Agent](agent-api.md) · [数据与记忆](data.md)

| 入口 | Web | Desktop 默认本机 | Mobile | CLI |
| --- | --- | --- | --- | --- |
| 笔记、会话、个人记忆 | 浏览器工作台 | 随包界面与本机 API | 原生界面，编辑方式不同 | — |
| 资料库 | 搜索、版本、预览、导出与批量操作 | 复用 Web，本机数据 | 基本上传、搜索、管理和系统导出，非全部 Web 管理功能 | — |
| 任务、资料选择与批准 | 有 | 复用 Web | 有原生入口 | 原文件 Agent 合同 |
| 完整改写建议 | 差异与确认应用 | 复用 Web | 摘要与状态，不直接应用整篇建议 | 原文件提案 |
| 运行配置与内容包 | 有 | 复用本机管理 | 无同等管理 UI | — |
| 原文件差异、确认与恢复 | — | 显式授权目录 | — | 显式授权目录 |

## 人工保存的 revision 不能被后续操作绕过

Web 的 `save-queue.ts` 串行提交同一笔记，下一次保存使用上一次成功 revision。切换笔记与相关操作先 flush；失败保留草稿。Agent 更新遇到人工草稿时不静默覆盖。队列保证请求顺序，不消除其他客户端的版本冲突。

主要入口：`apps/web/src/App.tsx`、`editor.tsx`、`assistant.tsx`、`library.tsx`。Triage 独立分类入口不写入会话历史。

## Desktop 把宿主权限留在主进程与 worker

默认 `app://notes/` 使用随包界面、本机身份和 PGlite，不需要独立数据库服务。renderer 保持 sandbox/context isolation，不开放 Node 或任意 Shell；IPC 经主进程和受管理 worker 执行。

显式远程模式不是本机数据同步开关。系统钥匙串与原文件目录授权不随 workspace 迁移；磁盘原文件工作台与笔记数据库分开。

## Mobile 保存以服务端结果为准

纯文本可替换；已有富文档以追加为主。附件上传与笔记 PATCH 是两个步骤，失败保留或复制草稿，超时需核查回执。内存草稿不是离线数据库，也不承诺系统杀进程后全部恢复。

主要入口：`apps/mobile/App.tsx`、`src/client.ts`、`src/ConversationScreen.tsx`、`src/MaterialsScreen.tsx`。

## CLI 只有确认后才能替换原文件

`apps/cli/src/main.ts` 的 read/show 读取；propose/agent 暂存差异；reject 拒绝；accept 在验证、备份后替换；restore 产生反向提案。Agent 上传模型需要显式 `--allow-model-upload`，不因调用模型而自动获得写权限。

签名、公证、真实模型、原生设备和下载产物必须分别验收；入口统一见[工程与交付](../technical/engineering-and-operations.md)。
