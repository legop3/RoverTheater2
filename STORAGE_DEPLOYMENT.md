# Storage deployment and pre-release clean cutover

[AGENTS.md](AGENTS.md) and [LIBRARY_OVERHAUL.md](LIBRARY_OVERHAUL.md) control the next implementation. RoverTheater2 has no deployed users or old application data requiring preservation. No migration, upgrade adapter, mixed-version support, or conversion of previous application data is provided or required.

## Clean installation

Use the single [Compose file](compose.yaml), with no setup script or environment file. For a new deployment, use a fresh Compose project and fresh application-owned volumes and managed/cache directories. Stop an old development project first so its ports are not in use. For example:

```sh
docker compose -p rt2-dev-new pull
docker compose -p rt2-dev-new up -d
```

Use a genuinely unused project name and confirm any explicit named volumes or bind mounts point to fresh application-owned locations. Do not import old SQLite files, cache directories, peer state, configurations, pending uploads, approved contributions, queues or histories. No backup/restore or migration of obsolete application state is a release requirement. Old development state may be discarded deliberately, but do not run an unscoped deletion command or remove volumes containing attached media files. Do not use existing attached libraries as disposable cache directories.

Reattach the original media libraries normally through the web UI. Their files and layout do not need conversion. Configure theaters, display/audio, MRR, library sharing and cache allocations in the UI. All participants must use the same supported protocol generation; incompatible peers are rejected. Current-version persistence and safe crash recovery must work normally, including Compose recreation using that version's state.

## Current build vs target

The current pre-overhaul build uses storage protocol v4 and still offers protected managed contribution storage. That is historical behavior, not a feature to preserve. The new contract is exactly two media storage categories: attached libraries (one optional writable contribution destination containing pending and approved files) and automatic disposable distributed IPFS cache. Follow the phased acceptance gates before publishing it. Do not claim these changes are already released.

Use the existing private operator API on 8080 and expose only the separate contribution endpoint through an explicitly configured HTTPS upload proxy where needed. Automatic or manual peer reachability is separate from operator/upload port exposure.

## Verification

Use the existing storage and full-stack operational lab, plus the expanded library/cache acceptance suite described in LIBRARY_OVERHAUL.md. These run on disposable fixtures, not real libraries. Actual public WAN and physical display/audio acceptance remain separate; isolated simulated networks do not prove all ISP or router behavior. Do not deliberately fill production disks or disrupt other users. Publish only after relevant acceptance gates pass.
