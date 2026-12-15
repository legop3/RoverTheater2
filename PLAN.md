# RoverTheater2 — living product and implementation plan

Status: design, not implemented. This replaces the piecemeal planning notes with a coherent proposed architecture. The requirements in section 1 reflect the discussion; implementation choices in the remaining sections are proposals until accepted. Update this document as decisions change and mark milestones complete only after verification.

## 1. Product and requirements

Rebuild [TheaterPlayer](https://github.com/legop3/TheaterPlayer) into a standalone automatic media player and decentralized community media network for MultiRoombaRover (MRR). The normal deployment should be a single installation on a theater computer, with the option to operate multiple local screens or contribute storage without a screen. A theater is a playback endpoint, not an entire storage network or MRR server.

Requirements:
- Discover MRR instances through the existing inter-instance directory; discover theaters and communicate over existing MRR spectator chat. Use hidden messages for machine traffic; no changes to MRR.
- First-class multiple theaters per MRR instance, including independently hosted installations, and communication between geographically separate instances.
- No additional centralized services, external media hosting, mandatory paid service, manual peer addresses, pairing, accounts or separate peer authentication system.
- One shared library of our own media; everyone can contribute, including people who do not operate a theater.
- Accept existing directories of randomly named files and optional subfolders without requiring manual reorganization, renaming or tagging. A one-time local conversion/import into a managed storage format is explicitly acceptable if it enables a better storage architecture; preserve the logical filenames, relative paths and original media bytes.
- Pool multiple local, removable and network storage locations concurrently. Storage and bandwidth contributions are independently configurable; support a large library behind a very slow uplink.
- Gradually replicate the existing collection automatically. No mandatory all-at-once upload or complete mirror at every theater.
- Keep playback independent between theaters. Synchronized playback is not required. Preserve local operation during remote outages and respect local MRR restrictions.
- Provide an operator web UI for configuration, monitoring and diagnostics, plus a comprehensive read-only status page. MRR chat is the user-facing theater interaction and playback-control interface; do not build a separate web media browser, request queue editor or playback remote control for viewers. A minimal browser upload page remains a candidate contribution mechanism.
- No bulk media through MRR chat. No external metadata services required.

## 2. Runtime architecture

Proposed single application, not a stack of services operators must assemble. Internally separate:
- Node identity and configuration: persistent random installation ID, human-readable theater names, independent stable theater IDs. An ID is for routing/deduplication, not proof of identity.
- MRR adapter: directory, spectator connections, session snapshots/patches, user chat and hidden protocol.
- Catalog: durable shared file index, local private index, changes and search.
- Storage manager: roots, health, capacities, local file discovery, managed replicas, cache, staging and reservations.
- Transfer engine: direct file transfers, resume, verification, shared rate limits.
- Replication planner: chooses useful transfers based on availability, capacity and bandwidth.
- Contribution intake: receive public submissions, validate, stage and publish accepted files.
- Theater engine: playback, queue, random scheduling, requests, local state and recovery per screen.
- Operator web interface: local configuration, live monitoring, diagnostics and maintenance; read-only status view. Terminal/CLI may supplement it. Keep public contribution and status surfaces separate from operator configuration and from MRR chat playback control.

All components use one local persistent state database (SQLite proposed) with distinct records for nodes, theaters, connections, logical file references, blobs, local copies, remote availability, transfers, storage reservations, catalog changes and queues. Never require a global database, consensus leader or a shared database file on a NAS. Keep credentials/config and database on reliable local storage; back up state separately from media. Single executable/service distribution preferred; language/runtime decision open (existing Node.js/mpv code is a useful starting point).

## 3. Installation and configuration

- Install on a typical Linux desktop/theater host and run under the logged-in graphical session when physical playback is needed; support a headless storage-only role where practical. Design portability without assuming all platforms share display or mount APIs.
- Set the local MRR URL, theater name, display/audio device and media sources. Automatically discover all other peers from there via the existing directory. Default to one theater; additional screens are configured locally, not by duplicating the entire application.
- Specify storage roots and how each may be used; set storage, upload and download budgets, cache behavior and contribution acceptance. No peer networking setup in the normal case; report reachability limitations rather than pretend every network supports direct transfers.
- Provide a first-run web configuration workflow and editable settings through the operator UI; retain a minimal bootstrap configuration/CLI for headless recovery and deployment. Settings and runtime state are distinct. Validate configuration, test storage connections and mpv, show clear errors, and apply changes without restarting unrelated components where practical. Keep credentials out of logs, chat and public status.
- Support importing original TheaterPlayer config.yml and streams.yml (SMB, display, nickname, command prefix, server URL, cache limits, stream aliases); leave originals untouched and reuse compatible cached files. Start with existing local playback working before enabling sharing. Require explicit local selection of what is shared and how much capacity/bandwidth is contributed.
- Autostart, graceful shutdown, restart supervision, predictable state paths, versioned config/schema migration, rollback and upgrade notes.

## 4. MRR discovery and chat transport

- Read existing MRR directory entries (default published directory; no new infrastructure), include local MRR, normalize/deduplicate URLs, refresh periodically, persist last-known endpoints, retry with backoff. Directory outage must not erase known peers.
- Connect to accessible servers using the documented spectator handshake, with bounded reconnects. Maintain one machine-protocol connection per node per MRR server; local theater-visible bot identities may be multiplexed or additional connections if needed. Never require rover assignment.
- Handle session:sync, session:patch, revisions and session:resync correctly according to current MRR spectator documentation. Track local server mode per theater; remote server restrictions do not stop unrelated playback. Preserve existing open/turns versus admin/lockdown/unknown behavior, including waiting for fresh state after disconnect (exact pause/resume behavior to verify against original).
- Send machine messages using chat:send with bot:true and hidden:true. Listen to chat:message; chat:init is recent history only, not a durable message log. Do not execute old commands from history. Check acknowledgements and respect MRR chat moderation and rate limits. Avoid generating TTS or other unnecessary effects.
- Proposed protocol envelope: namespace, version, message type, unique message ID, sender node ID, optional recipient/theater ID, request correlation ID, sequence/revision and payload. Reject malformed or oversized inputs and unsupported versions. Hidden is not private; no credentials, secrets or local paths.
- Hello, bounded periodic presence/status and discovery responses; leases expire stale availability. Stable IDs persist across reconnects; transient MRR socket IDs do not identify a node.
- Announce messages on a suitable common MRR server; use other reachable servers as fallback, deduplicate by message ID, never blindly relay ordinary chat or repeatedly rebroadcast messages. Batch, coalesce, jitter and rate-limit protocol traffic. Backpressure and prioritize user chat above bulk catalog traffic.
- Catalog summaries, deltas, paged snapshot requests/responses; availability summaries and on-demand lookup; transfer offers/reservations/results; theater state/targeted commands as needed. Receivers recover missing messages rather than relying on history. Use chat for coordination/metadata only.
- Maintain a current theater directory and status. Discover independently installed players on the same MRR server as well as remote ones. Remote theater discovery does not imply a permission to override local policy.

## 5. Shared media library and organization

- Existing source directory is the import/library entry point: scan ordinary media files directly in root and recursively in optional subfolders. Preserve relative filenames and paths exactly for display/search, handle Unicode, nested directories and same basenames. No mandatory metadata, categories, tagging or virtual folder editor.
- Catalog is logical, not a distributed mounted filesystem. Physical replica placement can differ between nodes. Every converged node can search all published media even if only some items are available locally. Search by original name/relative path; exact matches before fuzzy matching.
- Separate a blob (immutable bytes, SHA-256, size) from path references and copy records. A single blob may appear at several paths. Identical bytes deduplicate; conflicting files at the same path retain separate references and disambiguated display names, not silent overwrite. A rename changes a reference, not file bytes.
- Use local file stat and periodic reconciliation to avoid repeatedly hashing unchanged files; defer files still being written; hash and probe with bounded IO/CPU. Optional filesystem watches supplement polling; network shares may not support reliable watches. Skip unsupported files, temporary parts and unsafe paths/symlinks escaping the configured root. Do not alter original files.
- Extract duration and technical info locally when useful (ffprobe/mpv); no metadata lookup service.
- Local catalog operations are durable and idempotent. Proposed per-origin event sequence plus unique operation IDs, incremental exchange, gap repair and paged snapshots; reconcile offline concurrent additions without a central owner or global lock. Use versioned records and deterministic conflict handling, not wall-clock-only last-write-wins. Treat claimed origins as unverified, not authorization.
- Removing a source file removes its local availability after a successful complete scan, not other copies. Distinguish source absence, catalog withdrawal, local hide and physical deletion. Shared removal/abuse moderation rules are still an explicit design decision; remote messages never cause destructive deletion of originals or permanent replicas. Do not propagate removals from an offline mount. Keep tombstones or equivalent versioned records where needed to prevent resurrecting stale entries.
- Private roots and private requests stay local and are never advertised or served by default. Shared publication is explicit. Actual availability (local, remotely reachable, pending, offline, unknown) is separate from catalog membership.

## 6. Mixed storage pool

- A node can simultaneously use local HDD/SSD, USB, SMB/CIFS, NFS and other network file systems. Universal initial interface: ordinary filesystem paths including OS-mounted shares; direct share/mount adapters where useful (exact protocol support and setup open). Never expose NAS addresses or credentials to remote nodes.
- Each root has roles: existing source (read-only or read/write), managed durable replicas, incoming staging/publication, temporary playback cache, or combinations. Allow zero contribution, storage-only, playback-only and mixed nodes. Configure a per-root cap and minimum free space, optional preference and read/write policy. Roots can be added/removed independently.
- Distinguish source originals (never automatically evict), durable managed replicas (retention rules), and disposable cache (LRU or similar, pinned during playback/transfer). A root can host multiple roles but account for actual bytes once; detect overlapping roots and shared physical filesystem budgets where possible.
- Choose eligible destinations using actual free space minus reservations, role, health and IO cost. Do not aggregate read-only free space as writable capacity. Reserve bytes before accepting a job; handle quota/full-disk races, failed mounts, IO errors and interrupted writes.
- Store managed files in an app-controlled directory, with verified blob mapping and original names preserved in the catalog. Stage partial transfers on the destination volume, verify hash and size, then atomically publish where supported. Crash recovery reconciles staged files, DB and completed blobs. No partial file is announced as a complete copy.
- Mount health checks distinguish unmounted directories from empty shares; avoid writing into accidental local mountpoint fallback. Revalidate on recovery. Stop affected jobs, keep healthy roots online and resume when possible. Reconcile lost/corrupt copies without deleting originals.
- Local playback may read source directly or prefetch from slow NAS to cache. Pin active files; no eviction of currently playing, verifying or transferring bytes. Limit parallel scans/transfers to avoid overwhelming disks or network shares.

## 7. Direct media transport and connectivity

Recommended starting design, not finalized: resumable HTTP(S) transfers between nodes. Existing MRR chat carries endpoint advertisements, offers and control, not file bytes. Use opaque blob IDs rather than arbitrary requested filesystem paths. No dedicated cloud server, tracker, TURN relay or MRR proxy.

- A node may advertise a reachable listener when supported by its network. Other nodes test reachability and measured throughput, not assume a public endpoint from the MRR hostname. Either peer may initiate an outbound connection to a reachable peer: support pull (receiver fetches) and push (sender uploads to reserved receiver), so an origin behind NAT can seed a reachable destination.
- Two inaccessible nodes may not connect directly. Explore direct NAT traversal/optional router mapping only if useful, without promising universal zero-configuration reachability or relying on external STUN/TURN services. Existing reachable contributing peers can store-and-forward complete replicas; if no usable path exists, report blocked, retry later. A browser upload needs a reachable HTTP(S) endpoint; automatic discovery alone cannot make one reachable.
- Transfer manifest with blob hash/size and bounded chunk/range support, persistent progress, retry/backoff, resume after restart, timeouts, cancellation and reservations. Begin with single-source resumable file transfer; parallel/multi-source chunking optional after measured need. Verify final content before publishing; reject corrupt bytes, release reservations and try another source.
- No arbitrary remote URL fetch or filesystem path based on untrusted chat. Validate advertised endpoints against local network policy, restrict requests to the media protocol, protect local/internal services, limit request/response sizes. No peer authentication layer; standard transport protection where available is distinct from peer identity. Public visibility and unverified peers are accepted constraints, not proof of trust.
- Enforce one node-wide outgoing media token bucket across upload, replication and playback serving; likewise optional incoming cap. Per-transfer limits/concurrency and weighted priorities underneath. Zero means disabled when explicitly configured; unlimited must be explicit. No unbounded burst. Separate tiny control traffic from bulk media. Optional schedules/pause; no automatic saturation of home uplink.

## 8. Automatic distribution and initial library bootstrap

- Index existing selected source roots immediately/asynchronously; announce catalog in manageable batches. Depending on the storage engine, file bytes may stay in place or be imported once locally into its managed store. A local import does not require uploading files; budget temporary/duplicate disk usage, verify content and retain originals unless the operator explicitly removes them. Estimate remaining unique bytes without a confirmed remote durable copy, not total disk size including duplicates.
- Advertise willing writable capacity, reachability, contribution limits and verified durable/cache availability using compact summaries plus exact on-demand queries. Expiring leases are hints; confirm availability/reservation at transfer start.
- Each node runs a planner, no global coordinator. Select under-replicated files and eligible destinations; receiver enforces capacity reservations, source coalesces duplicate requests and avoids competing transfers of the same scarce blob where practical. Use short-lived job leases, backoff and deterministic preferences; duplicate transfers are possible during partitions and recover safely.
- First priority for background replication is spreading unique files that have no remote durable copy. Favor useful/requested files and smaller files where it improves playable coverage, with fairness so large files eventually progress. Default durability target proposed: two independent durable copies if capacity permits, configurable and not a guarantee; origin counts as one when healthy. Then repair lost replicas and balance placement across nodes, preferably distinct sites.
- A low-bandwidth, high-capacity origin can run continuously at a tiny configured cap. Once a verified remote durable copy exists, other peers prefer faster remote sources and use the origin only if needed/allowed. Zero upload is supported but prevents unique local bytes from becoming remote without another import path.
- Allow operators to bring existing files on another disk/site and hash-match them to avoid transfer; optional import from existing backups remains a separate possibility, not a dependency. No automatic re-encoding required.
- Track local-only, remotely copied, under-replicated, fully replicated relative to target, unavailable and paused/blocked. Show transfer rate, queue, useful bytes remaining and estimated time only when measured throughput permits.
- Never promise permanent availability. If remote space is smaller than the catalog, distribute what fits, report shortfall, continue local playback. Don't cycle copies endlessly or delete originals to meet placement targets. Replacement of durable replicas requires a conservative local retention policy and verified alternate durable copies; cache copies do not satisfy durable targets unless promoted. A single original must not be destroyed by automatic eviction.
- At 2 Mbps, the theoretical rate is 21.6 GB/day or about 46.3 days per decimal TB; overhead and downtime increase this. Every unique byte must cross the origin network at least once unless obtained elsewhere. No feature can remove that constraint.

## 9. Contributions from everyone

Proposed user workflow: a visible MRR chat upload command discovers an accepting reachable node and returns a browser upload link. The user selects files and optionally a relative subfolder; filename alone is sufficient. No separate software, account, metadata form or theater ownership required. The contribution page is a separate, narrowly scoped public upload surface; it does not expose operator configuration or playback controls.

- Nodes opt into accepting public uploads and advertise remaining intake capacity and reachable endpoint. Route submissions to a suitable node automatically, not necessarily the theater or original library owner. Multiple nodes can accept concurrently; no central intake server.
- Reserve capacity, validate filename/path, maximum size, supported media and quotas. Stream into a bounded staging area, support progress/resume where feasible; verify/probe before making catalog entry playable. Deduplicate exact bytes. Publish accepted file and trigger replication; provide clear success/failure status.
- Unauthenticated public uploads inherently permit abuse. Offer per-node limits, rate limits, disk reservations, intake pause and local accept/reject/quarantine controls. No executable uploads, arbitrary filesystem access or remote execution; sandbox/media parser resource limits and safe file handling. No automatic overwrite or destructive remote actions. Accept only content contributors are allowed to distribute. Specific moderation/approval policy and upload URL semantics remain open; don't assume all public submissions should autoplay.
- If no accepting reachable destination/capacity exists, explain that immediately rather than silently fail or route through MRR. Existing operators can also drop files into their ordinary shared folders.

## 10. Theater playback and user interaction

- Preserve original working features: random continuous local/library playback, direct URLs, configured livestream aliases, YouTube search/fallback where available, fuzzy search, play-now, queued requests, skip, now/info/help, local audio visualization, audio normalization and prefetch. Online sources remain optional playback features, not the shared media storage solution.
- Independent theater configuration: MRR association, display, fullscreen, audio output, volume/normalization, enabled media roots/library scope, bot name/prefix and autoplay settings. Multiple screens on one host share catalog/cache/transfer limits but independent state and queues. Separately hosted screens on same MRR work the same way.
- Proposed persistent supervised mpv process per screen with JSON IPC; handle media load/end, seeking/pause if offered, buffering, duration, live streams, visualizer, errors, display reconnect and restart. Avoid desktop flashes where platform supports it; never let a failing screen stop others. Use safe argument passing, no shell interpretation.
- Playback scheduler: user play-now interrupts appropriately, explicit queue stays ordered, prefetch next item, shuffle avoids recent repeats, prefer ready media for autoplay, fall back to local available content if a requested remote file is preparing/unavailable. Show preparing, download progress, playing/buffering/paused, live, restriction and errors accurately. Avoid waiting forever on an unavailable file; bounded retries and meaningful user feedback.
- Persist queue and recent history with restart reconciliation, discard stale active tasks safely, optionally resume interrupted media where meaningful. No replay of old chat requests. Ensure no duplicate play/skip commands or announcements when a node sees multiple instances.
- Single-theater short commands remain simple; multiple theaters require a target or a clear local default. Discovery/listing and remote theater addressing are supported; exact syntax and cross-instance control policy to decide. Default visible replies go to the originating MRR server; no blanket chat bridge.
- Local MRR restrictions: on admin/lockdown/disconnect unknown state apply original theater stop/wait policy, resume when permitted; do not confuse another server's mode with local mode. Keep storage replication independent from screen playback unless operator policy pauses it. A standalone theater without MRR configured may play locally.
- Show per-screen now/next, queue and progress in the operator web UI and read-only status view. All ordinary playback interaction (requests, queues, play, skip and other user controls) remains in MRR chat. Operator maintenance such as rescanning, pausing transfers, retrying jobs and safe cleanup is separate from playback control. Optional CLI for recovery; no routine need to edit the database.

## 10a. Operator web UI and status page

Agreed product boundary: users interact with theaters through MRR chat. The web UI is for the operator to configure and observe the installation, and a status page can show the health and activity of the theater network. It is not another way for viewers to request, queue, skip or control playback.

Proposed sections:
- Overview: local node and theater health, current/next media and queue (read-only), MRR connectivity, warnings, and live transfer/replication summary.
- Theaters: add/edit/remove local theater definitions, select display/audio output, configure MRR association, bot name/command routing, autoplay and media source settings. Display detection and output diagnostics are operator setup, not viewer playback controls.
- MRR and peers: local and discovered MRR instances, connected/disconnected state, discovered theaters/storage nodes, last seen, protocol versions, reachability, reported capacity and measured rates; clearly distinguish local facts from remote reports and stale data.
- Storage: add/edit/test local paths and network shares, configure roles, read/write policy, quota and free-space reserves, scan health and capacity, cache usage and errors. Mask credentials and never include them in public responses.
- Library and replication monitoring: catalog totals, unique bytes, local/remote availability, under-replicated files, initial distribution progress, estimated time based on measured rates, per-root/per-peer storage, queued/active/failed transfer jobs and aggregate upload/download rate. Read-only inventory and diagnostics, not a viewer-facing media browser.
- Contributions: configure intake, limits, moderation/quarantine and review of submissions; show capacity and health of the separate upload endpoint. The public upload workflow remains independent.
- Settings and diagnostics: global bandwidth budgets, schedules, storage policy, configuration validation, log inspection, troubleshooting, version/migration info, and safe operational actions (rescan, pause/resume transfers, retry failed jobs, cleanup with safeguards).
- Status page: compact, readable, automatically updating summary of known theaters and their current playback, online/offline state, storage pool capacity, catalog/replication coverage, current transfers and service health. Support an operator-local read-only view; optional public exposure is a separate choice. If exposed, omit credentials, private paths, private library details, local network addresses and other sensitive configuration; show timestamps for stale remote data. Never provide playback or configuration write actions on the status page.

Use the same underlying services/state as chat and playback, not duplicated state in the UI. Live updates should be bounded/coalesced; paginate large catalogs, jobs and logs. Provide responsive layouts, useful empty/error states and explicit unsaved/invalid settings feedback. Configuration changes should be validated and persisted atomically; apply only to affected components where possible.

Keep the configuration surface local or separately access-controlled if exposed. The lack of a peer authentication system is not permission for public upload clients or other peers to change local settings. No new centralized service is needed; each installation serves its own UI and derives network status from the existing protocol.

Acceptance: configure a fresh node and its storage/screens without routine YAML editing, observe multi-instance state and slow replication live, diagnose an offline share and failed transfer, change bandwidth caps without interrupting unrelated playback, and verify that no public status/upload surface exposes configuration writes or viewer playback controls. MRR chat remains the sole ordinary viewer playback interaction.

### Upstream MRR UI reuse

Requirement: RoverTheater2's web interface should reuse actual MRR frontend components and styling as an upstream build dependency, rather than copying their current implementations or approximating the visual design. Keep RoverTheater2's own application, routes, configuration, data providers and behavior independent.

Current upstream inspection: MRR's webui is a private React 19/Vite/Tailwind CSS 4 application, not an installable component library. CardFrame (webui/src/components/CardFrame/index.jsx) imports re-resizable, useSessionSelector and useSettingsNamespace; it uses shared panel-section classes and resize-grip CSS from webui/src/index.css. The pure theme catalog/layout helpers and theme styles can be reused separately; usePageThemeClass also depends on the session context. The full MRR application bootstrap loads many rover-specific providers and must not be imported.

Proposed integration without requiring modifications to MRR:
- Fetch the actual upstream repository at build/development time (a pinned Git submodule or equivalent reproducible checkout). Import selected upstream source files from that checkout; no hand-copied implementations in RoverTheater2.
- Match the relevant frontend stack and dependencies. Ensure a single React instance, and configure Vite module resolution and Tailwind source scanning for upstream components and local pages. Reuse the actual global component styles, theme CSS, pure theme/layout helpers and CardFrame. Assess other generic controls/layout components individually; do not pull in the entire MRR frontend.
- For upstream components with MRR-specific imports, provide narrowly scoped build-time resolver adapters or a compatibility bridge for required session/theme/settings hooks, with RoverTheater2-owned local settings and neutral defaults for rover-only state. Do not impersonate the full MRR backend, connect the browser to MRR merely to render cards, or alter upstream source files. Validate this approach with a build spike before relying on it.
- Use actual upstream CardFrame throughout the operator UI and status page, with MRR's compact spacing, panel/header treatment, form styles, responsive card layout and shared design conventions. RoverTheater2 owns its page composition, navigation and domain-specific UI. No viewer playback controls in the web UI.
- Pin an upstream commit and lock dependency versions for reproducible builds. Provide a deliberate update workflow (optionally automated update PRs) to advance the pin and run component/build/visual regression tests; no silent untested tracking of main in production. Bundled UI assets are served locally with RoverTheater2, so deployed installations do not need GitHub or MRR frontend asset access at runtime.
- If upstream coupling grows, a proper reusable UI package maintained inside MRR and consumed as a versioned dependency would be cleaner than expanding compatibility shims. That requires an upstream repository change and is a future option only if explicitly approved; current plan preserves the no-MRR-modification constraint.
- Acceptance: compile and render the actual upstream CardFrame, styles and theme helpers in a standalone RoverTheater2 page with no MRR web app/backend dependency; confirm cards resize and persist sizing through local settings, responsive styles compile, and an upstream revision update can be tested without rewriting the components. Record the source revision and attribution/license requirements. Verify a production build renders offline.

## 11. Reliability, resource use and operation

- Treat every external message/file as untrusted even without peer authentication. Validate schemas, counts, sizes, IDs, path containment, request rates and protocol versions. Isolate media parsers and file handling; never execute incoming content or expose arbitrary files. Protect local settings and credentials. No claim that hashes authenticate senders.
- Bound memory, file descriptors, jobs, chat queue, transfer concurrency, retries and catalog response size. Avoid full library rescans on every playback/request; incremental local index and separate worker queues.
- Network partitions, directory offline, MRR restart, node restart, disk removal, partial download, corrupt data, multiple screen failure, version mismatch and quota exhaustion are ordinary recoverable states. Use local persisted catalog and media, explicit stale/unknown status and reconciliation on return.
- Independent local services shut down cleanly, retain partial transfers and durable state, release stale reservations after restart. Log important errors with context and bounded rotation; no noisy per-frame logging. Provide diagnostic command/report without secrets.
- Version negotiation, backward-compatible additions, database migrations, testable upgrade and backup/restore, release packages and dependency checks. Avoid hard dependency on proprietary cloud services. Document firewall/NAT limitations and optional operator configuration.

## 12. Implementation roadmap and acceptance criteria

Every milestone should produce working, tested functionality and update this plan. No claim of completion from merely adding a module or UI.

- [ ] A. Foundations: runnable application, configuration/state schema, migration from original, logging, test harness, first-run operator web UI and basic status page, including an upstream MRR UI reuse build spike and pinned dependency. One existing SMB or local folder plays on one screen with original basic commands; no source files modified.
- [ ] B. Local theater engine: persistent mpv, independent multiple screens, queues, prefetch, original media sources and chat controls. Two screens can play different content and recover independently.
- [ ] C. MRR integration: documented session sync/patch, local mode behavior, directory discovery, hidden protocol, peer presence, target routing/dedupe. Test two independently hosted theaters on one MRR plus two MRR instances; normal chat remains usable; disconnected peers expire/reconnect.
- [ ] D. Storage/catalog: mixed local/SMB/NFS/mounted roots, indexing, stable hash references, searchable replicated catalog, quotas, read-only sources, mount failures. Import a flat folder with nested subdirs unchanged; add/remove/edit, duplicate and collision cases; recover a vanished mount without false deletion.
- [ ] E. Media transfer: reachability discovery, direct push/pull, reservations, rate limiting, verified resumable downloads, playback cache. Transfer a large file under a small cap with interrupted/restarted connections; no partial publication; no MRR media bytes; no external relay requirement.
- [ ] F. Replication: asynchronous initial import, remote-first source choice, coverage status, placement and repairs. Simulate high-storage slow origin plus faster nodes; prove files become usable progressively, no needless repeated source uploads in normal operation, caps enforced across jobs. Test capacity shortages and network partitions.
- [ ] G. Public contributions: browser upload intake, discovery/routing, limits, validation, deduplication, publication and local moderation. A normal MRR user with no installed software can contribute to a reachable node and another theater can play the file; rejected/failed submissions leave no corrupt or orphaned published entries.
- [ ] H. End-to-end hardening and release: migration/restart, upgrades, diagnostics, deployment docs, resource tests and acceptance scenarios across mixed MRR versions and network/storage failures. Confirm no MRR repository changes or mandatory external services, and verify that the web UI is for configuration/monitoring rather than an alternative viewer playback interface. Run long-lived multi-node tests and document limitations.

Automated tests: unit tests for paths/hash/collision/rate limiter/queue/state, fake MRR Socket.IO protocol tests, multi-node integration with constrained links, interrupted/duplicate transfers, malformed chat/upload, disk and mount failure, restart/schema migration and mpv integration. Real hardware smoke tests for displays/audio and actual MRR instances are necessary before declaring production readiness.

## 12a. Existing distributed storage engines — evaluation

Candidates: libtorrent, Iroh/iroh-blobs, and IPFS/Kubo + IPFS Cluster. No engine selected yet. Prior comparison favored libtorrent for in-place seeding, bandwidth caps and custom peer discovery; the operator has since explicitly accepted a one-time local import/conversion of the existing collection. Do not disqualify IPFS Cluster simply because its standard storage uses a managed block store. Evaluate its existing replication, allocation and catalog synchronization against the cost of custom implementation, while testing strict node-wide bandwidth budgets, multiple storage roots, discovery solely through MRR, no manual peer pairing or cluster-secret setup, and external-service-free connectivity. Assess disk space and time needed for local import, incremental additions, and export/recovery. Distinguish a local storage-format import from transcoding or initial remote replication. Keep the underlying transport and replication architecture open until feasibility tests justify a choice.

## 13. Decisions still open

The above is a complete proposed design, not a commitment to every implementation detail. Resolve before or during the relevant milestone:
- Language/runtime, packaging, exact upstream UI dependency/adapter implementation (direct reuse is required; submodule/build bridge proposed), status page visibility/exposure policy and local admin access model (distinct from peer authentication).
- Exact direct transfer protocol, HTTP(S) exposure, NAT traversal strategy without external services, browser upload reachability and whether optional router mapping is worthwhile.
- Catalog wire format, reconciliation, conflict handling, moderation and withdrawal semantics in an unauthenticated network.
- Exact replication policy, retention/repair defaults, per-root placement, scheduling and availability summaries.
- Public contribution workflow and acceptance controls, command syntax, remote control permissions, default local playback/restriction behavior.
- Which network share protocols merit native adapters beyond ordinary mounted filesystems, and optional backup imports. Evaluate managed/block-store import versus in-place seeding; a one-time local library conversion is acceptable, but mixed storage roots, low upload limits and simple ongoing contributions remain requirements.
- Initial real-world storage capacity and reachable nodes are unknown. If no peer has a reachable endpoint and spare capacity, remote distribution cannot proceed; if the sole origin cannot upload at all, remote files cannot be created without independent copies. Neither is solved by signaling alone.

## References

- [Original TheaterPlayer](https://github.com/legop3/TheaterPlayer)
- [MRR spectator bot documentation](https://github.com/legop3/MultiRoombaRover/blob/main/docs/spectator-bot.md)
- [MRR inter-instance service](https://github.com/legop3/MultiRoombaRover/tree/main/server/src/services/interInstanceService)
- [Existing MRR instance directory](https://github.com/legop3/multi-roomba-rover-instance-directory)
