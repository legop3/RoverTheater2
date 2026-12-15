# Isolated IPFS feasibility experiment

This is the next engineering milestone, not a production dependency or a completed distributed theater. Kubo v0.40.0 and IPFS Cluster v1.1.6 run as three independent installations on an internal Docker network; no host ports, public discovery, MRR traffic or shared secret. The CRDT trusted wildcard is used only in this isolated lab. It does not prove that an open production cluster is safe from unwanted pinset changes.

Run on any Docker Compose v2 Linux host (Python 3.10+):

    python3 lab/ipfs/run.py

No .env. The harness generates a unique disposable project name, builds a tiny shaper image, starts containers, runs checks, writes ipfs-lab-report.json, then removes its own containers and volumes. Use --keep to inspect failures; the harness prints the exact cleanup command. Never use production volumes in this lab. Internet access is needed to acquire images and build the shaper, not for node communication.

Checks: independent startup, disabled Kubo and Cluster discovery, no shared Cluster secret, explicit runtime peer identity/address exchange through a simulated hidden-chat envelope, real CRDT membership, content-addressed import and duplicate identity, automatic allocation of two replicas, byte verification and catalog convergence, simultaneous downloads with measured 2 Mbps aggregate Kubo-origin egress via tc, explicit two remote permanent pins, continued playback data availability and new replication with the original origin offline, persisted data after restart.

Important limitations: the discovery envelope is a fixture, not an actual MRR bot. The network has one isolated L2 segment; real inter-location NAT/CGNAT, peer-hosted relay and connectivity are not tested. The cap applies to the origin Kubo network namespace, not Cluster/control traffic or all production traffic; tc uses NET_ADMIN only in the disposable shaper. StorageMax values are soft Kubo GC thresholds, not enforced hard quotas. Separate persistent repos simulate different storage nodes, not multiple disks in one node. Automatic repair after peer loss is deliberately disabled to avoid uncontrolled redistribution. The test demonstrates remote availability, not mpv playback. Pending: interruption during large replication, mixed storage placement and hard quotas, no shared-secret production trust policy, real MRR integration, cross-NAT/relay, whole-installation shaping, large catalog scaling and automatic repair policies.

See the JSON report and CI artifacts for actual results; no feasibility claim until the checks pass.

References:
- https://ipfscluster.io/documentation/guides/pinning/
- https://ipfscluster.io/documentation/deployment/bootstrap/
- https://ipfscluster.io/documentation/reference/configuration/
- https://github.com/ipfs/kubo/blob/v0.40.0/docs/config.md

First CI run: all 18 initial checks passed (isolated nodes, no shared secret, explicit peer discovery, local import and deduplication). The first allocation was rejected because only one peer had all allocator metrics despite three visible members. The harness now waits for the configured allocator metrics for every expected peer, including after reconnect, and preserves CLI stdout on failure. Kubo telemetry is explicitly disabled. Replication and bandwidth checks remain unverified until the new run completes.

## Verified baseline — 2026-12-15

GitHub Actions [IPFS feasibility lab run 49659509289](https://github.com/legop3/RoverTheater2/actions/runs/49659509289) completed successfully at commit `81fcce5`. The isolated three-node experiment passed its assertions for independent startup, explicit address exchange without public discovery or shared secret, automatic two-replica allocation and CRDT convergence, content identity and integrity, aggregate Kubo-origin egress shaping at 2 Mbps (within the test tolerance), two remote pins, reads and new replication while the original source is offline, and restart persistence. This validates the basic storage architecture in an isolated LAN, not the production network. Exact measured rates are in the workflow artifact; no rate beyond the assertion is claimed here. The next priority is inter-location connectivity: separate simulated LANs and NAT routers, no public bootstrap or relay, dynamically exchanged addresses, direct connection where possible, participating-node relay when needed, reconnection and no reliance on the original node. Test both Kubo and Cluster control-plane connectivity and whether dynamic joining can avoid service restarts. Hard quotas, mixed disks, whole-installation shaping, interrupted replication, repair and open-cluster policy remain outstanding. Do not treat the engine choice as final until these risks are addressed.

Run 49660009715 failed before discovery because ipfs-a was no longer running. Its logs were not captured, so the exit cause is unconfirmed. Start Kubo separately and require its live HTTP API before attaching Cluster and the shared-network shaper; capture stopped container status and expanded logs on failures. The earlier passing assertions remain valid for that run only.
