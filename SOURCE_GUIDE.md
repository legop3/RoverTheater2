# Source guide

Use this map to trace the current implementation. The [system outline](NEW_WAVE_OUTLINE.md) describes the intended ownership after the redesign.

| Start with | Follow the workflow |
|---|---|
| [Application entry point](server/main.mjs) | Process options, desktop and operator API. [Installation](server/installation.mjs) owns startup, service connections, periodic work and shutdown. [Configuration](server/config.mjs) validates saved settings and [Store](server/store.mjs) owns SQLite persistence. |
| [Player](server/player.mjs) | Chat, per-theater playback and mpv. [Requests](server/requests.mjs) resolves and prepares media. [Theater directory](server/theater-directory.mjs) routes requests across rooms and [room groups](server/room-groups.mjs) coordinates synchronized playback. |
| [Library](server/library.mjs) | Attached roots and indexing. [Library filesystem](server/library-filesystem.mjs) handles scoped operations. [Original reader](server/library-reader.mjs) streams indexed files for previews, transfers and [duplicate scans](server/duplicate-scan.mjs). [Media catalog](server/media-catalog.mjs) tracks source and content identity. [Shared library](server/shared-library.mjs) handles catalog exchange and serving. |
| [Library operations](server/library-operations.mjs) | Journals moves, trash and restore. [File transfer](server/library-transfer.mjs) verifies the destination before releasing the source. [Duplicate scan](server/duplicate-scan.mjs) compares originals by content. |
| [Contributions](server/contributions.mjs) | Public listener and operator review. [Public catalog](server/public-catalog.mjs) controls listing and downloads. [Submissions](server/submissions.mjs) owns resumable upload state. [Filesystem operations](server/publication_fs.py) implement mounted and host staging and publication. |
| [Replay capture](server/replay-capture.mjs) | The directory spectator forwards MRR completion events. SQLite tracks capture through staging, publication and cleanup. |
| [Storage network](server/network.mjs) | Discovery, replication, acquisition and eviction. [IPFS repository](server/ipfs.mjs) controls Kubo. [Media storage](server/media-storage.mjs) coordinates reservations and capacity. |
| [Operator UI](web/main.jsx) and [contributor UI](web/upload.jsx) | Separate frontend bundles for private administration and public submissions. |
| [Compose stack](compose.yaml) and [acceptance runner](lab/acceptance.py) | Deployment boundaries, disposable test labs and report generation. |
