# RoverTheater2

Docker-based theater player for MultiRoombaRover. [Full plan](PLAN.md).

## Initial implementation

Local media indexing, persistent SQLite configuration and queue, independent mpv sessions, basic MRR chat controls, and an operator UI importing the actual pinned MRR CardFrame, theme and styles. Distributed storage, cross-instance discovery, IPFS, replication and public contributions are not implemented yet.

## Deploy

Paste [compose.yaml](compose.yaml) into your stack manager or save it as compose.yaml and run:

    docker compose up -d

There is no setup script, environment file, repository checkout, or Compose override required. Named volumes provide persistent configuration and an initially empty media directory. The container runs as UID/GID 1000 by default, without root.

Open http://localhost:8080. All application settings are in the web UI. For an existing library, change the media mount in the same Compose file to your existing host directory (read-only), or mount several paths under /media. Docker manages mount access; SMB/NFS shares can be mounted on the host or via a suitable Compose volume. No host script is required.

### Physical display and audio

For a physical theater, uncomment the appropriate host socket binds in the same compose.yaml. The examples use the usual Linux desktop UID 1000 and Wayland socket wayland-0; adjust paths if your actual desktop uses different ones. Map the PipeWire-Pulse/PulseAudio socket for host audio. X11 is supported using a specific X socket and Xauthority file instead. The container detects the mounted sockets at startup and automatically enables physical playback; with none it runs headless. A desktop session must be running and authorize the client. To use Intel/AMD hardware acceleration, uncomment the render device and set its actual numeric group. If your desktop UID/GID differs, set the service user and ensure its data volume and source permissions match.

No host environment variables, full session-directory mounts, privileged mode, Docker socket, or blanket X11 permissions are required. Do not relabel desktop sockets or disable SELinux. Physical playback authorization and SELinux handling still need hardware verification. Recreate the stack if a desktop restart replaces its socket.

Set the theater's MRR URL, display and audio selection, enable the theater and save in the UI. Playback starts disabled. No MRR URL means local autoplay; configured MRR waits for open/turns mode.

The management port binds to loopback by default. There is no operator login yet: use SSH tunneling or trusted local access, never expose it directly to the Internet. For trusted LAN access deliberately change the published port binding. /status uses the same operator API and is not a separately secured public endpoint.

For development only, build the image with docker build -t ghcr.io/legop3/rovertheater2:latest . and start the same Compose stack with --pull never. Released images require successful CI.

## Chat

!play filename, !q filename, !skip, !now, !info, !help. Use distinct prefixes per theater for now. This milestone searches local filenames, not remote media. No viewer playback controls in the web UI. Direct URLs, YouTube, stream aliases, prefetch and cross-instance routing remain pending.

## Build and development

Node 22.13+, Git.

    npm install
    npm run upstream
    npm test
    npm run build

For local development run node server/main.mjs --data ./data --port 8080. The server serves dist on 8080 and detects mapped desktop sockets automatically. Upstream revision is pinned in upstream-revision.txt. The compatibility bridge provides local card settings and neutral MRR-only state; no copied CardFrame.

## Verification and limits

Physical playback, Wayland/X11 authorization, audio, GPU output selection and SELinux permissions require hardware verification. Do not disable SELinux or use blanket xhost/privileged access. Desktop session socket changes may require recreating the container.

Scan errors preserve previous database entries and mark the root unavailable. A host unmount appearing as a valid empty bind mount requires future mount identity handling. No shared replication or deletion runs yet.

Back up /data/state.sqlite in the named data volume with the app stopped or a SQLite-aware backup. If migrating an early bind-mounted data directory, change the data mount in Compose to that directory before starting; do not delete your existing data. Original media is untouched. YAML migration, complete original feature parity, dependency lockfile and full integration testing are still pending.

## Distributed storage feasibility lab

The next implementation priority is the [isolated IPFS experiment](lab/ipfs/README.md), before additional playback features. Run `python3 lab/ipfs/run.py` on a Docker Compose host or inspect the IPFS feasibility lab workflow and JSON report. This is separate from the production stack.

## Distributed storage (experimental integration)

Enable Shared storage in Configuration. The default replica repository is in the data volume and uses 20 GB admission capacity; add writable dedicated mounts under /media for additional independent IPFS repositories. Existing media roots may stay read-only; sharing imports their bytes into a repository without changing originals. Original and shared media are indexed separately. Do not remove the replica directory manually while running. Capacity and free-space checks are soft admission limits; enforce hard quotas at the filesystem/NAS if required. The bandwidth helper in the supplied Compose controls the shared container network namespace with NET_ADMIN, no host networking or privileged application. The cap applies to all egress including relayed traffic. The application refuses to start network repositories without a recent matching shaping acknowledgement. The app still runs as UID 1000. Use the complete new Compose file when upgrading.

Discovery uses the MRR inter-instance directory and hidden spectator announcements, not public IPFS bootstrap. Each repository advertises its peer ID and reachable/relayed addresses; a reachable installation can offer relay service without a per-circuit byte cap. The configured installation-wide rate still applies. Optional public hostname and TCP/UDP port forwarding 4001–4008 help where automatic mapping is unavailable. At least one reachable peer is required when direct NAT traversal cannot work. The Kubo APIs and gateways remain loopback only. No accounts or peer pairing are required. Shared media/catalogs are readable by participating peers; only share material you intend to distribute. This is an open network, not authenticated or private storage.

The integrated application uses pinned Kubo plus the tested explicit-reservation approach. It has persistent content inventory, per-location pins, peer catalog exchange, deterministic replication targets, verified downloads and shared-media playback. The integrated real-world networking, repair behavior, aggregate relay cap, multi-mount failure behavior and hole punching are not yet independently validated. Catalog snapshots are bounded to 16 MiB per repository and peer scanning is bounded; large libraries and churn need stress testing. Replication is application-managed instead of relying on Cluster's unproven NAT RPC path. No public browser contribution endpoint yet. No existing local files are deleted.

The build workflow also runs the actual application in three isolated home networks, with a local MRR chat fixture, real relay traffic, two repository mounts on one installation, automatic placement, and restart/origin-loss checks. Image publication is gated on this integrated acceptance test. A failed test is not considered a production-ready release. The helper requires NET_ADMIN and DAC_OVERRIDE to manage qdiscs and update the shared volume as root; it has no other added capabilities. The supplied single-interface Compose topology is required for the current aggregate limiter; additional non-loopback interfaces cause shaping acknowledgement to be withheld.
