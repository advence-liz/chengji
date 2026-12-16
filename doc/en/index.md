---
layout: home
hero:
  name: Chengji
  text: Turn personal records into useful material
  tagline: Notes, files, search and controlled AI in one personal workspace.
  image:
    src: /logo.svg
    alt: Chengji documentation
  actions:
    - theme: brand
      text: Quick start
      link: /en/quick-start
    - theme: alt
      text: 中文文档
      link: /
features:
  - title: Capture first, organize later
    details: Write notes with images, audio and tables; organize folders, favorites and uploaded source files.
  - title: Let AI act within explicit boundaries
    details: Choose sources, text Skills and write permissions, then review proposals, approvals, task progress and actual receipts.
  - title: Keep originals, versions and provenance
    details: Upload originals, extract text, search by keyword or optional offline semantics, and trace generated outputs to real files.
  - title: Local and server spaces stay distinct
    details: Desktop runs independently on your computer by default; Web and Mobile connect to a service; CLI works on authorized disk directories.
---

## An open-source personal workspace

**Chengji (澄记) is an open-source personal notes and controlled AI workspace, currently in development preview.** It does not include team administration, paid plans or signed production installers. Notes remain usable without a model; remote AI requires network access, your own credentials and may incur provider fees.

![Desktop workspace: navigation and notes on the left, editor in the middle, assistant on the right](../images/desktop-workspace.png)

*Screenshots use synthetic content. Local workspace runtime and remote model inference are separate boundaries.*

## Data boundaries at a glance

| Object | How it is stored and changed | Main boundary |
| --- | --- | --- |
| Notes | Structured document, attachments and revisions saved by the editor | Unsaved drafts are not persisted; conflicts are not silently overwritten |
| Library originals | Uploaded files, versions, extracted text and indexes | Saved original does not guarantee successful extraction |
| Authorized disk files | Explicitly selected directory; preview, confirm and restore | No automatic whole-disk import or silent model overwrite |

- **Desktop**: local database, bundled interface and offline semantic search/Whisper transcription; no server, Docker, login or host `ffmpeg` required in the default mode.
- **Web**: browser workspace backed by a same-origin API and server database.
- **Mobile**: native client connecting to a server address you choose.
- **CLI**: original-file tools for authorized directories, not a full note client.

This documentation site is static reading material: it does not connect to note databases, authenticate users or call models. See the [Chinese documentation](/guide/) for the complete handbook and technical design.

## Project resources

- [Quick start](quick-start.md)
- Repository root documents: `CONTRIBUTING.md`, `SECURITY.md`, `LICENSE`, `LICENSE-DOCS`, `THIRD_PARTY_NOTICES.md` and `ROADMAP.md`
- License: code under Apache-2.0, documentation under CC BY 4.0
