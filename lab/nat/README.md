# Inter-location IPFS feasibility lab

Three simulated homes, each on its own internal LAN, connected by separate NAT/firewall routers over an isolated synthetic WAN. A has explicit inbound TCP/UDP forwards for Kubo and TCP for Cluster. B and C have only outbound NAT and established-return traffic. Kubo and Cluster share their home's network namespace, not a cross-home Docker bridge. The Kubo RPC API and gateway remain local to the home, and no Docker host ports are published. The public-shaped 11.77.0.0/24 addresses are synthetic **only inside this isolated lab**, not external endpoints or production defaults. Run on a disposable Docker host without conflicting routes.

    python3 lab/nat/run.py

This creates a unique temporary Compose project, records checks and observations to nat-lab-report.json, then cleans up its own volumes. --keep preserves the lab for inspection. Only the lab routers and local route-setting helpers have NET_ADMIN; production deployment is unchanged.

The test validates that B cannot directly dial unforwarded C, then connects to reachable A using runtime-discovered identities and reads actual content. It next tries real Kubo relay reservations with A as participating relay, tests a circuit connection and verifies media bytes between the two unforwarded homes. Cluster is tested independently for CRDT allocation metrics, a replica on C, content integrity and remote pin status queried from B. It restarts the Kubo clients and tries an actual direct upgrade with hole punching enabled, recording observed connections rather than assuming success. A relay failure is reported as a failure, not bypassed by adding port forwards.

The discovery messages are still fixtures, not MRR chat. Static relay candidates are derived at runtime from those messages; the initial experiment restarts Kubo when applying its configuration. Cluster bootstrap may also restart the cluster daemon. Dynamic joining without restarts, a second relay and failover after losing the only reachable participant, automatic public endpoint discovery, actual MRR signaling, production abuse/quotas, CGNAT variation and real ISP validation remain pending. This test does not assume that two unreachable nodes can communicate without a third reachable relay or a viable hole-punch path. Synthetic WAN isolation does not guarantee actual NAT behavior across every ISP. No production shared-secret or user pairing workflow has been added.

The existing lab/ipfs experiment remains separate and unchanged. A successful workflow result must be verified before making claims about these networking checks.

First run 49660586263 failed at Docker network creation, before any IPFS test: router LAN addresses ending in .1 conflicted with automatically assigned bridge gateways. Reserve .254 for Docker gateways and start routers, home namespaces, IPFS daemons and Cluster in explicit readiness stages. No NAT feasibility result yet.
