# 文档站公开构建，产物可独立部署

**项目介绍、使用手册和技术方案统一维护在 `doc`；VitePress 只构建静态阅读页面，不运行笔记 API、不连接用户数据、不调用模型。** 仓库公开后，文档站通过专用 GitHub Pages 工作流发布，不需要修改应用部署配置。

## 读者分层决定信息结构

| 目录 | 读者与目的 | 内容边界 |
| --- | --- | --- |
| `doc/index.md` | 普通用户认识产品 | 定位、典型任务、客户端与数据位置、阅读入口 |
| `doc/en` | 英文读者快速了解与开始使用 | 英文主页和快速开始，链接中文详细手册 |
| `doc/guide` | 使用者完成真实操作 | 安装、资料、助手、客户端、备份与故障处理 |
| `doc/technical` | 研发理解并扩展实现 | 数据/执行/权限/状态、取舍、接口、资源与失败边界 |
| `doc/development.md` | 维护者运行命令 | 环境、模块入口、门禁、实包与迁移操作 |
| `doc/architecture` | 架构速览与既有图示 | 链接详细技术合同，避免复制整份方案 |

页面是持续维护的产品文档，不保留需求对标、审批矩阵、开发阶段记录或测试流水账。截图使用合成资料；合法开源依赖、模型和字体归属保留。文档是公开内容，不能写入个人笔记、真实密钥、私有主机地址或内部运行记录。

## 使用成熟开源组件完成阅读能力

文档站使用 VitePress 1.6.4（MIT），以 Markdown 为权威内容；Mermaid 和兼容插件渲染机制图。搜索使用本地索引，不接第三方搜索服务。默认主题提供手机目录、页内大纲、前后篇导航、语言入口和明暗主题，定制只调整产品色与中文排版。

关键文件：`doc/.vitepress/config.mts`、`doc/.vitepress/theme`、`tests/docs-site.test.ts`、`scripts/docs-smoke.mjs`。

## 三条命令覆盖编写、构建与查看

```bash
pnpm docs:dev
pnpm docs:build
pnpm docs:preview
```

- 开发与预览仅监听 `127.0.0.1`；终端会输出实际端口。
- 构建输出 `dist/docs`；缓存在 `.data/docs-cache`，不作为文档或源码提交。
- 构建检查内部链接，不使用全局忽略失效链接来掩盖缺页。
- 图片、样式、脚本与搜索索引随静态产物交付；它不包含笔记数据库、模型凭据、用户附件或登录会话。

生成目录需通过 HTTP 服务查看，不建议直接打开 `index.html` 的 `file:` 地址。

## 项目子路径通过显式配置构建

默认 `DOCS_BASE=/`。部署在 GitHub 项目页时，工作流按仓库名设置路径前缀：

```bash
DOCS_BASE=/chengji/ pnpm docs:build
pnpm docs:preview
```

`DOCS_BASE` 必须是以 `/` 开始和结束的目录前缀。配置只接受路径段，不接受站外 URL、查询参数或凭据。它改变站点链接和资产前缀，不改变笔记应用的 API 地址或认证配置。仓库改名时工作流会按 `github.event.repository.name` 自动生成路径前缀，不需要手改应用配置。

macOS/Linux 的上述环境变量写法可直接使用；Windows PowerShell 先设置 `$env:DOCS_BASE = '/chengji/'`，再运行构建。

## GitHub Pages 使用独立工作流

`.github/workflows/pages.yml` 在推送 `main` 或手动触发时运行：

1. 安装锁定依赖并执行 `pnpm docs:build`，构建时设置项目子路径 `DOCS_BASE`。
2. 使用固定提交 SHA 的 `actions/configure-pages`、`actions/upload-pages-artifact` 和 `actions/deploy-pages` 上传 `dist/docs` 并部署到 `github-pages` 环境。
3. 权限限定为 `contents: read`、`pages: write`、`id-token: write`，不读取仓库密钥，不使用 `pull_request_target`。

在 GitHub 仓库设置中需要启用 **Pages → Build and deployment → GitHub Actions**；发布工作流和 `pages: write` 权限本身不会自动打开仓库设置。公开文档站不是笔记应用本身，不能用 Pages 静态站代替 Web/API 部署。若仓库尚未公开或 Pages 尚未启用，工作流失败不会影响应用打包；请先完成仓库与 Pages 设置。

## 文档进入工程门禁

```bash
pnpm maintain check docs
pnpm verify
```

模块检查包括文档入口与 Pages 配置测试、项目脱敏测试、真实构建、隔离 Chromium 导航/搜索/图示/中英文页面/手机旅程及 lint；全量门禁也执行构建和文档浏览器旅程。不能以仅检查 Markdown 文件存在代替实际站点构建和浏览器操作。

文档站描述当前实现，不等同于所有平台、模型或正式分发均已验收。文档目录不包含业务数据或模型调用入口。
