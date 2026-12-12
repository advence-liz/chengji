# 研发与维护指南

**本文面向研发和维护者：研发优先验证 Web/Desktop 关键链路，正式发布完整验证本次各目标应用。** 普通用户从 [快速开始](guide/quick-start.md)和[完整使用手册](guide/index.md)开始。全面实现说明见[技术方案](technical/index.md)。

验收策略统一见[两阶段工程交付](technical/engineering-and-operations.md#研发优先验证关键链路发布完整验证目标应用)：日常先跑受影响测试、类型检查和 lint，Web/Desktop 验真实关键旅程，其他端以单测为主；研发交付保留全量非付费门禁，正式发布再补齐各目标应用的完整实包/部署与产物验收。**推到 `main` 不代表正式发布完成。** 本文提供实际命令，不重复维护另一份验收矩阵。

[启动开发环境](#开发环境按-lockfile-重建) · [架构与边界](#技术架构与运行指南分开维护) · [测试打包](#自动验证通过后才构建分发包) · [下载验包](#下载产物必须核来源再实际运行) · [数据迁移](#业务数据迁移只写新目标)

## 开发环境按 lockfile 重建

前提：Node.js **24**、pnpm **10.33.0**。Web/API 服务和完整测试需要 Docker；移动端另需对应平台 SDK、设备和 API 配置。

```bash
pnpm bootstrap
pnpm run doctor
```

`bootstrap` 串行安装根目录与 Mobile 各自的依赖，准备 Electron 与用户缓存 Chromium，不搬个人工具配置或凭证。请使用 **`pnpm run doctor`**，避免调用 pnpm 内置的同名命令。体检会实际启动、渲染并关闭浏览器；`--structural` 仅检查结构，不代表机器就绪。

| 目标 | 命令 | 行为 |
| --- | --- | --- |
| 独立桌面开发 | `pnpm desktop` | 构建随包界面并启动本机运行时，无需 Docker |
| Web/API 热开发 | `pnpm dev` | 准备隔离 PostgreSQL；Web `http://127.0.0.1:4343`，API `http://127.0.0.1:4342` |
| Docker 本地体验 | `pnpm local` | 入口 `http://127.0.0.1:4340`，首次构建后复用镜像 |
| 状态 / 重建 | `pnpm local:status` / `pnpm local:rebuild` | 前者只读，后者才将源码变更构建进镜像 |
| CLI 原文件工具 | `pnpm cli --help` | 读取、提案、确认、拒绝、恢复，不是完整笔记管理 CLI |
| 原生客户端 | `pnpm --dir apps/mobile android` / `pnpm --dir apps/mobile ios` | 构建原生开发客户端，需要平台 SDK、设备与可访问的 API |

开发启动可能继承终端模型配置；合成测试使用独立环境，关闭付费模型和 tracing。密钥只通过进程环境或桌面系统钥匙串使用，不写入 `.env`、脚本、报告或 Git。不要停止其他验收窗口、覆盖 profile 或删除保留的数据卷。

## 技术架构与运行指南分开维护

[技术架构](architecture/README.md)记录分层、各端行为、Agent 回合和数据归属；本指南集中记录运行、验证、打包与迁移操作。

## 自动验证通过后才构建分发包

```mermaid
flowchart TB
    PR[Pull request] -->|自动执行| PRChecks[非付费验证，不生成分发包]
    Push[main 推送 / v 标签 / 手动触发] -->|打包工作流调用| Checks[复用验证与新机安装回归]
    Checks -->|全部通过| Mac[macOS arm64 与 x64 并行构建]
    Checks -->|全部通过| Web[Web 静态包与 Linux amd64 镜像构建]
    Mac -->|实包 UI、钥匙串、迁移验收| Zip[应用 ZIP 与 SHA256SUMS]
    Web -->|归档与计算校验和| Image[静态 TAR、镜像 TAR 与 manifest]
    Zip -->|上传| Artifacts[Actions Artifacts]
    Image -->|上传| Artifacts
```

*自动打包不创建正式 Release，也不部署网站；失败会阻止下游产物构建。触发器与门禁的权威来源是工作流，不是历史测试报告。*

- `package.yml`（`.github/workflows/package.yml`）：推送 `main` 自动触发，也支持 `v*` 标签和手动触发。生成 macOS 双架构应用、Web 静态归档和完整 Linux amd64 API/Web Docker 镜像。
- `verify.yml`（`.github/workflows/verify.yml`）：PR 独立验证，打包时复用同一验证链，不在普通 main 推送上重复启动。
- 非付费验证包括根目录和 Mobile 测试、类型检查、lint、隔离浏览器旅程；另有真正从零安装的隔离环境回归与固定版本 CLI 探针。
- 两个 Mac runner 均运行实际 `.app`，通过独立空间、原文件安全、合成钥匙串保存 / 重启 / 移除、离线迁移后才归档。
- CI 不调用付费模型，不接收个人模型 Key。真实模型、设备界面、Apple 签名 / 公证、正式自动升级和移动签名分发需分别验收。
- Web 静态文件需同源 API；数据库、附件和稳定认证配置是运行时资源。公网部署后续处理，`render.yaml` 的自动部署保持关闭。

```bash
pnpm maintain --list
pnpm verify --list
pnpm maintain check desktop
pnpm verify
pnpm desktop:package
pnpm package:web
```

`pnpm verify` 串行运行全量非付费检查，输出本轮 `report.json` 路径。需要本地 PostgreSQL 与已安装的测试浏览器；不能替代真实设备和模型验收。

新机隔离入口是 `scripts/clean-room.Dockerfile`，无缓存构建后运行，不挂宿主 HOME、凭证、依赖、Docker socket 或业务数据。容器内使用测试数据库和 Compose 配置解析工具，串行 bootstrap、doctor、verify；不启动嵌套 Docker daemon。CI 保存日志与报告，不把存在 workflow 视为仓库保护规则已生效。

修改知识入口后，用固定版本执行上下文探针：

```bash
npm exec --yes --package=@anthropic-ai/claude-code@2.1.337 -- pnpm test:context
```

它只连接本地协议桩，验证真实 CLI 加载项目规则、按需展开 skill 和拒绝未授权工具，不验证真实模型自主选对技能。版本以 `package.config.contextCliVersion` 为准，全局 CLI 自动升级后不能放宽断言冒充通过。

## 下载产物必须核来源，再实际运行

入口要求 macOS、本机 Docker、Chrome、个人 GitHub 仓库权限，以及一个尚不存在的新证据目录：

```bash
python3 -I scripts/artifact-acceptance/pipeline.py \
  --repo OWNER/REPOSITORY \
  --github-user LOGIN \
  --report-directory /absolute/new/evidence-directory \
  --expected-sha <完整提交SHA> \
  --run-id <成功打包运行ID>
```

驱动核对成功工作流、完整 SHA、作业和 artifact 身份，校验外层 digest、内层 SHA256，再安全解压到独立目录；实际启动下载的 Web 镜像及两个 Mac 包，不以本地构建代替。不自动重试、不调用付费模型；保留失败证据与专用测试空间。

x64 包在 arm64 主机上经 Rosetta 运行、Linux amd64 镜像经 Docker 模拟运行时，报告必须明确，不能宣称 Intel / Linux 物理真机验收。未签名应用的运行测试也不证明正式安装、Gatekeeper 和分发已通过。

桌面旅程入口为 `apps/desktop/src/standalone.smoke.ts`，所有模式使用独立测试 profile：

| 模式 | 证据范围 |
| --- | --- |
| 默认 | 独立空间、媒体、会话、个人记忆与重启；不调用模型 |
| `--credentials` | 合成值实写 OS 钥匙串，保存 / 重启读取 / 移除；不调用模型 |
| `--keychain-model` | 授权真实 Key 经设置页保存，不注入应用环境 Key；重启调用模型后移除，再重启停用，finally 核实清理 |
| `--append` | 单独授权的真实 DeepSeek 追加 / 自然语言撤回验收 |

模型测试必须显式授权，Key 不进 argv、报告或普通文件；不无目的重复成功的付费回合。具体维护流程集中在 维护 skill（`.claude/skills/ai-notes-maintain/SKILL.md`）。

## 业务数据迁移只写新目标

先退出要迁移的 Desktop profile，使用同版本的实际应用：

```bash
pnpm desktop:data backup \
  --app "/absolute/AI Notes.app" \
  --profile /absolute/closed-profile \
  --output /absolute/new-backup-directory

pnpm desktop:data restore \
  --app "/absolute/AI Notes.app" \
  --profile /absolute/new-profile \
  --from /absolute/trusted-backup-directory
```

| 随备份迁移 | 排除并重新配置 |
| --- | --- |
| 笔记、版本、附件、会话、追加 / 撤回记录、checkpoint、个人记忆 | Keychain、登录 Cookie、原文件授权、file-history、开发环境 |

迁移取得 profile 单实例锁，并检查持久 worker PID；只能备份关闭的 workspace。恢复检查格式、路径、文件集合和 SHA256 后写入新目标，不覆盖已有空间。PID 复用可能保守拒绝操作，不自动杀进程或拆活锁。

校验和用于检测损坏，**不提供来源认证**；只恢复可信备份。备份包含私人内容，不提交或上传公共服务。服务端 PostgreSQL 的 `pnpm backup` / `pnpm restore` 是另一套格式，不能混用。

开发原则见 `CLAUDE.md`：有效失败测试在实现前，先查根因，完成前运行受影响测试、类型检查和 lint；普通用户说明留在 README，研发问题在本目录维护。
