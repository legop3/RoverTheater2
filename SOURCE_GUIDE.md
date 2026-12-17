# RoverTheater2 source guide

Current source inventory for the pre-overhaul implementation. [LIBRARY_OVERHAUL.md](LIBRARY_OVERHAUL.md) specifies the target, and [AGENTS.md](AGENTS.md) requires a clean break without legacy data, migrations or compatibility adapters. Obsolete roles and compatibility paths described here are removal targets, not requirements.

This guide is a reading order for the **implemented application**, rather than a proposal for future features. File-level comments describe each module; comments inside the code explain the state transitions and invariants that are easy to miss.

## Start here

| File | Responsibility |
| --- | --- |
| `compose.yaml`, `Dockerfile` | Deployment, service isolation, pinned Kubo build, upstream UI and test gates. |
| `server/main.mjs` | Application entry point: constructs the subsystems, private HTTP API and periodic heartbeat. |
| `server/config.mjs` | Defaults and field validation; legacy configuration handling is a removal target. |
| `server/store.mjs` | SQLite settings, media index and persistent playback queues. |
| `web/main.jsx`, `web/upload.jsx` | Private operator UI and separate public contribution UI. |

All first-party runtime code is in `server/` and `web/`. The imported upstream MRR UI is intentionally not modified.

## A playback request, end to end

1. `theater-directory.mjs` receives ordinary MRR chat, resolves a theater address and checks the originating room's mode. Only the installation owning that theater executes the command.
2. `player.mjs` handles the command. Read-only commands are separate from playback mutations; a theater also checks its own room's mode.
3. `requests.mjs` searches the available media through `search.mjs` (Fuse.js), producing a source descriptor. `store.mjs` persists that descriptor in the theater's queue.
4. The player's tick loop picks the queue head or chooses an autoplay candidate. `prepareRequest` resolves it into a direct local path, a private native-source or managed-object URL, a loopback IPFS gateway URL or an approved external URL. A remote original is acquired as a verified managed CID before playback; that same copy can be distributed.
5. The player sends a JSON IPC `loadfile` command to its long-lived mpv process. Physical playback goes through the isolated `desktop-link.mjs`, `desktop-client.mjs`, and `desktop.mjs` proxy/worker.
6. mpv's events update player state; the queue row is removed once playback actually begins. `intermission.mjs` generates optional ASS title cards using the same player.

## Storage: originals, managed content and quarantine

- **Original files:** `library.mjs` scans mounted folders and supported native shares. `nas.mjs` resolves validated attached sources through the private range reader; it does not download a persistent cache. Originals remain read-only.
- **Managed content:** `ipfs.mjs` wraps Kubo repositories; `native-repository.mjs` implements verified CID-addressed objects on native stores that cannot safely host a Kubo block database. `network.mjs` acquires and distributes content through the same verified inventory. Playback uses this copy, not a second cache. `media-storage.mjs` owns leases, capacity, reservations and reclamation.
- **Contribution quarantine:** `contributions.mjs` retains protected originals and unpublished uploads, with managed storage admission. Temporary acquisition state is accounted for and cleaned up on failure. Recognized retired cache files/objects may be reclaimed, but no new cache writes or legacy lookup are supported.

## Storage network lifecycle

1. The host-network discovery helper `lan-discovery.py` also runs `router-mapping.py`, which requests short-lived peer-port mappings where possible. Its observations go to a shared discovery volume.
2. `shaper.sh` enforces aggregate egress in the theater's container network namespace and writes a fresh acknowledgement. Storage networking stops if the acknowledgement is absent or stale.
3. `discovery.mjs` uses the existing MRR directory and hidden bot messages to exchange peer presence. This is rendezvous, not media transport or authenticated membership.
4. `network.mjs` starts Kubo with public bootstrap/DHT routing disabled. It dials discovered peers, requests circuit relay reservations and performs independent inbound reachability probes.
5. `relay_plugin.go` runs inside Kubo's libp2p host. It exposes a **loopback-only** control API to the Node process, exchanges bounded catalogs and forwards leased original and replica reads. Protocol v4 uses the existing private libp2p whole-file transport for supported transfers between Kubo peers. The receiver verifies canonical UnixFS CID and SHA-256. Unleased Bitswap serving and remote gateway fetching are disabled; progressive partial-DAG access is deferred to its decision gate.
6. `shared-library.mjs` merges live originals, pinned copies and stream aliases. An original can appear before IPFS import and be acquired using an opaque source-version ID. Acquisition links that source version to its verified CID and the receiver can subsequently distribute it. Stream aliases are URLs, not replicated media.
7. The scheduler prioritizes under-replicated content, subject to capacity, then imports eligible originals. Placement counts distinct installations, not repositories. The original-source and replica catalogs are different; both are needed for the unified library.

## Other subsystems

| File | Responsibility |
| --- | --- |
| `server/contributions.mjs` | Public upload admission, quarantine and approval; never exposes the private operator API. |
| `server/display.mjs`, `server/setup.mjs` | Detect display/audio devices, enumerate mounted folders and suggest MRR rooms. |
| `web/bridge.jsx`, `web/style.css`, `vite.config.js`, `scripts/upstream.mjs` | Use the pinned upstream CardFrame/theme source without duplicating its UI or assuming a browser MRR session. |
| `server/default-streams.json` | Initial configured stream aliases; JSON intentionally has no comments. |
| `package.json`, `upstream-revision.txt` | Dependency pins and upstream commit. JSON and revision files intentionally retain their machine-readable syntax. |

## Tests and historical labs

- `test/*.test.mjs`: Node unit/regression tests.
- `test/runtime.mjs`: real mpv, ffmpeg, contribution HTTP service and MRR fixture in the built image.
- `test/nas-runtime.mjs`, `lab/nas/`: actual isolated Samba integration.
- `test/router-mapping-test.py`: fake UPnP/NAT-PMP exchanges, no real router changes.
- `lab/integrated/`: current production-image acceptance test across isolated networks.
- `lab/ipfs/`, `lab/nat/`, `lab/relay/`: earlier experiments. These are **not** the production implementation. Their reports explain why the production system uses its own catalog and replica scheduling rather than relying on IPFS Cluster.
- `.github/workflows/`: test gates, experiment reports and image publication.

## Formatting conventions

JavaScript/JSX/HTML/CSS/JSON/YAML use Prettier; Python uses Black; Go uses gofmt; shell uses shfmt (POSIX). Keep comments focused on contracts, units, lifecycle, error handling and security boundaries rather than restating individual syntax. Code comments and formatting must not change playback or storage behavior. See `README.md` for deployment and `PLAN.md` for historical design/planning context.

To run the core Node tests: `npm install && npm test`. A full production build additionally tests the isolated services and networking topology in the existing build workflow.

`server/external-requests.mjs` owns destination-room approval, using the existing session roster and ordinary visible chat votes. It never authorizes a playback request solely from a hidden message.

`server/room-groups.mjs` manages temporary MRR-room groups, matching media fingerprints, a paused-load readiness barrier, shared queue rounds and leader position correction. Hidden chat reports cannot create groups: each participant must first observe the ordinary viewer command. This is cooperative coordination on the existing MRR transport, not authenticated consensus or frame-locked playback.

Natural chat parsing and short topic-based help are implemented in `server/theater-directory.mjs`. Natural and @ syntax produce the same target/group routes, preserving approval and room restrictions.

`server/theater-search.mjs` resolves configured theater names, meaningful fragments and approximate spelling using Fuse.js. It preserves ambiguous matches for the command router rather than choosing the first result.

Prefix-free command recognition is a bounded front end to the existing theater router. Per-player `requirePrefix` is advertised alongside names and checked for the complete group; generic chat and ambiguous bare transport verbs are not commands.

Storage policy is centralized in `server/media-storage.mjs`; `server/storage-pressure.mjs` supplies physical reservation primitives, `server/remote-objects.mjs` handles verified object transfers, and `server/storage-status.mjs` aggregates measured capacity without counting shared volumes twice. Managed acquisitions and contribution transfers do not maintain separate budgets.

### Storage admission and retention

`MediaStorage` serializes reclaim/admission and holds reference-counted leases on prepared paths; the release callback is idempotent. Reclamation excludes new leases while removing a cache object. Player and group lifetimes, fingerprinting and original/replica serving use explicit leases. Ordinary verified library replicas may be evicted without a live original. Unknown provenance and contributions remain protected. Provider retention claims are stored separately from verified local retention; v4 peers declare provenance, and verified downloads classify it conservatively. Kubo automatic GC is disabled: the network coordinator runs GC only while transfers are idle. Local staging measurements credit only bytes observed on disk; native and Kubo writes still reserve a conservative upper bound. Transfer scheduling and remaining Phase 2 gates are tracked in STORAGE_OVERHAUL.md.

### Shared storage scheduler

`server/storage-scheduler.mjs` owns the per-installation acquisition queue. Remote originals and known CIDs use stable job keys; consumers may promote a shared job or cancel independently. Speculative work yields to higher priority demand, and the writer slot is released only after cleanup. Contributions retain protected admission. `MediaStorage` serializes reclamation and reservations, excludes active replica mutations from GC, and credits measured staging growth rather than counting the same bytes as both written and reserved. Unobservable physical allocation remains conservatively reserved. The scheduler drains on shutdown; original libraries remain read-only. See STORAGE_OVERHAUL.md for verified milestones and remaining acceptance checks.

### Unified acquisition and publication (Phase 3)

`media-catalog.mjs` owns the durable source-version and content identities. `network.mjs` streams remote originals into the verified store, deduplicates verified CIDs and journals pending publications before exposing them in inventory. `ipfs.mjs` derives canonical content identity while ingesting; `native-repository.mjs` derives the same CID from verified readback of the stored object without reading the original a second time. Restart recovery removes only journal-owned incomplete publications. No persistent playback cache is created. The complete verified object is prepared before playback; progressive IPFS playback remains a separate decision gate.

### Contribution publication (Phase 4)

`contributions.mjs` owns upload quarantine and operator decisions. `contribution-publications.mjs` journals approved destination identity, staging and verified commit, reconciles interrupted publication, and retains contribution provenance. `contribution-destination.mjs` adapts mounted filesystems, the private host worker and native NFS to the same no-replace transaction. `publication_fs.py` uses descriptor-scoped filesystem operations; `nfs-client.c` mounts the selected NFS directory and uses atomic server-side LINK. `MediaStorage.reservePublication` coordinates destination physical reservations without treating the permanent original as a managed copy. Published files enter the existing library scanner, not a second catalog. Only verified local permanent originals allow contribution replicas to become reclaimable. Other native protocols remain read-only as attached libraries; no generic original write/delete is exposed.

### Progressive playback decision gate (Phase 5)

`test/progressive-runtime.mjs` is an isolated feasibility experiment, not an application playback service. It compares the production no-fetch gateway with lab-only remote block fetching on the same Kubo binary, including measured ranges and mpv playback. Production request preparation still resolves complete verified objects or directly attached originals. Group fingerprints require the exact local verified repository or verified actual bytes; remote catalog advertisements alone do not establish readiness. The measured no-go decision is in [STORAGE_PHASE_FIVE.md](STORAGE_PHASE_FIVE.md). The stock gateway/Bitswap path does not implement source-scoped authorization/leases or receiver admission; it remains disabled. Native and provisional sources continue using the existing whole-file private transport when remote.

### Operator storage snapshot (Phase 6)

`MediaStorage.operatorStatus` combines measured location state and `StorageNetwork.storageEstimates` through `storage-status.mjs`, grouping physical volumes once and keeping estimated logical payload separate from admission headroom. The estimate uses the same retention and busy checks as reclamation; it never hashes contributions or promises reclaimed blocks. `StorageScheduler.status` reports active/queued/draining jobs and priority promotion. Home, Library and Storage reuse the same CardFrame presentation. Network displays connectivity rather than a separate usage calculation. `/api/library?filter=stored` replaces the redundant CID-only endpoint and distinguishes local originals from verified stored copies. Retired-cache cleanup remains one-way and narrowly scoped; no retired cache writer or legacy read path is introduced.

### Final acceptance (Phase 7)

The existing deterministic build gate remains authoritative. `test/compose-persistence.mjs` seeds only disposable CI volumes using the actual upload and operator APIs, checks the clean schema/read-only default mount, then verifies configuration, queue, shuffle history and contribution bytes after exact Compose recreation. The integrated lab adds a large logical-source catalog and real receiver mpv decoding before/after origin loss. The storage runtime checks explicit incompatible catalog payload versions over real libp2p RPC; invalid versions revoke stale claims without touching local verified pins. [Deployment/cutover](STORAGE_DEPLOYMENT.md) uses fresh namespaces rather than destructive reset. [Phase 7 report](STORAGE_PHASE_SEVEN.md) distinguishes isolated acceptance from real operator deployment.
