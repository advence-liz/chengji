---
layout: home
hero:
  name: Chengji
  text: Turn personal records into useful material
  tagline: Notes, originals, search and controlled AI in one personal workspace.
  image:
    src: /logo.svg
    alt: Chengji documentation
  actions:
    - theme: brand
      text: Quick start
      link: /en/quick-start
    - theme: alt
      text: Chinese docs
      link: /
features:
  - title: Capture first, organize later
    details: Rich-text notes, images, audio, tables and templates with autosave, versions, folders, favorites and trash.
    link: /guide/library
  - title: Originals, versions and provenance
    details: Upload source files, extract text, search by keyword or offline semantics, restore versions and export results.
    link: /guide/library
  - title: Controlled AI that does real work
    details: Link notes or chat standalone, choose sources and Skills, inspect proposals, approvals, background tasks and actual receipts.
    link: /guide/assistant
  - title: Automatic long-term memory
    details: The assistant saves, corrects or forgets durable personal memories when a reply commits; you can view, edit or delete them at any time.
    link: /guide/assistant
  - title: Desktop works offline by default
    details: No server or login required in local mode, with bundled offline semantic search and Whisper transcription; AI keys stay in the system keychain.
    link: /guide/desktop
  - title: Four clients with explicit boundaries
    details: Desktop defaults to a local space; Web and Mobile connect to a server; CLI works on authorized directories. Spaces never merge silently.
    link: /technical/clients
---

## An open-source personal workspace

**Chengji (澄记) is an open-source personal notes, document-library and controlled AI workspace, currently in development preview.** It brings one workflow together: capture a thought, file an original, find it again, ask AI to help within an explicit scope, check the result and save it in the right place. It does not include team administration, paid plans or signed production installers. Notes remain usable without a model; remote AI requires network access, your own credentials and may incur provider fees.

![Desktop workspace: navigation and notes on the left, editor in the middle, assistant on the right](../images/desktop-workspace.png)

*Screenshots use synthetic content. The local workspace runtime and remote model inference are separate boundaries.*

**For the full Chinese product tour, capability map, scenarios and boundaries, read [产品全貌](/guide/product-overview).** The [Chinese handbook](/guide/) covers every screen and workflow; this English overview and the [quick start](quick-start.md) are the starting point for English readers.

## One workspace, one complete workflow

| Stage | What Chengji provides | Main boundary |
| --- | --- | --- |
| Capture | Rich-text notes, tables, images, audio, templates, voice input, autosave and note revisions | An unsaved draft is not persisted data |
| File originals | Upload documents, resumable chunks when large, extract text, keep versions and trash | A saved original does not mean text extraction or online editing succeeded |
| Find | Full-text keyword search, optional offline semantic search, filters and source revisions | A search hit does not prove every revision stays readable forever |
| Work with AI | Linked or standalone chat, source scope and Skills, append/withdraw/proposals, approvals, background tasks, Master/Worker | A reply, plan or streamed text is not a write receipt |
| Long-term preferences | Personal memory saved, updated or deleted automatically as a reply commits; manual management stays available | No passwords, tokens or keys; deleting a memory does not erase historical copies |
| Save and move | Original downloads, DOCX/PDF export, library snapshots, note JSON, full local-space backup and restore | Backups contain private data; local and server spaces do not sync automatically |

### What is included

- **Notes and media**: headings, lists, quotes, tables, links, images and audio attachments; web and desktop autosave with version history. Desktop bundles offline Whisper transcription and can re-transcribe recordings; mobile supports attachments and playback but not automatic transcription yet.
- **Library and search**: originals up to 128 MB (chunked above 20 MB), editable text sources with up to 100 versions per source, keyword search plus optional offline semantic search that reports index coverage, pending items and source revision. Originals without extracted text are not reported as indexed.
- **AI assistant**: up to 10 reference items per turn, text Skills or content packs, linked-note append and withdraw, full or partial rewrite proposals, approvals and clarifications, background tasks, event timelines and up to two read-only Workers. Application-side machine checks validate explicit time plans instead of trusting a model's claim of "no conflict".
- **Automatic long-term memory**: the assistant stages durable preferences, personal facts or explicit forget requests during a conversation; the server applies them inside the same transaction that commits the reply and checkpoint. Same-key corrections update the original row with version history; deletes require an exact key and value match; sensitive content and over-limit entries are skipped with an explanation. The Personal Memories panel always allows viewing, editing and deleting.
- **Desktop local mode**: a local PGlite database, local API and bundled interface with no registration, login, Docker or self-hosted service required by default. Model keys live in the system keychain. You may explicitly connect to a remote server, but the two spaces do not sync automatically.
- **Authorized disk-file workbench**: separate from the library, operating only on supported files inside directories you select. Reads, diff previews, explicit confirmation, pre-write conflict checks, backups and restore are layered; the CLI exposes similar tools.
- **Open and verifiable**: REST API and extension interfaces, capability management, source documentation and repeatable local/CI verification. Model keys are used only through process environment variables or system credential storage.

## Long-term personal memory is now automatic

Long-term memory carries stable preferences and facts across conversations, such as "Weekend activity preference: outdoor walk first." You no longer confirm each suggestion card:

1. You state a durable preference, correction or explicit "forget this memory" request in chat.
2. The assistant records one memory update; when the reply commits, the server saves, updates or deletes it in the same transaction as the reply and checkpoint.
3. The chat card shows the automatic outcome. Open **Personal Memories** anytime to inspect all entries and add, edit or delete them manually.

Safeguards remain: password-, token- and key-like content is rejected without being retained in the message; same-key updates increment the revision and keep the previous value; deletes require an exact current value match or are skipped; each user is limited to 100 entries. Working state, business history and long-term memory are separate layers; summaries and memories never replace original records. See the [Chinese technical design](/technical/memory-and-recovery) for exact rules.

## Four clients, explicit data and capability boundaries

| Client | Data location and model | Best for |
| --- | --- | --- |
| **Desktop** | Local space by default; AI calls a remote model configured on this machine | Full local workbench: notes, library, offline search/transcription, disk-file tools and space migration |
| **Web** | Browser connects to a same-origin API and server database; model configured by the server | Self-hosted or authorized browser workspace; static frontend files alone are not enough |
| **Mobile** | Connects to a chosen server address; model configured by the server | Native capture, library search, chat and background tasks; less rich-text editing and management than Web |
| **CLI** | Disk files in authorized directories and proposal state | Original-file inspection, proposals, confirmation and restore in a configured dev setup, not a notes client |

Web and Mobile never directly open another Mac's local space, and Desktop remote mode is an explicit configuration rather than a "sync" switch. This documentation site is static reading material hosted on GitHub Pages: it does not connect to note databases, authenticate users, call models or expose business APIs.

## Data boundaries at a glance

| Object | How it is stored and changed | Main boundary |
| --- | --- | --- |
| Notes | Structured document, attachments and revisions saved by the editor | Unsaved drafts are not persisted; conflicts are not silently overwritten |
| Library originals | Uploaded files, versions, extracted text and indexes | Saved original does not guarantee successful extraction |
| Personal memories | Updated automatically by the assistant, manageable by the user, isolated per user | Not shared team memory; deletion does not erase historical copies |
| Authorized disk files | Explicitly selected directory; read, diff, reconfirm and replace | No automatic whole-disk import or silent model overwrite |

- **Desktop** needs no server in local mode, but remote AI still needs network access, a model service and valid credentials; keys are never written into notes, sources or exports.
- **Backups contain private content**: full-space migrations, library snapshots and database backups belong in private storage, not Git or public services.
- **Development preview**: development builds are unsigned and not notarized; each platform and real-model journey requires separate acceptance. Passing UI or synthetic tests does not mean every device is verified.

## Project resources

- [Quick start](quick-start.md)
- [Chinese product overview](/guide/product-overview) · [Chinese handbook](/guide/) · [Technical design](/technical/)
- Repository root documents: `CONTRIBUTING.md`, `SECURITY.md`, `LICENSE`, `LICENSE-DOCS`, `THIRD_PARTY_NOTICES.md` and `ROADMAP.md`
- License: code under Apache-2.0, documentation under CC BY 4.0
