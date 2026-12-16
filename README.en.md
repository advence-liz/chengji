# Chengji

[简体中文](README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [License](LICENSE)

**Chengji (澄记) is an open-source personal notes workspace with controlled AI assistance.** Notes, source files, search, conversations, tasks, personal memory and authorized disk-file edits stay within explicit data boundaries.

![Chengji desktop workspace: navigation and notes on the left, editor in the center, AI assistant on the right](doc/images/desktop-workspace.png)

*Screenshot from the real desktop UI using synthetic content.*

## Highlights

- **Notes workbench**: rich-text editing, folders, favorites, images/audio/tables, autosave, versions and export.
- **Library**: upload originals, extract text, keep versions, search by keywords or optional offline semantic embeddings, and preserve provenance.
- **Controlled AI assistant**: note-linked or standalone conversations, streaming replies, append/undo, proposals, approval receipts, personal memory, background tasks, Master/Worker delegation and Skills.
- **Independent desktop runtime**: Electron + PGlite local workspace, bundled offline semantic search and speech transcription, OS-keychain model credentials, authorized disk-directory edits, and closed-workspace backup/restore migration.
- **Voice input and local transcription**: the desktop app bundles the pinned Whisper small quantized model, CPU transcription worker and in-app audio decoding for offline transcription; Web/API can prepare the same model with `ffmpeg`. Editor and assistant dictation are supported, the Web editor can capture browser-consented tab audio, and Desktop captures a chosen screen or system audio through system sharing (Windows system-audio loopback; macOS 15+ system picker, with audio availability depending on the OS version).
- **Self-hosting and clients**: Web/API server, Docker Compose and Render examples, CLI for authorized original files, and an Expo mobile client.

## Download the development preview (Mac / Windows)

This is an unsigned **development preview**. Download it directly from GitHub Releases; **no GitHub account or login is required**. Packages are provided for macOS (Apple silicon and Intel) and Windows x64.

| Your computer | Direct download | App after extraction |
| --- | --- | --- |
| macOS Apple silicon (M1 / M2 / M3 / M4) | [Download for Apple silicon](../../releases/latest/download/Chengji-macos-arm64.zip) | `Chengji.app` |
| macOS Intel | [Download for Intel](../../releases/latest/download/Chengji-macos-x64.zip) | `Chengji.app` |
| Windows x64 | [Download for Windows](../../releases/latest/download/Chengji-windows-x64.zip) | `Chengji.exe` |

Not sure which Mac chip you have? Open the Apple menu → **About This Mac** and check “Chip” or “Processor”: Apple M-series uses the Apple silicon build; Intel uses the Intel build.

### First launch

1. Click the matching download link above; your browser downloads a ZIP file.
2. Double-click to extract it. On macOS, drag `Chengji.app` into Applications. On Windows, extract the whole folder and double-click `Chengji.exe` (keep sibling files; do not copy only the exe).
3. macOS may block the first launch because the preview is unsigned and not notarized. First try right-clicking `Chengji.app` → **Open**. If it is still blocked, open **System Settings → Privacy & Security**, click **Open Anyway** near the bottom and confirm. On Windows, if SmartScreen appears, choose **More info → Run anyway**.
4. Open the app and click **New note**. No registration, login or developer tools are required.

> Download only from the project's [GitHub Releases](../../releases). Unsigned preview builds trigger security warnings; if you cannot confirm the source or do not want to continue, do not bypass the warning and do not disable system protections. There is no signed build or auto-update yet; back up the local workspace before upgrading or moving computers. For integrity verification, compare against [SHA256SUMS.txt](../../releases/latest/download/SHA256SUMS.txt). Developers can still build locally with `pnpm desktop:package`; see [doc/development.md](doc/development.md).

## Enable AI with your own key

Notes work without an AI key. In the packaged desktop app, open **Model settings**, enter your own **DeepSeek API key**, and save it to the system keychain. Then open the **AI assistant** beside a note.

AI requests go to the official remote DeepSeek service, require network access and may incur fees. Relevant note and conversation context may be sent to that provider; “local workspace” does not mean offline model inference. Review context before sending and never share your key. Remove the key and disable AI at any time; notes remain local.

## Quick start from source

Requirements: Node.js 24, pnpm 10.33.0, Docker for the full Web/API test environment, and target-platform browser/device SDKs as needed.

```bash
pnpm bootstrap
pnpm run doctor
pnpm dev
```

- Web: `http://127.0.0.1:4343`; API: `http://127.0.0.1:4342`.
- Standalone desktop development: `pnpm desktop`.
- Documentation preview: `pnpm docs:dev`.
- Affected checks: `pnpm test:affected`; full non-paid gate: `pnpm verify`.

Packaged Desktop bundles the checksum-verified offline Whisper model and transcription worker and decodes recordings inside the app, so local transcription does not require `ffmpeg`. Web/API deployments can prepare the same model with `pnpm exec tsx scripts/prepare-transcription-model.ts` and use `ffmpeg` for non-WAV direct API uploads; the browser UI still decodes recordings to 16 kHz mono WAV locally before requesting transcription. See the English quick start (`doc/en/quick-start.md`) and the development guide (`doc/development.md`) in the repository.

## Data boundaries

- Desktop stores data locally by default; Web and Mobile connect to a server and do not automatically sync with a Desktop workspace.
- AI plans and replies are not proof of persistence. Check save status, proposal state and operation receipts.
- Backups contain private content; never commit keys, notes, attachments or backups to Git or public services.
- Authorized disk-file changes require explicit directory consent, preview and confirmation.

## License and attribution

Source code is licensed under [Apache License 2.0](LICENSE). Documentation prose is licensed under [CC BY 4.0](LICENSE-DOCS). Models, fonts and third-party components retain their licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Internal compatibility identifiers such as `AI_NOTES_*` environment variables, the `ainotes://` scheme and the historical local data directory remain stable to avoid breaking existing data.
