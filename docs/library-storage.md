# Library and storage requirements

These requirements expand the [system outline and checklist](../NEW_WAVE_OUTLINE.md). Phase numbers identify related work and acceptance scenarios. They do not indicate current completion.

Use fresh application-owned state for the pre-release redesign. Preserve attached originals and support restart and recovery for the current version. Remote playback uses verified whole-file preparation. The earlier progressive-fetch experiment did not justify replacing that behavior.

A historical household test timed out waiting for Bravo to play Ocean after its link recovered. The media came from an attached SMB share. The cause remains unconfirmed. The first fault round always partitions that household. The suite waits for fresh MRR heartbeats and requires a new playback session with an advancing media clock.

## Phase 1: Unified attached library infrastructure

Extend existing filesystem boundaries with one root-scoped capability model: identity, paginated listing, stat/read/range, capacity, mkdir, exclusive staging/create, safe no-replace publication/rename, guarded removal. Real local/host, SMB and NFS support is the priority; prove other writable protocols individually. Unsupported operations are unavailable rather than silently approximated. Read-only adapters remain usable. Verify canonical relative paths, case/Unicode collisions, symlinks, root/mount identity, credential boundaries and overlap between library/cache directories.

Coordinate leases and conflicting mutations. Cross-filesystem move reserves destination, stages and verifies bytes, publishes without replacement, commits catalog and revalidates source identity before removing it. Journal operations for current-version crash recovery. Same-filesystem safe rename where available. Explicit operator deletion only, with confirmation; recoverable trash only when supported. No implicit duplicate deletion. Reconcile offline mounts and external changes; preserve immutable verified content identity across relocation of unchanged bytes and revoke stale source capabilities.

Gate: real filesystem/native server integration, permissions, root remounts, full disk, symlink/traversal and collision rejection, concurrent readers and writers, interrupted move/recovery and unchanged hashes. No extra daemon.

## Phase 2: Pure distributed cache

Remove contribution-specific storage and network retention design, including managed contribution role, fallback, old provenance negotiation and old cache paths. Implement the final catalog and cache schema directly. Verified application-owned cache objects are reclaimable when unleased, even if originals are offline. No legacy protection or migration branch. Keep serialized GC and pin mutation, positive ownership checks, active leases, admission, priority scheduling and cancellation. Separate logical cache allocation from shared physical capacity; account observed writes once.

Phase 4 replaces contributions completely. Between phases, development-only builds may disable incomplete contribution paths; do not maintain a second live architecture or publish transitional behavior. No release before final acceptance.

Gate: real Kubo/native cache acquisition, idle eviction, lease protection, cancellation, concurrent reservations, GC failure, abandoned stage cleanup, offline-original playback from a replica, cache exhaustion, no automatic original mutation. Replace old protected-contribution expectations with tests of the new two-category invariant. Incompatible peer versions rejected; no mixed-version compatibility test requirement beyond rejection.

## Phase 3: Library management UI and API

Actual filesystem organization, not virtual labels. Browse arbitrary existing hierarchy, paginated directory listing, recursive search, sorting, multi-selection, create/rename/move folders and files, move across libraries, batch rename with preview, duplicate detection using verified hashes, media previews, explicit deletion. Show per-item failures and operation status. Large libraries must not be loaded wholesale in the browser. Keep private and shared library views coherent without duplicating ownership; network cache is never an editable folder tree. No fixed content categories.

Gate: browser and backend tests with tens of thousands of logical entries, nested folders, large selections, collision handling, read-only mode, actual filesystem verification and ongoing playback during mutations.

## Phase 4: Library-native contribution backend

One nullable selected writable root per installation is authoritative; selection is not a pool. Pending sessions, partial bytes, completed unapproved files and approved files all live within that root. Reserved pending/staging namespace excluded from all scan/serve/advertise paths, including alternate roots. Root and destination identity bound to persistent current-version submission records.

Implement batch manifests, file/folder structure, safe names, bounded parallel and resumable upload sessions, declared sizes, actual verified byte offsets and checksums, idempotent retry, persistent status, admission and recovery. Public upload capability scoped to its own submission; no arbitrary paths, directory listing, private paths, credentials, file replacement or management APIs. Preserve per-file and batch limits with disable option where appropriate; physical capacity remains enforced. Unknown free capacity cannot be represented as unlimited.

An unavailable selected root blocks or pauses writes; never fallback. Disable/change selection only after active and pending submissions in the current version are explicitly resolved or moved via a deliberate verified library-management operation; never automatically strand or redirect them. This is normal runtime behavior, not legacy migration.

Gate: real direct-to-library uploads, nested files, resumability, retry after interruption/restart, full disk, destination loss/remount, size/hash failure, pending media invisibility, no writes into allocated cache, no overwrite, rejection only deletes owned pending bytes.

## Phase 5: Contributor website

Replace single-file form with accessible bulk uploads, folder drag/drop and picker, nested directory tree, file renaming/reorganization before submission, proposed folders, per-file progress, pause/resume/retry and clear failure states. Preserve relative structure; allow selecting only administrator-exposed destinations inside the selected contribution library. Admins control available destination folders and whether new subfolder proposals are allowed. The destination picker exposes only administrator-approved destinations. Public catalog browsing follows the sharing and download policies in the system outline. Upstream CardFrame and theme, existing separate public listener. No separate viewer playback UI.

Gate: actual browser uploads of nested batches, disconnect/reload/resume, duplicate/conflict proposals, concurrent batches, mobile/basic file picker fallback, accessibility and public API boundary.

## Phase 6: Contribution review and publication

One integrated library management workflow for pending batches and individual files. Preview/probe, edit name and destination, reorganize proposed trees, duplicate detection, approve/reject single or multiple files, review outcomes and retry. Destination constrained to selected root's allowed library namespace. Approval safely publishes verified files without overwrite; failed items remain pending with reason. Handle partial batch success explicitly. Newly approved content becomes ordinary local library media and follows normal sharing; no special provenance, cache protection, importer or additional contribution data store.

Gate: real end-to-end contributor/browser -> pending on attached library -> administrator review -> verified filesystem publication -> discovery on another MRR instance -> actual remote mpv playback. Rejected and pending items never share. Safe interruption/restart at publication boundaries.

## Phase 7: Clean cutover and simplification

No migration. Delete remaining obsolete contribution allocations, special retention logic, old tables/fields, compatibility branches, deprecated APIs/UI, legacy storage tests and transitional code. Fresh state and dedicated cache namespaces; no automatic destructive reset of user-supplied directories. No old config, queue, history, uploads, contribution bytes, pins, databases or protocol state need preservation. Keep required behavior and ordinary current-version persistence. Reconcile docs, source guide, status views and Compose deployment. Two operator-facing sections: Attached libraries and Distributed cache. No third media store. Confirm every media byte has an unambiguous role.

Gate: clean schema/config startup, current-version recreation and crash recovery, explicit incompatible peer rejection, clean deployment, no obsolete implementation paths, library originals unchanged by startup/pressure, no hidden upload allocation. No upgrade migration or backward compatibility matrix.

## Phase 8: Internet storage-network stress testing

Primary operational acceptance priority. Extend existing production-container lab, not a second simulation of storage logic. Same one-command local runner and CI smoke, cached builds and synthetic fixture bytes only; fresh application state/networks per run. Configurable 4/10/20 installations, multiple independent MRR instances, multiple nodes on one LAN, routed household NAT, CGNAT, no hairpin NAT, forwarded and restricted peers, one reachable relay and loss/recovery of relays, changing IPs, asymmetric residential rates, jitter/loss/partitions. Actual Kubo, native servers, source protocol, MRR chat fixture, real mpv. Scale to thousands/tens of thousands of distinct entries, varied media sizes including multi-GB local stress fixtures, slow origin, cache-only nodes and nearly full cache locations.

Exercise automatic replication and acquisition under simultaneous demand; ordinary idle eviction with original offline; verify playable surviving replica and correct unavailability if no copy survives; original returns and availability recovers. Repeated joins/leaves, catalog convergence, stale advertisements, transfer interruption/retry/cancellation and preemption, partial writes/GC, pressure across shared physical disks, per-peer aggregate bandwidth and fairness. Reorganize libraries during discovery/serving/playback. Contribute from multiple households; pending bytes never leave selected library, approved bytes shared as normal originals, no cache pressure can delete them. Include library outage/reconnect, pending upload retries, failed operations and cache-only participation.

Measure per-transfer actual bytes and rate, relay load, duplication, progress, time to available/playback, replication coverage, catalog convergence, quota/reserve accounting, resource growth and starvation. Calculate deadlines from measured link rates and concurrent work; record progress and root cause, not unbounded retries. Include deterministic smoke and seeded multi-hour sustained workloads; test real concurrent operation, not mocked success. Define measurable capacity, fairness, recovery and bounded-resource thresholds before running each profile. Record actual assertions, topology, seeds, logs, fixture hashes, code/image IDs and cleanup. No production data, physical display, public chat or unscoped host changes in lab. Real upstream MRR and opt-in small actual-WAN deployment exercise must follow before broad deployment; simulation alone does not prove ISP/router behavior. No external service requirement for normal operation.

Gate: all existing still-relevant storage/playback/operational tests plus new multi-node smoke and documented sustained storage stress evidence, no unexplained stalls or data-loss/pressure invariants. Include targeted regression for baseline recovery failure.

## Phase 9: Final acceptance and release

Run full unit, real storage, native filesystem, browser, production Compose, operational playback and distributed storage stress acceptance. Verify exact tested image/revision; current-version restart and recovery; fresh deployment from one Compose file; no legacy compatibility or migration obligations. Commit phases directly on main; do not publish unfinished overhauls or bypass gates. Document actual coverage and limitations. No claim of universal WAN reliability without real-WAN evidence.
