# 工程交付把环境、门禁、实包和迁移分开验证

**研发迭代优先保证 Web/Desktop 的关键链路可用，正式发布完整验证本次目标应用。** 环境、源码门禁、实际包、发布产物和迁移是不同证据；推到 `main`、CI 成功或本地开发包通过，都不能单独证明正式发布已验收。

## 研发优先验证关键链路，发布完整验证目标应用

```mermaid
flowchart TD
  C[本次变更与目标行为] -->|受影响单测、类型检查、lint| D[研发迭代]
  D -->|关键真实链路| W[Web 与 Desktop 可用]
  D -->|单测与静态检查| O[其他端基础正确性]
  W -->|记录验证范围，继续迭代| I[研发阶段交付]
  O -->|不等待无依赖的设备验收| I
  I -->|明确本次发布目标与候选修订| R[发布候选]
  R -->|完整门禁、CI 与对应实际产物| P[逐目标应用完整验证]
  P -->|关键旅程、持久化、恢复及失败路径| A[核对发布条件]
  A -->|证据不足或目标失败| B[暂停该目标发布，保留已有数据]
  A -->|全部目标条件满足且取得发布授权| F[允许进入发布操作]
```

*研发用关键链路缩短反馈周期；发布补齐本次目标应用的证据，不把“研发可用”直接升级为“全部平台可发布”。*

| 阶段 | 必须核对 | 不作为该阶段的通过依据 |
| --- | --- | --- |
| 研发迭代 | 针对目标行为的红绿测试、受影响 suite、types/lint；Web/Desktop 的真实关键链路，其他端单测 | 只加载页面、只生成包、把手机尺寸网页称为原生验收 |
| 研发阶段交付 | 按维护入口完成非付费门禁；明确通过的应用、修订与未验边界 | 无依赖的跨端设备、实包或付费验收拖住已可用的 Web/Desktop |
| 正式发布 | 先列本次目标平台/架构/分发方式；逐个验证实际候选包或部署、完整用户旅程、持久化与恢复、重要失败路径，以及 CI 和产物来源 | 本地构建代替 CI 下载包、模拟器代替物理设备、一个架构代替另一个架构、开发包代替签名分发 |

**研发通过不等于发布验收通过。** “各应用”以本次明确的发布目标为准：如果不发布某个平台，将其列为不在本次发布范围，而不是悄悄记为通过。目标包含 Mobile 时，研发阶段的单测不能替代发布阶段的原生客户端完整验证；正式签名或安装发行若在范围内，也须单独核对。

- **效率来自缩小反馈环，不来自掩盖失败**：独立任务有界并行，冲突的构建、端口、数据库与窗口串行；先跑受影响检查，不为每次小改重复已通过的设备或付费回合。
- **发布前补齐缺失证据**：使用对应修订的实际产物，记录运行模式、平台/架构、合成空间与关键断言。模型调用仅在明确授权后执行；零付费门禁不能证明真实模型质量。
- **失败和回滚保持受控**：CI 无法核实、构建失败或完整旅程未通过时，不宣布相应目标可发布；修复后重验受影响范围。保留失败证据，不自动覆盖业务数据、强推分支或升级全局工具链。

这是验收策略，不宣称所有发布检查已经自动接入。当前可执行入口、自动门禁与显式验收的实际边界，仍以 `pnpm maintain --list`、`pnpm verify --list`、目标 smoke 脚本和 `.github/workflows` 为准。

## 环境从 lockfile 重建，不迁移个人工具与凭据

| 层次 | 当前依赖 | 权威入口 |
| --- | --- | --- |
| 通用工具链 | Node 24、pnpm 10.33.0 | `.nvmrc`、根 `package.json` |
| 服务端与 Web 测试 | PostgreSQL、Docker、配置的 Chromium/Chrome | `infra/compose.dev.yml`、`scripts/setup.ts`、`playwright.config.ts` |
| Desktop | 官方 Electron、目标架构 native 模块、校验过的离线语义模型 | `scripts/package-desktop.ts`、`scripts/semantic-runtime-package.ts` |
| Mobile | 独立 lockfile、Expo/React Native、对应 SDK 和指定设备 | `apps/mobile/package.json`、`apps/mobile/acceptance` |
| 文档 | VitePress、本地搜索、Mermaid | `doc/.vitepress/config.mts` |

```bash
pnpm bootstrap
pnpm run doctor
pnpm maintain --list
pnpm verify --list
```

`bootstrap` 串行安装根与 Mobile 依赖，准备官方运行时和浏览器；`doctor` 实际启动、渲染、关闭浏览器。`--structural` 只能证明结构，不能证明业务可运行。保留独立锁文件，不能只在根目录安装后声称 Mobile 就绪。

密钥仅通过进程环境或系统钥匙串使用；不把已有用户 HOME、业务目录或 `.env` 当作新机安装材料。

## 运行模式使用不同入口，不共享隐式环境

| 目标 | 命令 | 实际含义 |
| --- | --- | --- |
| 独立 Desktop 开发 | `pnpm desktop` | 构建随包界面、启动本机业务，不需要独立 PostgreSQL 服务 |
| Web/API 热开发 | `pnpm dev` | Web 4343 / API 4342，独立本地数据库与附件目录 |
| Docker 体验 | `pnpm local` | 4340 同源入口，首次构建、后续复用镜像 |
| 状态检查与重建 | `pnpm local:status` / `pnpm local:rebuild` | 状态只读；重建才包含最新源码 |
| CLI | `pnpm cli --help` | 授权磁盘原文件，不是完整笔记服务客户端 |
| 文档 | `pnpm docs:dev` | 本机静态阅读，不启动业务 API |

自动测试清除继承的数据库、认证、桌面远程地址与真实模型 Key，固定模型关闭、tracing 关闭。测试只操作自己建立的合成空间，不停止其他窗口、删除保留卷或占用默认设备。

## 可执行模块和全量门禁是持续维护入口

`pnpm maintain --list` 给出模块、源码、启动、构建和验收前提。`pnpm maintain check <module>` 选择受影响检查；`pnpm verify` 串行执行全量非付费门禁并输出本轮报告。

门禁覆盖核心/API/Agent/CLI、Mobile 状态与独立 types/lint、原生驱动、磁盘原文件安全旅程、根 types/lint、文档构建、Web 构建与隔离浏览器旅程。新增流程应同步映射与目标行为测试，不靠 README 手写“已通过”维持状态。

```mermaid
flowchart TB
  Source[源码与文档变更] -->|受影响测试与检查| Local[本地验证]
  Local -->|提交请求| PR[PR 非付费门禁]
  PR -->|main 或手动触发| Gate[全量门禁与新机安装]
  Gate -->|并行构建| Web[Web 静态与 Linux 镜像]
  Gate -->|并行构建与实包操作| Mac[macOS arm64 / x64]
  Windows[Windows x64 工作流] -->|窗口与迁移验收| WinZip[Windows 开发 ZIP]
  Web -->|SHA256 与 manifest| Files[可下载产物]
  Mac -->|应用 ZIP 与校验和| Files
  WinZip -->|校验和| Files
```

*Windows 是独立目标平台工作流；源码 PR 门禁、main 打包和实际下载包复验是不同证据。*

新机隔离回归使用 `scripts/clean-room.Dockerfile`，不挂宿主 HOME、凭据、依赖或业务数据。上下文探针 `pnpm test:context` 使用根配置指定的固定 CLI 版本和本地协议桩；只证明真实加载与工具拒绝，不证明模型会自主选对 skill。

## 真实离线语义回归需要校验过的模型材料

`pnpm exec tsx scripts/prepare-semantic-model.ts` 准备固定修订、许可证与 SHA256 校验的公开多语言模型。给 `AI_NOTES_SEMANTIC_MODEL_DIR` 显式目录后，门禁才能执行真实离线检索旅程及 native 生命周期用例。

缺少材料时的 skip 必须报告，不以关键词结果或桩替代真实模型。离线 ONNX 推理不调用付费 API；Node、Electron 和各平台 native runtime 的打包与生命周期仍需分别验证。

## 本地自动转写：桌面随包模型，Web/API 可配合 ffmpeg

`pnpm exec tsx scripts/prepare-transcription-model.ts` 把固定修订、MIT 许可证与 SHA-256 校验的公开 Whisper small 量化模型准备到 `.data/whisper-model`（约 242 MB，较 base 模型在中文短语音上识别更完整，但 CPU 推理更慢；旧目录需显式 `--replace` 才会在校验新模型后替换）；`pnpm dev` 默认读取该目录，其他运行方式可设 `AI_NOTES_WHISPER_MODEL_DIR`。桌面构建与打包会自动准备并把模型、`transcription-worker.mjs` 和独立推理依赖放入 `resources/whisper-model` 与 `resources/licenses/`，asar 打包时模型解包到物理目录并把 `AI_NOTES_WHISPER_MODEL_DIR` 指向该目录；界面在浏览器/Electron 内用 Web Audio 把录音解码、下混为 16 kHz 单声道 WAV 后提交，临时 WAV 由内置纯 JavaScript WAV 解码器直接转成 PCM，因此桌面版不需要系统 `ffmpeg`。

Web/API 直接调用转写接口上传非 WAV 音频时仍使用服务端 `ffmpeg` 解码为 16 kHz 单声道 PCM（可用 `AI_NOTES_FFMPEG_PATH` 覆盖）；WAV 直接走内置解码器。推理在独立子进程中进行 CPU 计算并把繁体结果转为简体；缺失或损坏模型会返回明确的 503 `TRANSCRIPTION_MODEL_UNAVAILABLE`，录音保留且不生成文字。模型与音频均不出本机，不调用付费 API。`POST /api/assets/:id/transcription` 默认转写已保存的笔记录音附件，也可携带浏览器准备好的 WAV multipart（原附件保持不变），编辑器在每段录音节点旁提供可重复触发的转写按钮并原位替换紧邻的转写段落；`POST /api/transcription` 供编辑器 **语音输入** 和 AI 助手聊天输入框直接上传临时 WAV 并返回文字，临时文件在请求结束后删除且不写入附件表。手机端目前仍未接入自动转写；Docker 镜像已安装 ffmpeg，需自行把已校验模型放入数据卷的 `whisper-model` 目录或挂载后设置目录。

录制来源：Web 编辑器经浏览器 `getDisplayMedia` 获取标签页音频；桌面版为受信渲染进程注册 `setDisplayMediaRequestHandler`，macOS 15+ 使用系统选择器，Windows 经 screen 捕获配合 `loopback` 录制系统音频，其他平台或系统不支持时只返回视频，界面会明确提示未获得系统声音而不会伪造录音。硬件采集与系统授权弹窗仍需在真实桌面环境验收。

## 分发包包含业务运行时，不包含用户资源

| 目标 | 构建/CI | 内容与限制 |
| --- | --- | --- |
| Web | `pnpm package:web`；`.github/workflows/package.yml` | 静态 TAR、Linux amd64 API/Web 镜像 TAR、manifest 和 SHA256SUMS；静态文件单独运行缺同源 API |
| macOS arm64/x64 | `pnpm desktop:package`；package workflow 两个 runner | `.app` ZIP、随包界面、本机 API 与离线推理；未签名、未公证开发包 |
| Windows x64 | `.github/workflows/windows-desktop.yml` | 实际 `.exe` 窗口/媒体持久化与迁移后归档开发 ZIP；不是正式安装器或签名认证 |
| Mobile | 独立 Expo 开发和平台 SDK | 当前无自动正式签名分发链；Expo Go 或组件测试不等于安装包验收 |

打包不携带数据库、私人附件、稳定服务端认证 secret、模型/GitHub 凭据。自动工作流不创建正式 Release，不启用生产部署或自动升级。依赖中保留合法开源许可证，随包模型和字体保留相应许可。

## 下载产物先验证来源，再操作实际运行时

```bash
python3 -I scripts/artifact-acceptance/pipeline.py \
  --repo OWNER/REPOSITORY \
  --github-user LOGIN \
  --report-directory /absolute/new/evidence-directory \
  --expected-sha <完整提交SHA> \
  --run-id <成功打包运行ID>
```

入口必须显式选择仓库和调用方指定的 GitHub 账号，不回退到环境中的其他身份；核对工作流、完整 SHA、job、artifact 身份与 digest，再安全解压到新目录，实际运行 Web 镜像和两个 Mac 包。脚本与下载材料隔离，不读取下载目录里的解释器模块，不自动重试、不调用模型。

Apple 芯片主机上的 x64 包经 Rosetta 运行，Linux amd64 镜像可能经过 Docker 模拟；不能称为对应物理真机。Windows 的实际窗口验收由 Windows runner 单独提供，当前下载验包脚本不覆盖 Windows。

## 数据迁移保留内容，不复制访问能力

| 方式 | 范围 | 不能代替 |
| --- | --- | --- |
| 单篇笔记 JSON | 标题与当前结构化正文，导入创建新笔记 | 空间完整备份 |
| 资料库快照 | 当前笔记、附件与原件；UI 恢复到新目录 | 历史版本、会话、记忆与任务迁移 |
| Desktop workspace 迁移 | 关闭 profile 的数据库、assets 与 library | Keychain、Cookie、磁盘目录授权与 file-history |
| 服务端 backup/restore | PostgreSQL 与引用附件，采用服务端工具格式 | 直接导入 Desktop 的 workspace 备份 |

备份与恢复使用同版本实际运行时，持有 profile 单实例锁并核对 worker PID，只写不存在的新目标；路径、文件集合、数据库格式和 SHA256 先校验。校验和防损坏，不证明来源可信。原空间和备份都含私人内容，不能提交到 Git 或公开托管。

操作示例和完整限制集中在[研发指南](../development.md)与[用户备份手册](../guide/backup-and-troubleshooting.md)。

## 生产、设备和模型是独立验收维度

文档站通过 `.github/workflows/pages.yml` 发布到 GitHub Pages，只上传 `dist/docs` 静态页面，不包含业务数据库或用户数据。`render.yaml` 是可选部署描述，不是线上服务已运行的证明。非本机数据库使用 direct connection 与验证证书的 TLS；不要用 pooler、共享其他项目资源或自动覆盖已有数据。

真实模型只按明确授权使用专属凭据与合成资料，tracing 关闭，不重复成功的付费用例。Android/iOS 必须显式设备与对应原生驱动，签名、公证、正式发布、付费基础设施和数据覆盖均另需授权。

源码与映射：`scripts/setup.ts`、`maintain.ts`、`verify.ts`、`package-web.ts`、`package-desktop.ts`、`semantic-runtime-package.ts`、`artifact-acceptance/pipeline.py`、`.github/workflows`。
