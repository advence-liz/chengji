---
name: ai-notes-maintain
description: 维护各模块、启动本地调试、验证和打包发布澄记 Chengji 时使用。
---

# 澄记 Chengji 维护

先运行 `pnpm maintain --list`，从实际模块目录选择源码、检查和运维入口；用 `pnpm verify --list` 查询自动与显式验收边界，不从历史报告猜当前状态。

## 新机先重建环境，不复制个人工具目录

- 安装 Node 24（版本入口 `.nvmrc`）和 `package.json` 指定的 pnpm，再运行 `pnpm bootstrap`：串行按根与 Mobile lockfile 安装，准备 Electron 和用户缓存 Chromium，不 sudo、不加载 dotenv、不搬凭证。
- 运行 `pnpm run doctor`：检查知识入口、依赖并真实启动浏览器；`--structural` 仅结构检查，不代表机器可运行。默认与 Web 测试同用 Chromium；`AI_NOTES_TEST_BROWSER=chrome` 才显式选系统 Chrome。Docker 只读诊断是可选项，Web 本地数据库与构建仍需它可用。
- 改维护入口、rules 或 skill 后运行 `pnpm test:context`；CLI 必须匹配 `package.config.contextCliVersion`。它用临时 HOME 和本机协议桩验真实加载、按路径注入、skill 按需展开与禁用工具；不调用外部模型，也不能证明模型会主动选对 skill。
- 全新机器回归入口为 `scripts/clean-room.Dockerfile`：无缓存构建后运行，不挂宿主 HOME、凭证、依赖或业务数据；容器串行 bootstrap、doctor、verify。CI 保留日志与报告，不把 workflow 配置当成 required checks 已生效。

## 本地启动

- Docker Desktop 和 Node 24 可用时，直接运行 `node scripts/local.ts`；首次构建，后续复用镜像。`--status` 只检查健康，`--rebuild` 才将源码变更构建进 Docker。入口为 http://127.0.0.1:4340。
- 需要源码热更新时运行 `pnpm dev`；它准备独立 PostgreSQL 数据库和附件目录，在 Web 4343 / API 4342 启动。保留 Docker 服务；Ctrl+C 只停止本次启动的子进程。
- 服务端口被占用先核对进程归属，不停止其他验收窗口，不删除容器卷或测试账号。凭证从自己的容器运行环境复用，不写凭证文件。

## 修改与验收

1. 阅读目标源码，定位根因；先运行能证明目标行为错误的失败测试，再最小修复。
2. 迭代时用 `pnpm test:affected`（可加 `--dry-run` 先看映射）或 `pnpm maintain check <module>` 只跑受影响检查，保留报告；交付前串行执行 `pnpm verify`，失败时停止并调查，不绕过断言。
3. GUI 变更实际操作对应 Web、打包 Desktop 或指定移动设备；从目录列出的 acceptance 脚本选择，不把单测通过称为设备验收。
4. 默认关闭付费模型和 tracing；真实模型仅按用户明确授权使用官方 DeepSeek，密钥只留进程环境，不重复成功的付费回合。

## 私有业务数据另行迁移，不随环境复制

- 桌面先关闭选定 profile，运行 `pnpm desktop:data backup --app <absolute .app> --profile <closed profile> --output <new backup directory>`；应用取得同一 profile 单实例锁后，仅快照关闭的 `workspace`，不复制打开中的 PGlite。
- 将备份放到新机器的私有目录，用同版本应用运行 `pnpm desktop:data restore --app <absolute .app> --profile <new nonexistent profile> --from <backup directory>`；校验清单、数据库格式与 SHA256 后才写全新目标，不覆盖现有空间。仅恢复自己信任的备份；校验和防损坏，不提供来源认证。
- 迁移包含笔记、附件、版本、会话、checkpoint 和个人记忆；不含系统钥匙串、浏览器会话、原文件授权或 file-history，新机需重新配置模型及目录权限。备份含私有内容，勿提交或上传公共服务。服务端 PostgreSQL 仍使用 `pnpm backup` / `pnpm restore`，不是同一格式。
- 用实际包运行 `AI_NOTES_DESKTOP_PACKAGE=<absolute .app> pnpm exec tsx apps/desktop/src/migration.smoke.ts`，验备份、恢复新空间、重开与拒绝活动／损坏目标；只在独立合成空间验，不关闭用户保留的窗口。

## 打包与发布

- 本地 Web 交付用 `pnpm package:web`：校验输出目录的 SHA256SUMS 和 manifest，再实际运行该 Docker 镜像。静态包需要同源 API；数据库、附件、稳定 auth secret 都是运行时资源，不在包内。
- 本地桌面包用 `pnpm desktop:package`；默认从 `app://notes` 独立运行，无需服务、Docker、登录或系统 `ffmpeg`。构建会把校验过的离线语义模型、Whisper 模型和转写进程打进应用（冷构建需要下载固定公开模型）。运行 `AI_NOTES_DESKTOP_PACKAGE=<absolute .app> pnpm exec tsx apps/desktop/src/standalone.smoke.ts`，保留本地验收空间，无付费调用；验证随包离线转写（含静音 WAV 与界面内解码）以及合成麦克风采集经真实 Electron 权限路径完成；系统屏幕选择弹窗与物理音频设备不在自动验收内。授权真实 DeepSeek 后才加 `--model`，密钥仅通过进程环境提供。
- Apple Silicon 上回归 x64，**先从目标提交本地构建，不等 CI ZIP**。用 `git archive <full SHA>` 导出到全新的构建目录，将独立安装的 Intel Node 24 的 `bin` 放在 `PATH` 首位（可用 `node-darwin-x64` 的固定版本，无需替换全局 Node）；先确认 `node -p process.arch` 输出 `x64`。打包脚本按 `process.arch` 选择 Electron 和 Keychain 原生绑定，不能只在 arm64 Node 上给打包命令加架构字符串。
- 用 Intel Node 执行 `ELECTRON_SKIP_BINARY_DOWNLOAD=1 pnpm --dir "$build" install --frozen-lockfile`，再执行 `pnpm --dir "$build" desktop:package`。让打包步骤自己获取或复用同版本官方 x64 Electron，不要另外并行下载同一份；首次仍需下载官方运行时，后续保留 macOS 的 `~/Library/Caches/electron`；可用锁定版本 `node_modules/electron/checksums.json` 中对应文件名的 SHA256 核对缓存。已有经官方 SHA256 验证的 ZIP 时，用 `AI_NOTES_ELECTRON_ZIP_DIR=<zip directory>`，不要把 arm64 缓存或旧业务包当作 x64 运行时。
- 本地 x64 验收先用 `file` 确认 `.app` 主进程为 `x86_64`，并用 `arch -x86_64 /usr/sbin/sysctl -n sysctl.proc_translated` 确认 Rosetta 返回 `1`。用宿主 arm64 Node 运行验收脚本，设 `AI_NOTES_DESKTOP_TEST_ARCH=x64`（启用 Rosetta 超时档）、`AI_NOTES_DESKTOP_PACKAGE=<absolute .app>`，串行运行 `standalone.smoke.ts --credentials`、`migration.smoke.ts`、`native.smoke.ts`，禁用付费模型与 tracing。保留源提交 SHA、架构检查和实际报告，标注「本地构建」，不能替代 CI 上传产物的来源、下载校验或实跑。
- 模型设置完整用户旅程用同一脚本 `--credentials`：合成值实写本轮独立 profile 的系统钥匙串，验保存、重启读取、输入不回显和持久移除，零模型调用；CI 两架构打包均执行。明确授权官方 DeepSeek 后用 `--keychain-model`：真实 Key 经密码框保存，应用启动环境不注入 Key，重启后完成一次模型回合，再通过 UI 移除并重启验证停用；finally 核实本轮钥匙串条目清理成功，真实 Key 不进报告或文件。
- 显式云端模式另验：`AI_NOTES_DESKTOP_PACKAGE=<absolute .app> AI_NOTES_DESKTOP_SERVICE_URL=<service origin> pnpm exec tsx apps/desktop/src/native.smoke.ts --web --keep-profile`；这不能替代独立运行验收。原文件 Agent 使用 `apps/desktop/src/agent.smoke.ts --paid`，需单独的真实模型授权。
- Web/macOS 的 GitHub Actions 入口是 `.github/workflows/package.yml`；公开文档页由 `.github/workflows/pages.yml` 发布到 GitHub Pages，只上传 `dist/docs`，推送 `main` 自动触发，也可手动或用 `v*` 标签触发；复用同一全量验证后，再上传 Web 静态包、Linux Docker 镜像和 macOS arm64/x64 ZIP。PR 单独运行验证，普通推送不重复启动验证工作流；打包不部署网页或创建正式 Release。macOS 包未签名、未公证；移动签名分发尚未配置。
- Windows x64 默认走 `.github/workflows/windows-desktop.yml` 的 `windows-2025` runner（PR、推送 `main` 或手动触发），不必搭本地虚拟机或先下载 ZIP。用 x64 Node 24 执行 `pnpm install --frozen-lockfile`、`pnpm desktop:package`，确认唯一的 `dist/desktop-*/Chengji-win32-x64/Chengji.exe`。本地复跑也须在有交互桌面的 Windows x64 上；PowerShell 用 `$env:AI_NOTES_DESKTOP_PACKAGE = '<Chengji.exe 的绝对路径>'` 指向实际包，不用 Mac 上的 Docker 或单测替代。
- Windows 验收串行运行 `pnpm exec tsx apps/desktop/src/windows.smoke.ts` 和 `pnpm exec tsx apps/desktop/src/migration.smoke.ts`，使用同一个 `.exe`、各自独立的合成工作区，禁用付费模型和 tracing。第一步确认窗口可见、新建笔记后重启可读、随包 Whisper 离线转写静音 WAV、PNG 能解码且 WAV 播放时间实际前进；第二步验关闭后备份、恢复至全新目录并核对数据，同时拒绝活动工作区、损坏备份和覆盖已有目标。
- Windows 查收时按提交 SHA 核对 CI job、`chengji-windows-ui-<SHA>` 的 JSON 报告和截图，以及 `chengji-desktop-windows-x64-<SHA>` 中的 `Chengji-windows-x64.zip` 和 `SHA256SUMS`；仅验收通过后上传开发 ZIP。CI 实跑不等于下载包复验，也不覆盖正式安装器、签名、系统凭证写读或物理音频设备。
- 用户授权上传或发布后才进行对应远端写操作；使用调用方明确选择且具仓库权限的 GitHub 账号，不自动切换身份。核对提交 SHA、每个 Actions job 和下载产物，源码/YAML 校验通过不等于远端运行通过。Web/macOS 下载验包入口（不含 Windows）：`python3 -I scripts/artifact-acceptance/pipeline.py --repo OWNER/REPOSITORY --github-user LOGIN --report-directory <new absolute directory> --expected-sha <full SHA> --run-id <successful package run>`；仅使用显式指定账号的已存凭据，脚本与下载数据分离，先验来源、校验和与安全解压，再真跑 Web 镜像及两个 Mac 包，无模型、无自动重试。
- 云端部署读取 `render.yaml` 和 API 模块 requirements；使用独立 Neon direct connection，不共享其他项目资源。先备份数据库与引用附件；恢复只到新目标，不自动覆盖或回滚原库。新建付费资源、正式签名和生产发布另需授权。

只报告本轮实际执行的命令、红绿结果、报告/产物绝对路径和未验边界；不要把构建、模拟器、真实设备或正式分发混为一谈。
