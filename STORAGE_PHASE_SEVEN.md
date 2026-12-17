# Phase 7: final acceptance, deployment and publication

Historical acceptance evidence for the prior architecture. See [LIBRARY_OVERHAUL.md](LIBRARY_OVERHAUL.md) and [AGENTS.md](AGENTS.md) for the current clean-break requirements. Same-version restart recovery remains required; no old-state migration or mixed-version support is required.

## Status

Phases 0–6 completed in engineering verification. [CI #112](https://github.com/legop3/RoverTheater2/actions/runs/50120073742) at `af3f912b21af63ccff9555235e2ad5e0b71a8e48` completed every mandatory build, Compose, playback, synchronization, native storage, progressive feasibility, storage-pressure, multi-installation and publication gate. The earlier operator run of the disposable Phase 2 runner also passed; it is historical evidence, not an actual Phase 7 deployment.

The Phase 7 final acceptance additions are committed for the same production-image CI workflow. Their results must be recorded from the actual completed workflow, not inferred from #112. Real operational acceptance remains open until the operator's installation has been deployed and checked.

## Contract and verification

| Contract | Evidence before final run |
|---|---|
| One decentralized content-addressed storage network; no central media service | Real Kubo/private libp2p catalogs, original serving and replication across three isolated NAT homes; same network for native verified objects |
| Original-before-import, large libraries | Real pre-import source acquisition and verified pin; expanded 2,049-entry paginated discovery test added in Phase 7 |
| Remote playback with no original library, loss of origin | Existing real mpv/runtime and replica integrity gates; expanded integrated video decode before/after origin stop and destination restart added |
| Shared quota, physical reserve and ordinary eviction | Scaled original failure test with real Kubo; protected bytes and two independent readers; physical volume grouping; current coordinator status |
| Priorities, cancellation, concurrency and partial writes | Real storage runtime preemption, coalescing, independent cancellation and measured reservation accounting; scheduler unit tests |
| No permanent duplicate playback cache | Unified original acquisition, native canonical CID from verified readback, retired-cache-only reclamation and actual zero-cache checks |
| Source version, alias and private original safety | Catalog, search, source-adapter and original integrity tests; no-overwrite attached contribution publication |
| Contribution publication and managed fallback | Actual uploaded media, host/local/native NFS publication, collision protection, interruption recovery and missing/full destination handling |
| Native adapters | Real Samba, WebDAV and NFS fixtures plus host mount-identity and range-read checks; other supported read/managed-store adapters not exhaustively verified against real servers |
| Progressive playback | Completed no-go decision for stock fetching; [measured Phase 5 report](STORAGE_PHASE_FIVE.md). Verified whole-file remote preparation remains the production path |
| Incompatible versions | Existing versioned discovery and wire protocol v4; expanded test serves deliberately incompatible metadata over actual v4 libp2p connection and checks stale claims are revoked, compatible claims recover and local pins survive |
| Clean deployment and restart | Existing exact Compose deployment and isolated Kubo restart tests; expanded exact-stack recreation retains configuration, queue, shuffle history, approved and pending upload bytes |
| Unrelated playback features | Existing unit/real mpv, synchronized group, command routing and approval regressions; no parser, visualizer, display or group contract changes in Phase 7 |

## Scope and limitations

The large-library fixture uses hard links of a generated playable video to exercise distinct logical source names and bounded catalog exchange without wasting physical storage. It is not a throughput benchmark for thousands of distinct large files. Actual multi-installation network tests use simulated NAT routers and an MRR fixture, not public ISPs or live MRR servers. mpv decoding uses null outputs; no real monitor/speaker selection or desktop visual review is claimed. The explicit incompatible-catalog test exercises old/new payload versions and discovery parser rejection; it does not build and deploy the historical application binaries. The existing private network is not an authenticated private media service. Native contribution publication is intentionally limited to adapters with safe no-overwrite semantics. Unknown physical capacity on some native services remains a limitation, as do external YouTube availability and stock progressive playback.

The clean reset is by fresh namespace, with old volumes intact, not deletion. See [STORAGE_DEPLOYMENT.md](STORAGE_DEPLOYMENT.md). There are no additional mandatory services or operator settings.

## Final CI evidence

Pending execution of the Phase 7 commit(s). Update this section with completed run(s), actual test counts, and published revision/digest evidence. Do not mark real operational acceptance complete from CI alone.
