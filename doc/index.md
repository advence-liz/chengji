---
layout: home
hero:
  name: 澄记 Chengji
  text: 把个人记录变成可用资料
  tagline: 笔记、文件、搜索与受控 AI，在同一个个人工作台里协作。
  image:
    src: /logo.svg
    alt: 澄记文档
  actions:
    - theme: brand
      text: 开始使用
      link: /guide/quick-start
    - theme: alt
      text: 阅读技术方案
      link: /technical/
features:
  - title: 先记下来，再逐步整理
    details: 创建和编辑笔记，插入图片、音频与表格；目录、收藏和资料库帮助组织内容。
    link: /guide/library
  - title: 让 AI 在明确范围内行动
    details: 选择参考资料、文字 Skill 与本轮写入权限；查看提案、批准、任务进度和实际操作回执。
    link: /guide/assistant
  - title: 原文、版本和来源各有归属
    details: 上传原件、正文提取、关键词与离线语义检索、历史版本和成果溯源，不用一段回复代替真实文件。
    link: /technical/data-and-search
  - title: 本机空间与服务端空间分清
    details: Desktop 默认独立本机运行；Web 和 Mobile 连接服务端；CLI 处理授权磁盘目录。不会自动成为一个同步空间。
    link: /technical/clients
---

## 这是个人工作台，不是团队协作平台

**澄记 Chengji 是开源的个人记录、资料整理和 AI 辅助创作工作台；当前为开发预览版。** 不包含团队管理、商业套餐或正式签名分发承诺。代码按 Apache-2.0、文档按 CC BY 4.0 开放，欢迎通过仓库 issue 与 pull request 参与贡献。未配置模型时仍可使用笔记；启用远程 AI 会联网，可能产生服务商费用。

![桌面工作台：左侧管理资料，中间编辑笔记，右侧对话](./images/desktop-workspace.png)

*界面示例使用合成内容。Desktop 的本机业务运行与远程模型推理是两条独立边界。*

### 先选择你要完成的事情

| 目标 | 推荐阅读 |
| --- | --- |
| 下载应用，创建第一篇笔记 | [快速开始](guide/quick-start.md) |
| 上传原件、搜索、查看版本和导出 | [笔记与资料库](guide/library.md) |
| 让 AI 参考资料，处理提案和后台任务 | [对话、任务与 Skill](guide/assistant.md) |
| 安全整理电脑目录里的原文件 | [桌面与原文件](guide/desktop.md) |
| 在手机上记录和处理资料 | [移动端](guide/mobile.md) |
| 导出、换电脑或处理失败状态 | [备份与故障](guide/backup-and-troubleshooting.md) |
| 理解实现、扩展或维护系统 | [技术方案](technical/index.md) · [研发指南](development.md) |

### 三种对象不应混为一谈

| 对象 | 保存与操作方式 | 主要边界 |
| --- | --- | --- |
| 笔记 | 结构化正文、附件与 revision；编辑器保存并产生版本 | 未保存草稿不等于已持久化；冲突不能静默覆盖 |
| 资料库原件 | 上传文件、元数据、版本、解析文本与索引 | 原件已保存不等于正文可提取；可上传不等于可编辑 |
| 磁盘原文件 | 显式授权目录；读取、差异提案、确认后替换 | 不自动导入整盘、不直接由模型覆盖原件 |

### 四端有各自的数据和能力边界

- **Desktop**：默认本机数据库和随包界面，不需要自行搭服务器或登录；远程模式需显式配置。
- **Web**：浏览器工作台连接同源 API 和服务端数据库；部署必须包含 API，不能只上传前端静态文件。
- **Mobile**：原生客户端连接所选服务端地址；编辑、资料和系统分享入口与 Web 不完全相同。
- **CLI**：授权目录里的原文件工具，不是完整笔记管理客户端。

详见[客户端方案](technical/clients.md)。当前文档站（GitHub Pages 静态站）只是公开阅读工具，不连接笔记数据库，也不提供登录、模型调用或业务 API。

## 文档有两条阅读路线

**普通用户沿使用手册完成真实操作；研发人员沿技术方案理解保证与失败边界。** 章节中的“支持”描述现有入口和实现，不替代实际设备、模型质量、签名、公证或生产部署验收。

[完整使用手册 →](guide/index.md)　[全面技术方案 →](technical/index.md)
