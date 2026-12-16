# Create your first note in your own space

**Desktop works locally without registration or a self-hosted server; notes work without an AI key.** Web and Mobile connect to a server and do not automatically share data with a Desktop workspace.

This project is an open-source development preview. Installers and packages are unsigned preview builds, not production releases.

## Choose a client and data location

| Client | Where data lives | Boundary |
| --- | --- | --- |
| Desktop (default) | Local database, attachments and conversations on this computer | No separate server required; remote AI still uses network access |
| Web | Your self-hosted or authorized service, signed in from the browser | Not an offline note library |
| Mobile | Native development client connected to a server address | Cannot open a Desktop local workspace directly |
| CLI | Original files in an authorized directory | Not a complete note management UI |

## Download the Mac or Windows app directly

**No GitHub account or login is required.** Confirm your computer type, then click the matching link:

<ReleaseDownloads locale="en" />

Not sure which Mac chip you have? Open the Apple menu → **About This Mac** and check “Chip” or “Processor”: Apple M-series uses the Apple silicon build; Intel uses the Intel build.

### First launch

1. Click the matching download link above; your browser downloads a ZIP file.
2. Double-click to extract it. On macOS, drag `Chengji.app` into Applications. On Windows, extract the whole folder and double-click `Chengji.exe` (keep sibling files; do not copy only the exe).
3. macOS may block the first launch because the preview is unsigned and not notarized. First try right-clicking `Chengji.app` → **Open**. If it is still blocked, open **System Settings → Privacy & Security**, click **Open Anyway** near the bottom and confirm. On Windows, if SmartScreen appears, choose **More info → Run anyway**.
4. Open the app and click **New note**. No registration, login or developer tools are required.

> Download only from the project's <ReleaseLink>GitHub Releases</ReleaseLink>. Unsigned preview builds trigger security warnings; if you cannot confirm the source or do not want to continue, do not bypass the warning and do not disable system protections. There is no signed build or auto-update yet; back up the local workspace before upgrading or moving computers. For integrity verification, compare against <ReleaseLink asset="SHA256SUMS.txt">SHA256SUMS.txt</ReleaseLink>. Developers can still build locally with `pnpm desktop:package`; see `doc/development.md`.

## Enable AI only when needed

1. Open **Model settings** in the lower-left corner.
2. Enter your own DeepSeek API key and save it to the system keychain (on the desktop package).
3. Open the **AI assistant** beside a note and request an edit or summary.

Keys are not displayed back. AI calls use the official remote DeepSeek service, require network access and may incur fees. The relevant note and conversation context may be sent to the provider; “local workspace” does not mean offline model inference. Remove the key and disable AI at any time; notes remain local.

For Web/API deployments, configure model credentials and authentication only in the server runtime environment. Never commit keys, notes, attachments or backups to Git.

## Local development

Requirements: Node.js 24, pnpm 10.33.0, Docker for the full Web/API test environment, and the browser/device SDK for the target platform.

```bash
pnpm bootstrap
pnpm run doctor
pnpm dev
```

Useful entry points:

- `pnpm dev`: Web `http://127.0.0.1:4343`, API `http://127.0.0.1:4342`.
- `pnpm desktop`: standalone Desktop development build.
- `pnpm test:affected`: run checks related to the current changes.
- `pnpm verify`: full non-paid verification gate.
- `pnpm docs:dev`: preview this documentation locally.

Packaged Desktop bundles the checksum-verified offline Whisper model and transcription worker; recordings are decoded to 16 kHz mono WAV inside the app, so `ffmpeg` is not required. Web/API deployments can prepare the same model with `pnpm exec tsx scripts/prepare-transcription-model.ts`; their server uses `ffmpeg` for non-WAV direct API uploads. See `doc/development.md` in the repository for details.

## Continue reading

- [Chinese handbook: notes and library](/guide/library)
- [Chinese handbook: assistant, tasks and Skills](/guide/assistant)
- [Chinese technical documentation](/technical/)
- Repository root documents: `CONTRIBUTING.md` and `SECURITY.md`
