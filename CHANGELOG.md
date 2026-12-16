# Changelog

All notable changes to Chengji are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-16

Initial open-source development preview.

### Added

- Personal notes workbench with rich-text editing, folders, favorites, images, audio attachments, tables and export.
- Document library with original-file uploads, extraction, versions, full-text and optional offline semantic search, plus explicit provenance.
- Controlled AI assistant with note-linked and independent conversations, streaming replies, append/undo, proposals, approval receipts, personal memory, background tasks, Master/Worker delegation, tools and text Skills.
- Independent local Desktop runtime (Electron + PGlite) with offline semantic search, system keychain model credentials, explicit remote mode, original-file directory authorization with preview/confirm/restore, and closed-workspace backup/restore migration.
- Local audio transcription with pinned Whisper small quantized ONNX model, per-recording transcribe/retranscribe actions, editor dictation and assistant draft voice input. Desktop packages bundle the checksum-verified model, transcription worker and in-app audio decoding; Web editor supports browser-consented tab-audio capture, while Desktop registers a trusted display-media handler with system picker on macOS and system-audio loopback on Windows.
- Web/API service with PostgreSQL, Better Auth/GitHub sign-in, Docker Compose and Render examples, CLI for authorized original files, and Expo-based mobile client.
- VitePress documentation site in Chinese and English, published to GitHub Pages, with local search and rendered architecture diagrams.
- Parallel unit and browser test execution, affected-test selection (`pnpm test:affected`) and release packaging workflows for Web and macOS/Windows development packages.

### Notes

This is an unsigned development preview. Remote model providers require your own credentials and network access and may charge fees. Packaged Desktop includes the offline speech transcription model and worker and does not require `ffmpeg`; Web/API deployments still prepare the model and use server `ffmpeg` for non-WAV direct API uploads.
