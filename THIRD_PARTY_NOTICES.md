# Third-party notices

Chengji source code is licensed under the Apache License, Version 2.0. Documentation prose is licensed under CC BY 4.0. The components, models, fonts and dependencies below remain under their own licenses.

This notice highlights models, fonts and runtime components that are distributed with or downloaded by the project. JavaScript dependencies retain their license files in their packages; desktop packaging also writes a combined dependency license file into the packaged application. Regenerate or review dependency license information with your package manager before redistributing a modified build.

## Bundled fonts and desktop resources

| Component | Version / source | License | Included license |
| --- | --- | --- | --- |
| Noto Sans CJK SC | Google / Adobe Noto CJK | SIL Open Font License 1.1 | `packages/core/resources/NotoSansCJK-LICENSE` (also bundled in desktop export resources) |
| PGlite | `@electric-sql/pglite` 0.6.3 | Apache-2.0 | `node_modules/@electric-sql/pglite/LICENSE` and packaged `resources/licenses/pglite/` |
| ONNX Runtime Node | `onnxruntime-node` / `onnxruntime-common` 1.22.0 | MIT | Packaged under `node_modules/onnxruntime-node` and `node_modules/onnxruntime-common` for the offline semantic and transcription workers |
| Offline transcription worker bundle | `@huggingface/transformers` 3.8.1, `opencc-js` 1.4.2 | Apache-2.0; MIT AND Apache-2.0 | Bundled into `transcription-worker.mjs`; dependency license texts are written to `resources/licenses/transcription-runtime.txt` during desktop packaging |
| Keyring native bindings | `@napi-rs/keyring` 2.1.2 | MIT | Package license and third-party notices bundled with the desktop package |
| QuickJS Emscripten runtime | `quickjs-emscripten` 0.32.0 and related QuickJS modules | MIT | Bundled license notices and supplemental notices in desktop packaging |

## Offline models

| Model | Source / revision | License | How it is used |
| --- | --- | --- | --- |
| Whisper small quantized (ONNX) | `Xenova/whisper-small`, revision `2d67713f236afa48a18992566e7647f6ca848e13`; based on OpenAI Whisper | MIT | Bundled with the desktop offline transcription runtime after checksum verification (`resources/whisper-model/`); model license text is included there. Web/API and other local modes can prepare the same pinned model with `scripts/prepare-transcription-model.ts`. |
| Paraphrase Multilingual MiniLM L12 v2 quantized (ONNX) | `Xenova/paraphrase-multilingual-MiniLM-L12-v2`, revision `2c4055b12046f11709e9df2c122e59ffbdc2f900`; based on `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` | Apache-2.0 | Bundled with the desktop offline semantic runtime after checksum verification. The model license file is included in `resources/semantic-model/LICENSE`. |

Model files are validated against pinned SHA-256 manifests before use. The models do not grant any rights to third-party data or to the upstream model providers' trademarks.

## Principal runtime and development dependencies

The following are representative direct dependencies; all transitive dependencies remain under their own licenses.

| Dependency | License |
| --- | --- |
| `@huggingface/transformers` | Apache-2.0 |
| `opencc-js` | MIT AND Apache-2.0 |
| Electron | MIT |
| Fastify | MIT |
| PostgreSQL (`pg`) and PostgreSQL server | PostgreSQL License |
| Better Auth | MIT |
| React / React DOM | MIT |
| TipTap extensions | MIT |
| LangChain, LangGraph and LangSmith SDKs | MIT |
| `deepagents` | MIT |
| `pdfjs-dist` | Apache-2.0 |
| `pdfkit`, `mammoth`, `exceljs`, `docx` | MIT, BSD-2-Clause, MIT, MIT respectively |
| `lucide-react` | ISC |
| VitePress / Mermaid | MIT |
| Playwright / Vitest / Vite / TypeScript | Apache-2.0 / MIT / MIT / Apache-2.0 respectively |

## Assets

Screenshots and diagrams in `doc/` were created for this project using synthetic content. The product logo is part of the Chengji project and is distributed under the same documentation license as the accompanying documentation unless otherwise noted in the file.
