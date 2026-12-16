# Roadmap

Chengji is an open-source development preview. Priorities are shaped by real personal note-taking workflows and responsible handling of private data; dates are not promised.

## Current focus (0.1 preview)

- Stabilize the notes workbench, library/version/search flows and controlled Agent interactions across Web, Desktop and Mobile.
- Keep local workspaces reliable: autosave/conflict handling, background task recovery, closed-workspace backup/restore and explicit original-file preview/confirm/restore.
- Make documentation, packaging and contribution workflows reproducible for people outside the original development environment.

## Next

- Bundle optional offline transcription support (model preparation and runtime lifecycle) in the desktop package, with clear size/privacy trade-offs.
- Expand accessibility, keyboard navigation and mobile parity for core editing, media and assistant flows.
- Improve formal installers, signing/notarization guidance and release automation while keeping development packages clearly labeled.
- Add more device acceptance coverage for macOS architectures, Windows and mobile clients.

## Explicit non-goals for the preview

- Team administration, billing plans or a hosted multi-tenant service.
- Silent cross-device sync or automatic overwriting of original files.
- Guaranteeing offline inference for remote model providers, or bypassing user confirmation and capability boundaries.

See [CHANGELOG.md](CHANGELOG.md) for released changes and [CONTRIBUTING.md](CONTRIBUTING.md) for how to participate.
