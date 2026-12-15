# Explicit relay reservation experiment

The stock Kubo NAT test passed TCP and QUIC content retrieval but timed out waiting for an automatic circuit reservation; Cluster could not replicate between unforwarded nodes. Source inspection revealed a second independent obstacle: Boxo v0.37.0 (used by Kubo v0.40.0) ignores connections marked Limited in its Bitswap connection notifier. libp2p v0.47.0 marks circuits limited if the relay returns a limit message. A relay service constructed with Resources.Limit=nil sends no limit message. Test those cases separately instead of assuming a connected circuit carries media.

This disposable experiment builds Kubo v0.40.0 with a tiny preloaded internal plugin. It uses the actual Kubo peer identity, blockstore and libp2p host. No independent transfer engine or externally accessible API is added. A participating node explicitly starts libp2p's existing circuit-v2 relay service without waiting for AutoNAT. B and C call client.Reserve using runtime-discovered addresses. The in-process control endpoint binds loopback only in each lab network namespace. The same tested NAT topology is reused with Cluster omitted. No public bootstrap, relay, or traffic.

    python3 lab/relay/run.py

The test verifies real reservations and both peers' circuit paths, sends a 1 MiB libp2p echo independently of Bitswap, then reads an 8 MiB random file using actual Kubo cat. It verifies that A did not acquire the file as a block provider and that no direct path bypassed the relay. First try a 64 MiB/10-minute limited circuit and record actual Bitswap behavior, then restart A and re-reserve using an unlimited-per-circuit relay. The unlimited case must transfer intact media and show WAN relay byte usage. Limited Bitswap failure is recorded as an experimental observation, not silently called success.

This custom Kubo image is **lab only** and is not published or part of the theater deployment. Unlimited circuits are not an acceptable production resource policy on their own: aggregate rate shaping, admission, connection/resource limits and safe relay operation remain necessary. Need to evaluate whether stock Kubo can provide equivalent control or whether a small maintained integration is warranted. The experiment does not establish hole punching, relay failover, Cluster-over-relay, dynamic live configuration or real ISP behavior. A passing test is necessary before relying on any relay architecture.

Source references:
- https://github.com/ipfs/kubo/blob/v0.40.0/core/node/libp2p/relay.go
- https://github.com/ipfs/boxo/blob/v0.37.0/bitswap/network/bsnet/ipfs_impl.go
- https://github.com/libp2p/go-libp2p/blob/v0.47.0/p2p/protocol/circuitv2/client/reservation.go
- https://github.com/libp2p/go-libp2p/blob/v0.47.0/p2p/protocol/circuitv2/relay/relay.go
