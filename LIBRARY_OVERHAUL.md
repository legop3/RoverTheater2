# Attached libraries and distributed cache overhaul

Status: Phase 0 complete; Phase 1 started. Implement Phases 1–7 before the comprehensive testing and verification campaign in Phases 8–9. Reserved namespace boundaries implemented; Phase 1 remains incomplete.

Follow AGENTS.md. This is the controlling implementation plan for library, contribution and storage-network work. It supersedes conflicting requirements in STORAGE_OVERHAUL.md, STORAGE_DEPLOYMENT.md, PLAN.md and earlier phase reports. Historical reports describe their tested revisions only.

## 1. Non-negotiable product contract

RoverTheater2 is pre-release. There are no deployed users or old application data requiring preservation. Implement the target architecture directly, with a clean database and fresh application-owned namespaces. No migration of settings, contributions, histories, cache objects, IPFS repositories or any other obsolete application state. No legacy APIs, read paths, compatibility shims, transitional retention classes or mixed-version peer support. Remove obsolete implementation and replace obsolete tests with target-contract tests. Clean installs and coordinated upgrades are acceptable. Current-version restart and crash recovery remain required.

There are exactly two media storage categories:

1. Attached libraries are the permanent home of media. Attach arbitrary existing folder trees on local or supported remote filesystems without reorganization. Read-only by default; explicitly enabled writable libraries allow administrator file/folder management. Exactly zero or one attached writable library per installation is selected for contributions, and that library contains ALL pending, partial and approved uploads. No fallback, separate upload allocation or permanent managed contribution storage. An unavailable destination disables new uploads and pauses affected sessions; it never redirects bytes elsewhere. Approved uploads become ordinary library files and follow the library's sharing policy.
2. The distributed cache is one decentralized IPFS network connecting shared libraries across installations and MRR instances. Multiple dedicated cache locations, each with an allocation and free-space reserve, are administered entirely automatically. Every verified application-owned cached media copy is disposable when idle, irrespective of source availability or the kind of original. No permanent contribution retention, distributed deletion consensus, manual importing, pinning, file organization or cache-clearing requirement. Unrecognized or unverified files must not be blindly deleted. Cache-only headless installations are supported.

Pending uploads occupy a reserved directory inside the selected library, never a third media storage category. Library scanning, direct source serving, catalog advertisement and cache acquisition exclude pending, rejected and staged files. Application metadata, journals and transient process buffers are not media stores. Keep the existing verified remote whole-file preparation contract; the previous Phase 5 progressive fetching no-go decision remains in effect until separately reconsidered with evidence.

Protect real attached library files. No automatic deletion of originals, no broad filesystem reset, no overwrites from contributor uploads, and no mutation of a read-only library. The absence of legacy application preservation requirements does not authorize deleting an attached media collection. Library and cache namespaces must be disjoint, including aliases and nested directories where identity can be established.

Preserve required functionality: natural MRR chat, independent/synchronized playback, cross-instance consent, LAN discovery, MRR-based discovery, relay, bandwidth shaping, stream aliases and one pasteable Compose stack. No central infrastructure, mandatory paid services, extra operator setup, manually managed peer addresses or modifications to MRR. All routine setup in the web UI; reuse upstream CardFrame/theme components. Preserve behavior, not old configurations or legacy implementation.

## 2. Phase 0: Baseline and source audit

Development takes place directly on main, incorporating the operational-network-acceptance baseline at 41350834388ba7d38f1955b6ec408724be120dce. No separate development branches are required. Committing to main does not establish publication or acceptance.

### Evidence recorded

| Revision / test | Actual result |
|---|---|
| main bdd62e8fc389, CI [50137706387](https://github.com/legop3/RoverTheater2/actions/runs/50137706387) | Mandatory build/test succeeded; does not include subsequent LAN/group fixes. |
| a4b479d69e34, CI [50160693640](https://github.com/legop3/RoverTheater2/actions/runs/50160693640) | Full operational smoke passed, including contribution publication, consent, IP churn and sustained workload. |
| Fedora local report 20261217-165048-20261217-f1102e4a | 68/68 acceptance checks passed; 951.41 seconds; image sha256:08e1d0c3938c866b8c3f1383387d26a61492f5fd1bd1e07c2222b9cebce6b832. Exact git SHA not recorded by report. |
| 41350834388b, CI [50164502578](https://github.com/legop3/RoverTheater2/actions/runs/50164502578), attempt 1 | Syntax and image build succeeded; 48 passing assertions before sustained recovery timed out: Bravo playing Ocean timed out. Artifact 17168999098. |

Latest baseline failure occurs after household B's simulated network partition is lifted and its normal link restored. The fixture sends play Ocean on Bravo; the sustained runner times out at 300 seconds. This is an attached SMB media recovery path, not established as an IPFS transfer failure. Root cause remains unproven. Rerun requested for unchanged baseline in Phase 0. A repeat pass does not explain an intermittent failure. Historical baseline evidence only. The user explicitly deferred comprehensive retesting and investigation of old-architecture failures until the overhaul is implemented. This does not block Phase 1 or establish that recovery works. Reproduce and investigate any remaining recovery defect against the completed architecture; do not simply loosen deadlines or remove recovery requirements. Record exact source revision, image ID, seed and failure evidence for subsequent runs.

Baseline and all future tests use disposable fixtures only. Existing local smoke:
```sh
python3 lab/integrated/operational.py --local --seconds 60
```
Longer workload: --seconds 1800, duration after deterministic scenarios. Local and CI use the same production components. A 60-second workload is not evidence of multi-hour WAN reliability.

### Implementation inventory

| Boundary | Existing architecture; required evolution |
|---|---|
| Configuration | server/config.mjs roots vs storage, defaultContributions.destinationRoot and optional publication; add explicit writable-library capability, one nullable contribution selection and root identity validation. Delete fallback and obsolete configuration transformations. |
| Library filesystem | server/library.mjs scanRoot/Library; server/nas.mjs browse/scan/ensure; server/remote-storage.mjs runRemote/readRemote/writeRemote, native NFS and rclone; server/host-storage.py, host-storage.mjs, publication_fs.py, nfs-client.c. Extend the existing adapter boundary, not another service. Current safe contribution publication is limited to local, host and NFS. Native SMB, WebDAV, SFTP, FTP/FTPS and S3 need capability-specific proof. |
| Catalog | server/media-catalog.mjs CATALOG_VERSION 4; catalog_content.retention, catalog_providers.retention, catalog_sources, catalog_aliases, catalog_copies, catalog_pending_pins, catalog_acquired_sources. sourceId/sourceVersion derive from path, size, mtime and node. Keep verified content identity separate from paths and availability. Relocations must preserve verified unchanged content and revoke stale source capabilities. Remove contribution retention fields from target schema/protocol. |
| Sharing | server/library.mjs combines scanner rows with approvedRows; contribution-publications.indexRows marks published-contribution; server/shared-library.mjs separately shares approvedRows and carries retention. Replace with ordinary approved library sources, one sharing policy and unconditional exclusion of reserved staging. |
| Cache | server/network.mjs copy, pullCatalogs, copyRetention, retentionEstimates, reclaimPlaybackSpace, chooseWork and acquisition; server/ipfs.mjs Kubo/pins/GC. Preserve peer discovery, verified transfers, relay, LAN discovery, source serving and scheduling. Remove contribution-dependent eviction and wire provenance. Require positive local ownership of cache objects. |
| Capacity | server/media-storage.mjs paths, measureLocation, allocate(role), reservePublication; server/storage-pressure.mjs leases/reservations, server/storage-scheduler.mjs priorities/preemption, server/remote-objects.mjs native stores, server/storage-status.mjs summaries. Remove contributions role, obsolete cache paths and conditional retention counters. Coordinate physical capacity across library writes and cache without charging library bytes against cache quotas. |
| Contributions | server/contributions.mjs single POST /upload and one active upload, managed contributions allocation/fallback, approvedRows, reviewOne; server/contribution-publications.mjs publication journal, root binding, recovery, hasPublication/verifiedPermanent; server/contribution-destination.mjs local/host/NFS safe publication. Reuse safe verification, probing and recovery principles; redesign around direct library staging and bulk/resumable submission sessions. |
| API and UI | server/main.mjs operator library, contributions/file/review and storage endpoints; web/main.jsx Storage/Library/WritableLocations/review; web/upload.jsx public separate single-file upload bundle. Replace obsolete workflows rather than adding competing interfaces. Keep public and administrator capabilities separate. |
| Playback | server/requests.mjs, player.mjs, room-groups.mjs, theater-directory.mjs. Preserve source/lease correctness, playback priorities, queue behavior, group synchronization and consent. Fresh state is permitted; old queues do not need conversion. |
| Persistence and delivery | server/store.mjs SQLite, Dockerfile, compose.yaml, lab/storage, lab/integrated. Design new schema directly. Clean deployment and incompatible peer rejection; no migration or legacy compatibility. |

Regression foundations: test/media-catalog.test.mjs, storage-phase-zero.test.mjs, media-storage.test.mjs, storage-pressure.test.mjs, storage-scheduler.test.mjs, network.test.mjs, nas.test.mjs, shared-library.test.mjs, storage-summary.test.mjs, storage-runtime.mjs, room-groups.test.mjs and theater-directory.test.mjs. Inventory additional adapter and UI tests before implementation. Existing acceptance requirements remain except where the target architecture intentionally supersedes them.

## 3. Implementation phases

Testing schedule: finish the architectural implementation in Phases 1–7, then redo the entire test suite against the completed system in Phases 8–9. The individual phase gates below define required acceptance coverage, not requirements to rerun the old complete suite or wait for CI before advancing each implementation phase. Add/update tests as part of implementing their corresponding behavior; focused development checks are useful where needed. Do not spend time stabilizing superseded implementation solely to satisfy historical tests. Record implementation completion separately from verification. No publication of the completed overhaul until all relevant final acceptance gates pass.

### Phase 1: Unified attached library infrastructure

Extend existing filesystem boundaries with one root-scoped capability model: identity, paginated listing, stat/read/range, capacity, mkdir, exclusive staging/create, safe no-replace publication/rename, guarded removal. Real local/host, SMB and NFS support is the priority; prove other writable protocols individually. Unsupported operations are unavailable rather than silently approximated. Read-only adapters remain usable. Verify canonical relative paths, case/Unicode collisions, symlinks, root/mount identity, credential boundaries and overlap between library/cache directories.

Coordinate leases and conflicting mutations. Cross-filesystem move reserves destination, stages and verifies bytes, publishes without replacement, commits catalog and revalidates source identity before removing it. Journal operations for current-version crash recovery. Same-filesystem safe rename where available. Explicit operator deletion only, with confirmation; recoverable trash only when supported. No implicit duplicate deletion. Reconcile offline mounts and external changes; preserve immutable verified content identity across relocation of unchanged bytes and revoke stale source capabilities.

Gate: real filesystem/native server integration, permissions, root remounts, full disk, symlink/traversal and collision rejection, concurrent readers and writers, interrupted move/recovery and unchanged hashes. No extra daemon.

### Phase 2: Pure distributed cache

Remove contribution-specific storage and network retention design, including managed contribution role, fallback, old provenance negotiation and old cache paths. Implement the final catalog and cache schema directly. Verified application-owned cache objects are reclaimable when unleased, even if originals are offline. No legacy protection or migration branch. Keep serialized GC and pin mutation, positive ownership checks, active leases, admission, priority scheduling and cancellation. Separate logical cache allocation from shared physical capacity; account observed writes once.

Phase 4 replaces contributions completely. Between phases, development-only builds may disable incomplete contribution paths; do not maintain a second live architecture or publish transitional behavior. No release before final acceptance.

Gate: real Kubo/native cache acquisition, idle eviction, lease protection, cancellation, concurrent reservations, GC failure, abandoned stage cleanup, offline-original playback from a replica, cache exhaustion, no automatic original mutation. Replace old protected-contribution expectations with tests of the new two-category invariant. Incompatible peer versions rejected; no mixed-version compatibility test requirement beyond rejection.

### Phase 3: Library management UI and API

Actual filesystem organization, not virtual labels. Browse arbitrary existing hierarchy, paginated directory listing, recursive search, sorting, multi-selection, create/rename/move folders and files, move across libraries, batch rename with preview, duplicate detection using verified hashes, media previews, explicit deletion. Show per-item failures and operation status. Large libraries must not be loaded wholesale in the browser. Keep private and shared library views coherent without duplicating ownership; network cache is never an editable folder tree. No fixed content categories.

Gate: browser and backend tests with tens of thousands of logical entries, nested folders, large selections, collision handling, read-only mode, actual filesystem verification and ongoing playback during mutations.

### Phase 4: Library-native contribution backend

One nullable selected writable root per installation is authoritative; selection is not a pool. Pending sessions, partial bytes, completed unapproved files and approved files all live within that root. Reserved pending/staging namespace excluded from all scan/serve/advertise paths, including alternate roots. Root and destination identity bound to persistent current-version submission records.

Implement batch manifests, file/folder structure, safe names, bounded parallel and resumable upload sessions, declared sizes, actual verified byte offsets and checksums, idempotent retry, persistent status, admission and recovery. Public upload capability scoped to its own submission; no arbitrary paths, directory listing, private paths, credentials, file replacement or management APIs. Preserve per-file and batch limits with disable option where appropriate; physical capacity remains enforced. Unknown free capacity cannot be represented as unlimited.

An unavailable selected root blocks or pauses writes; never fallback. Disable/change selection only after active and pending submissions in the current version are explicitly resolved or moved via a deliberate verified library-management operation; never automatically strand or redirect them. This is normal runtime behavior, not legacy migration.

Gate: real direct-to-library uploads, nested files, resumability, retry after interruption/restart, full disk, destination loss/remount, size/hash failure, pending media invisibility, no writes into allocated cache, no overwrite, rejection only deletes owned pending bytes.

### Phase 5: Contributor website

Replace single-file form with accessible bulk uploads, folder drag/drop and picker, nested directory tree, file renaming/reorganization before submission, proposed folders, per-file progress, pause/resume/retry and clear failure states. Preserve relative structure; allow selecting only administrator-exposed destinations inside the selected contribution library. Admins control available destination folders and whether new subfolder proposals are allowed. Public site sees only approved destination metadata, not private library contents. Upstream CardFrame and theme, existing separate public listener. No separate viewer playback UI.

Gate: actual browser uploads of nested batches, disconnect/reload/resume, duplicate/conflict proposals, concurrent batches, mobile/basic file picker fallback, accessibility and public API boundary.

### Phase 6: Contribution review and publication

One integrated library management workflow for pending batches and individual files. Preview/probe, edit name and destination, reorganize proposed trees, duplicate detection, approve/reject single or multiple files, review outcomes and retry. Destination constrained to selected root's allowed library namespace. Approval safely publishes verified files without overwrite; failed items remain pending with reason. Handle partial batch success explicitly. Newly approved content becomes ordinary local library media and follows normal sharing; no special provenance, cache protection, importer or additional contribution data store.

Gate: real end-to-end contributor/browser -> pending on attached library -> administrator review -> verified filesystem publication -> discovery on another MRR instance -> actual remote mpv playback. Rejected and pending items never share. Safe interruption/restart at publication boundaries.

### Phase 7: Clean cutover and simplification

No migration. Delete remaining obsolete contribution allocations, special retention logic, old tables/fields, compatibility branches, deprecated APIs/UI, legacy storage tests and transitional code. Fresh state and dedicated cache namespaces; no automatic destructive reset of user-supplied directories. No old config, queue, history, uploads, contribution bytes, pins, databases or protocol state need preservation. Keep required behavior and ordinary current-version persistence. Reconcile docs, source guide, status views and Compose deployment. Two operator-facing sections: Attached libraries and Distributed cache. No third media store. Confirm every media byte has an unambiguous role.

Gate: clean schema/config startup, current-version recreation and crash recovery, explicit incompatible peer rejection, clean deployment, no obsolete implementation paths, library originals unchanged by startup/pressure, no hidden upload allocation. No upgrade migration or backward compatibility matrix.

### Phase 8: Internet storage-network stress testing

Primary operational acceptance priority. Extend existing production-container lab, not a second simulation of storage logic. Same one-command local runner and CI smoke, cached builds and synthetic fixture bytes only; fresh application state/networks per run. Configurable 4/10/20 installations, multiple independent MRR instances, multiple nodes on one LAN, routed household NAT, CGNAT, no hairpin NAT, forwarded and restricted peers, one reachable relay and loss/recovery of relays, changing IPs, asymmetric residential rates, jitter/loss/partitions. Actual Kubo, native servers, source protocol, MRR chat fixture, real mpv. Scale to thousands/tens of thousands of distinct entries, varied media sizes including multi-GB local stress fixtures, slow origin, cache-only nodes and nearly full cache locations.

Exercise automatic replication and acquisition under simultaneous demand; ordinary idle eviction with original offline; verify playable surviving replica and correct unavailability if no copy survives; original returns and availability recovers. Repeated joins/leaves, catalog convergence, stale advertisements, transfer interruption/retry/cancellation and preemption, partial writes/GC, pressure across shared physical disks, per-peer aggregate bandwidth and fairness. Reorganize libraries during discovery/serving/playback. Contribute from multiple households; pending bytes never leave selected library, approved bytes shared as normal originals, no cache pressure can delete them. Include library outage/reconnect, pending upload retries, failed operations and cache-only participation.

Measure per-transfer actual bytes and rate, relay load, duplication, progress, time to available/playback, replication coverage, catalog convergence, quota/reserve accounting, resource growth and starvation. Calculate deadlines from measured link rates and concurrent work; record progress and root cause, not unbounded retries. Include deterministic smoke and seeded multi-hour sustained workloads; test real concurrent operation, not mocked success. Define measurable capacity, fairness, recovery and bounded-resource thresholds before running each profile. Record actual assertions, topology, seeds, logs, fixture hashes, code/image IDs and cleanup. No production data, physical display, public chat or unscoped host changes in lab. Real upstream MRR and opt-in small actual-WAN deployment exercise must follow before broad deployment; simulation alone does not prove ISP/router behavior. No external service requirement for normal operation.

Gate: all existing still-relevant storage/playback/operational tests plus new multi-node smoke and documented sustained storage stress evidence, no unexplained stalls or data-loss/pressure invariants. Include targeted regression for baseline recovery failure.

### Phase 9: Final acceptance and release

Run full unit, real storage, native filesystem, browser, production Compose, operational playback and distributed storage stress acceptance. Verify exact tested image/revision; current-version restart and recovery; fresh deployment from one Compose file; no legacy compatibility or migration obligations. Commit phases directly on main; do not publish unfinished overhauls or bypass gates. Document actual coverage and limitations. No claim of universal WAN reliability without real-WAN evidence.

## Implementation progress

Phase 1 foundation: centralized the reserved `.rovertheater2-` namespace check, including case-insensitive aliases, in the attached-library root validation, local and remote scans, network-source resolution and native original range-read checks. Added regression coverage for nested reserved directories and directly selected reserved roots. Existing managed-cache paths remain private; this is not yet a complete root identity/overlap or mutation implementation. No filesystem management or new contribution workflow is claimed. Tests have been written but comprehensive acceptance is not established.

Phase 1 additional boundary work: configuration rejects nested or identical attached-library/cache locations in comparable container, host, SMB, NFS, WebDAV, S3 and login-relative native namespaces, including differing SMB credentials and descriptor forms. Local scan, cache admission and peer source serving check Linux mount topology for bind-mounted aliases and nested mounts. Cross-protocol or DNS aliases not identifiable from these descriptors remain unproven. Tests added; acceptance remains deferred. This does not complete filesystem management, writable capability or the remaining phases.

Phase 2 foundation: committed copy ownership is bound to the concrete Kubo/control repository identity as well as its configured location ID. A replacement repository cannot inherit availability or eviction authority from the previous repository. Recovery and copy removal use the exact repository key; unverified metadata cannot become a local copy. Added regression tests. This is a clean schema change, not a migration. Contribution retention and managed contribution storage still require removal in the cutover.

Removed the retired whole-file playback cache paths, cache role, cleanup-by-filename and associated UI accounting. Current replica acquisition remains the only network-copy preparation path; historical cache directories are not automatically deleted or imported. Their physical bytes still affect free-space measurements. The obsolete reclamation test is replaced by a non-mutation regression. Managed contribution storage still exists and must be replaced before cutover.

Release safeguard: ordinary pushes to main no longer publish images. The build workflow still tests; a release requires explicit manual dispatch with the full accepted main SHA, after all applicable final acceptance gates have passed. This is separate from the mandatory in-job deterministic test gate. No intermediate image release is authorized.

## 4. Phase checklist

- [x] Phase 0: written specification/source audit complete; historical baseline evidence recorded. Comprehensive verification deferred to Phases 8–9 by user direction.
- [ ] Phase 1: unified attached library filesystem infrastructure.
- [ ] Phase 2: pure distributed cache.
- [ ] Phase 3: library manager.
- [ ] Phase 4: library-native contribution backend.
- [ ] Phase 5: contributor website.
- [ ] Phase 6: contribution review/publication.
- [ ] Phase 7: clean cutover and obsolete-code removal.
- [ ] Phase 8: internet storage-network stress acceptance.
- [ ] Phase 9: final acceptance/release.

Decision record: user explicitly rejected all existing application-data preservation, migration and backward compatibility requirements. This supersedes the earlier proposed migration phase and all contrary historical notes. Attached library file safety and current-version restart/recovery remain product requirements. Architecture choices in this document are implementation requirements for the overhaul, not assertions that the features are already implemented.
