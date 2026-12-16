# RoverTheater2

Docker-based theater player for MultiRoombaRover. [Full plan](PLAN.md).

## Implementation

Local media indexing, persistent SQLite configuration and queue, independent mpv sessions, basic MRR chat controls, and an operator UI importing the actual pinned MRR CardFrame, theme and styles. The integrated distributed storage network now passes the three-installation acceptance test, including on a Fedora desktop.

## Deploy

Paste [compose.yaml](compose.yaml) into your stack manager or save it as compose.yaml and run:

    docker compose up -d

There is no setup script, environment file, repository checkout, or Compose override required. Named volumes provide persistent configuration and an initially empty media directory. The container runs as UID/GID 1000 by default, without root.

Open http://localhost:8080. All application settings are in the web UI. For an existing library, change the media mount in the same Compose file to your existing host directory (read-only), or mount several paths under /media. Docker manages mount access; SMB/NFS shares can be mounted on the host or via a suitable Compose volume. No host script is required.

### Physical display and audio

The default Compose file starts a desktop playback worker that automatically finds the logged-in Linux Wayland desktop and PulseAudio/PipeWire-Pulse audio for UID 1000. No individual socket paths, .env, setup script or host command is needed on the normal Wayland desktop. Paste the stack unchanged, log in to your graphical desktop, open http://localhost:8080 and select the detected outputs. The app polls the worker and automatically recognizes newly available sessions. The worker is unprivileged, with no added capabilities and read-only media/data mounts inherited from the application. Its private authenticated control connection listens only on loopback inside the shared container network namespace, so local IPFS gateway URLs remain available. A random per-start token is created automatically in the private data volume. No control port is published. Only the desktop worker mounts /run/user read-only and uses the container-level SELinux label=disable option to allow desktop access without changing the host SELinux policy. A read-only socket directory is not a security boundary: the desktop worker has access to other IPC sockets available to its UID. Run only trusted images on a dedicated theater account. The main web/storage container does not mount the host session directory. X11 installations can uncomment the standard X11 directory mapping; runtime Xauthority is discovered when present, otherwise use the prior explicit Xauthority mapping. Nonstandard desktop UIDs and rootless/user-namespace-remapped Docker require matching UID and permissions. Physical hardware verification is still required.

Set the theater's MRR URL, display and audio selection, enable the theater and save in the UI. Playback starts disabled. No MRR URL means local autoplay; configured MRR waits for open/turns mode.

The management port binds to loopback by default. There is no operator login yet: use SSH tunneling or trusted local access, never expose it directly to the Internet. For trusted LAN access deliberately change the published port binding. /status uses the same operator API and is not a separately secured public endpoint.

For development only, build the image with docker build -t ghcr.io/legop3/rovertheater2:latest . and start the same Compose stack with --pull never. Released images require successful CI.

## Chat

!play filename, !q filename, !skip, !now, !info, !help. Use `!theaters` and explicit addresses when multiple theaters share a prefix. Playback searches configured streams, local files, and the shared CID catalog, with explicit YouTube searches via `!youtube` (no silent fallback). No viewer playback controls in the web UI. Each theater has an independent queue and MRR connection. See the theater operation section below.

## Build and development

Node 22.13+, Git.

    npm install
    npm run upstream
    npm test
    npm run build

For local development run node server/main.mjs --data ./data --port 8080. The server serves dist on 8080 and detects mapped desktop sockets automatically. Upstream revision is pinned in upstream-revision.txt. The compatibility bridge provides local card settings and neutral MRR-only state; no copied CardFrame.

## Verification and limits

Physical playback, Wayland/X11 authorization, audio and GPU output selection require hardware verification. Do not disable host SELinux or use blanket xhost/privileged access. The desktop worker detects socket changes without recreating the stack.

Scan errors preserve previous database entries and mark the root unavailable. A host unmount appearing as a valid empty bind mount requires future mount identity handling. Shared replication is enabled explicitly; source files are never automatically deleted.

Back up /data/state.sqlite in the named data volume with the app stopped or a SQLite-aware backup. If migrating an early bind-mounted data directory, change the data mount in Compose to that directory before starting; do not delete your existing data. Original media is untouched. YAML migration, dependency lockfile and broader integration testing remain pending. Original feature parity is not a product goal.

## Distributed storage feasibility lab

The next implementation priority is the [isolated IPFS experiment](lab/ipfs/README.md), before additional playback features. Run `python3 lab/ipfs/run.py` on a Docker Compose host or inspect the IPFS feasibility lab workflow and JSON report. This is separate from the production stack.

## Distributed storage (experimental integration)

Enable Shared storage in Configuration. The default replica repository is in the data volume and uses 20 GB admission capacity; add writable dedicated mounts under /media for additional independent IPFS repositories. Existing media roots may stay read-only; sharing imports their bytes into a repository without changing originals. Original and shared media are indexed separately. Do not remove the replica directory manually while running. Capacity and free-space checks are soft admission limits; enforce hard quotas at the filesystem/NAS if required. The bandwidth helper in the supplied Compose controls the shared container network namespace with NET_ADMIN, no host networking or privileged application. The cap applies to all egress including relayed traffic. The application refuses to start network repositories without a recent matching shaping acknowledgement. The app still runs as UID 1000. Use the complete new Compose file when upgrading.

Discovery uses the MRR inter-instance directory and hidden spectator announcements, not public IPFS bootstrap. Each repository advertises its peer ID and reachable/relayed addresses; a reachable installation can offer relay service without a per-circuit byte cap. The configured installation-wide rate still applies. Optional public hostname and TCP/UDP port forwarding 4001–4008 help where automatic mapping is unavailable. At least one reachable peer is required when direct NAT traversal cannot work. The Kubo APIs and gateways remain loopback only. No accounts or peer pairing are required. Shared media/catalogs are readable by participating peers; only share material you intend to distribute. This is an open network, not authenticated or private storage.

The integrated application uses pinned Kubo plus the tested explicit-reservation approach. It has persistent content inventory, per-location pins, peer catalog exchange, deterministic replication targets, verified downloads and shared-media playback. The integrated real-world networking, repair behavior, aggregate relay cap, multi-mount failure behavior and hole punching are not yet independently validated. Catalog snapshots are bounded to 16 MiB per repository and peer scanning is bounded; large libraries and churn need stress testing. Replication is application-managed instead of relying on Cluster's unproven NAT RPC path. The separate contribution endpoint is described below. No existing local files are deleted.

The build workflow also runs the actual application in three isolated home networks, with a local MRR chat fixture, real relay traffic, two repository mounts on one installation, automatic placement, and restart/origin-loss checks. Image publication is gated on this integrated acceptance test. A failed test is not considered a production-ready release. The helper requires NET_ADMIN and DAC_OVERRIDE to manage qdiscs and update the shared volume as root; it has no other added capabilities. The supplied single-interface Compose topology is required for the current aggregate limiter; additional non-loopback interfaces cause shaping acknowledgement to be withheld.

## Run the entire network test on your own computer

On Linux with Docker Engine, Docker Compose v2, Git and Python 3 installed:

    git clone https://github.com/legop3/RoverTheater2.git
    cd RoverTheater2
    python3 lab/integrated/run.py

The runner pulls the latest successfully published image (use a matching checkout and image tag when reproducing a historical build), builds only a small router/helper image, and starts three isolated simulated home networks and a local MRR chat fixture. It generates its own data, enables the actual application through its configuration API, verifies automatic discovery/replication through a relay, placement on a second storage mount, byte integrity and replica survival after stopping the origin and restarting the destination. No public MRR connection, port forwarding, media library, display or manual configuration is required. The test does not play actual video or validate real ISP reachability. It saves `integrated-lab-report.json` and `integrated-lab-report-docker.log` and automatically removes only its uniquely named disposable project and volumes. Use `--keep` for inspection, or `--image IMAGE` to test a different build. Docker must permit NET_ADMIN for isolated router/shaper containers. The fixed virtual subnets must not overlap existing Docker networks; stop other copies of this lab before running. Fedora SELinux bind mounts are labeled with the shared `:z` option for the fixture and router script.

## Theater operation and contributions

The new command interface is library-first. Use `!find <title>` to search across local files, remote originals, replicas and streams; `!queue [title]` to inspect or add to the queue; `!pause` and `!resume` to control current playback. `!youtube <search>` explicitly searches YouTube; a missing library title no longer silently plays unrelated online media. Old commands remain compatibility aliases: `!play` / `!p` / `!tfind`, `!q`, `!yt` / `!youtube`, `!streams` / `!ls`, `!skip` / `!tskip` / `!tsk` / `!s`, `!now`, `!info`, `!help` / `!h`, and `!contribute`. Use each theater's configured prefix. Stream aliases are initialized from the original TheaterPlayer and editable in Configuration. Requests are persisted as source descriptors (including CIDs), and queued shared media can prefetch during playback. Immediate play replaces pending immediate requests, not the explicit queue. The current request is removed when playback actually starts. The player stops in restricted MRR modes and resumes after mode recovery. Autoplay can select from available shared media. yt-dlp is packaged in the image; external extractor compatibility is not guaranteed. Arbitrary viewer HTTP(S) URLs require explicit opt-in because arbitrary URLs and redirects may target internal network services; use only with trusted viewers and isolated network access. Configured stream aliases are operator-trusted. Public YouTube URLs and searches are enabled by default.

Public contributions are disabled by default. The separate upload listener on port 8081 serves only an upload page, limits endpoint and upload endpoint, never operator configuration. For Internet access expose ONLY 8081 through an HTTPS reverse proxy, configure its upload body size and timeout, and enter its public HTTPS URL in Configuration. Keep 8080 private. Users use `!contribute` in MRR chat and upload directly using a browser. The upload page uses the same pinned upstream MRR CardFrame and theme assets as the operator UI. File-size and contribution-capacity limits may be independently disabled; the free-space reserve, upload timeout, one-at-a-time guard and approval remain. Files are accepted one at a time, and remain quarantined until an operator approves them in Contributions. Approval probes media format and adds the file to local playback and shared replication when networking is enabled; rejection removes pending bytes. No accounts or external upload service. There is no remote review or content preview yet. Operator approval is a trust decision, not a malware or copyright detector. Staging capacity is separate from repository capacity; approved originals remain stored, even after replication. No automated eviction or hard quotas. Upload endpoint rate limiting beyond one active upload should be configured at the proxy for hostile public traffic.

The integrated local test passed all eight checks on the user's desktop and the CI image at 762293fe47a6. The next build adds playback/queue and contribution API tests, not a physical display or live YouTube test. Real-WAN operation and multiple physical displays still require deployment verification.

The overview displays measured upload/download rates for the installation network interface (all egress, not merely media). Contribution review includes a private attachment download for inspection. The build also exercises real mpv with null display/audio, a local Socket.IO spectator fixture, and an actual generated video upload/approval, without needing a physical display or an external service. Physical playback and Internet extractors still need live verification.

## Multiple theaters and MRR instances

An installation owns storage, bandwidth and one or more independently configured theater players. Each player has a persistent ID, display/audio output, queue, nickname and home MRR URL. Enable as many players as needed; the same MRR URL, name and command prefix are permitted on the same or different installations. All combinations use the same theater directory, even with shared storage disabled. No central theater coordinator or MRR changes.

- `!theaters` lists theaters in the current MRR room; `!theaters all` lists known theaters across instances.
- `!play @ADDRESS title`, `!q @ADDRESS title`, `!skip @ADDRESS`, `!now @ADDRESS`, `!yt @ADDRESS search`, `!info @ADDRESS`, `!streams @ADDRESS`, `!contribute @ADDRESS` target exactly one theater. Copy the full handle from the chat list or management UI. Its 16-character identity suffix remains stable across renames/restarts; the suffix alone is also accepted. A unique friendly slug works when unambiguous.
- Unqualified commands and custom legacy prefixes select a single matching theater in the current MRR room; collisions prompt for an explicit address instead of intentionally broadcasting playback to multiple theaters. After connection, shorthand and friendly-name targeting have an 18-second discovery grace period. Membership is eventually consistent, so use a full address for deterministic targeting during joins, disconnects or partitions.
- Each installation listens to the existing MRR instance directory and its explicitly configured rooms, announces its theaters via hidden chat, and handles only commands addressed to players it owns. Cross-instance requests work through an MRR room both installations can observe; no arbitrary remote connection URLs are accepted from announcements. Cross-instance playback requests respect both the originating room’s mode and the destination theater's MRR mode. Initial command replies appear in the originating room; later playback notifications appear in the theater's home room. A deterministic best-effort leader replies to directory requests, so converged installations do not all flood chat. Offline advertisements expire after 90 seconds. Hidden chat is not authenticated, and the directory is not a security boundary. No playback synchronization or chat bridging.

For long lists use `!theaters 2` or `!theaters all 2` for the next page. The operator Overview shows the full directory and copyable addresses, including remote theaters. These commands work without enabling IPFS storage. Exact stable addresses are the safe choice when multiple players join or leave at the same time; a disconnected or partitioned directory cannot guarantee that shorthand names are globally unique.

## Easier configuration and network media

Use the Theaters section first. Detected MRR instances, display names and audio devices appear as input suggestions, with manual values supported. The Media folders section browses existing mounted directories or SMB shares directly. The optional unprivileged LAN discovery service in the supplied Compose uses host-network IPv4 WS-Discovery and DNS-SD; it shares only a discovery-result volume with the theater, never its host networking or NET_ADMIN. A NAS that does not advertise itself can be entered by hostname/IP. Click a server, browse shares and folders, supply credentials only if required, then use the folder and save. No kernel mount, host script or Compose edit per SMB source. Guest access uses the SMB guest account. SMB credentials are stored in the private installation database, never in media paths or status; keep management port and backups private. Native SMB files are indexed remotely and fetched into a bounded local playback cache with least-recently-used eviction, including prefetch and IPFS import. The application never writes originals. Scan failures preserve the last index and retry automatically. A new source defaults to not sharing originals; explicitly enable per-source sharing and the global network setting if desired. The LAN discovery helper requires Linux host networking and does not perform network-wide port scanning. NFS discovery reports advertised servers but direct NFS browsing and native SMB/NFS replica repositories are not implemented; keep using explicitly mounted writable storage for Kubo repositories. Physical display/audio detection requires mapped desktop sockets; no automatic host mount setup or hardware verification is implied. The real Samba CI fixture checks guest access and media bytes, not physical LAN multicast or all authentication configurations.

## Unified library and daily operation

The Home page shows the next useful setup step. The Library page is the single place to add folders, join or leave the shared library, set upload and storage budgets, see local/remote availability and manage live stream aliases. Adding a folder saves it immediately; joining explicitly confirms whether to share enabled folders. Existing private folders stay private until the operator changes the sharing choice. A separate Settings page holds advanced network and playback configuration.

Original media is now advertised through a separate libp2p library catalog, regardless of available replica capacity. Peers can request an opaque source ID directly from its owner over the same bandwidth-limited libp2p network (including relays). The owner checks that the source remains enabled, shared and unchanged; the receiver downloads the declared bytes into the existing bounded playback cache. This is not content-addressed verification: originals are trusted to come from the authenticated libp2p provider, checked for size, and can later become verified CID replicas. Existing CID replication continues automatically when space permits. Original availability depends on the owner being online; replicas can survive its outage. The normal browser includes local sources, remote originals, verified replicas and live streams in one list. No central service is added. Very large catalogs are bounded at 16 MiB; direct source transfers are capped at four per origin and share the same upload limit. An individual file must fit in the receiving playback cache or an available replica repository. Already distributed copies cannot be recalled by turning off a source.

Public stream aliases are advertised in the same catalog (no credentials, query strings, literal IP addresses or local hostname suffixes). Other installations discover them automatically while joined. Identical URLs are deduplicated and name collisions get an installation suffix. Operators must explicitly allow playback of other installations' URLs: DNS and redirects can still reach private services, so this is a trust setting, not an SSRF sandbox. Existing locally configured aliases remain usable. Remote streams are not relayed or transcoded by their contributor.

### Automatic internet connectivity

Joining the shared library requests short-lived TCP and UDP mappings for active peer ports (4001–4008) through the existing host-network LAN discovery helper. UPnP and NAT-PMP are tried using the host's default IPv4 route. The helper only reads a bounded local status endpoint on the standard management port and writes its result to the existing discovery volume; it does not read NAS credentials, require administrator credentials, or contact a public IP lookup service. Existing manual UPnP rules for other devices are not overwritten. Only the peer transport is mapped, never the operator API or contribution server. Leases expire when sharing stops; routers may implement leases differently. Public IPv4 directly on the host is also detected. The application advertises fresh public endpoints, tries known direct addresses and automatically reserves peer relays. The Library shows actual connected installations separately from discovered ones. The operator can opt out of automatic mappings or use a manual public-address override in advanced settings. No Compose edits are required on existing standard installations. If UPnP/NAT-PMP is unavailable or an ISP uses CGNAT, a reachable peer can relay traffic; if every installation is unreachable, one must become reachable (manual forwarding, a publicly reachable installation, or an ISP-provided public address). No outside relay is introduced. Real router and ISP compatibility must still be validated; a successful mapping is not an external reachability test.

Direct inbound connectivity is recommended for every participating installation, even if relay connectivity is already working. Peers periodically test public IPv4 endpoints using fresh authenticated libp2p connections with independent identities, without reusing existing connections or coordinating hole punching. The Library distinguishes network membership from verified incoming TCP/QUIC connectivity per active port. Evidence expires after five minutes and is bound to the currently advertised address; no peer available to test means unverified, not necessarily blocked. Manual forwarding of TCP and UDP 4001–4008 to the theater host is recommended when automatic mapping does not establish reachability; configure a public IP or DNS override only if no public endpoint is detected. Keep the operator and contribution ports private. These probes demonstrate connectivity from participating peers, not universal reachability across all ISPs. The isolated network test now requires both transports to be independently verified on the forwarded node.

## Product direction: a network-first theater

The original TheaterPlayer is a reference, not a compatibility target. The canonical chat interface is defined centrally, with old aliases accepted only for convenience. Search ranks titles across sources rather than selecting the first source type that happens to match. Playback controls and queue inspection use the same cross-instance target routing and room-mode policy. Autoplay includes remote originals even when local media is present. Further work should center on predictable queue and scheduling policy, clear user feedback and efficient preparation/playback across the shared library, not on recreating legacy commands. No viewer playback controls are added to the management UI.

### Current operator setup

1. Start the supplied Compose stack; log into the desktop if physical playback is wanted.
2. Open localhost:8080, configure name, MRR URL, display/audio and enable the theater, then save.
3. In Library add SMB folders directly or mount local folders under /media in Compose, then join the shared library and choose what to publish. Adjust the upload and replica budgets if desired.
4. Allow automatic peer port mapping; manually forward TCP/UDP 4001–4008 to the host if needed. If the app cannot discover a public address, enter the address override. Peer discovery and relay selection are automatic.
5. Optional: expose only port 8081 via a public HTTPS reverse proxy, set its public URL, enable contributions and choose limits. Configure the reverse proxy upload body size and timeout independently of the app limits. Approve submissions in the operator UI. Never expose port 8080 publicly.

No separate IPFS setup, accounts, external media service, or separate peer configuration is required. Remote stream playback is opt-in because of URL trust; native SMB can be used without host mounts, but extra writable replica repositories still require dedicated mounts.

### Optional theater intermissions

Each theater has an Intermission and waiting screen section. Disabled by default, it provides cinema programme (serif typography), station ident (monochrome) and broadcast clock artwork, a 0–60 second minimum break between normal videos, optional upcoming title and custom message, optional waiting artwork during source preparation and an optional idle welcome screen. Intermissions are silent and use the same mpv instance and display output, not an extra browser or player. Explicit play requests bypass the minimum break; the waiting artwork can remain during preparation. No intermission is inserted into the media queue, advertised as a media item, or played during restricted MRR modes. A failed intermission image is bypassed rather than blocking normal playback. The image is bundled with the image and the live overlay uses mpv's ASS OSD command. Physical display rendering still needs operator verification.

Each theater can independently disable **Include audio files in autoplay**. This excludes known audio-file extensions from automatic selection across local/NAS sources, replicas and remote originals (including prefetch). Explicit play and queue requests remain unchanged. Audio autoplay is disabled by default for new theaters and existing configurations without an explicit preference.

The NAS/remote-original playback cache automatically evicts least-recently-used unprotected files when either its configured budget or the actual filesystem free-space reserve (1 GB) would be exceeded. It checks real free space after eviction, not the logical size of deleted files. Active playback and leased transfer files are excluded from eviction. The cache budget does not reserve disk space or override other filesystem users, and cache eviction never removes original media or replica repository contents.

Chat search (`!find`, `!play`, `!queue`) and the operator library browser share [Fuse.js](https://www.fusejs.io/) fuzzy title matching. Case, accents, spaces, punctuation and media filename extensions are normalized; exact titles take priority over approximate matches. No automatic YouTube fallback.

### Chat with multiple theaters

Start with `!help` (or `!theaterhelp` if another bot also answers it). `!theaters` / `!list` lists theaters in the current room, `!theaters all` lists the network, and `!now` shows what is playing in this room. The list uses short friendly names when unique. For example, `!play @cinema movie name` or `!queue @upstairs video`. An ambiguous command returns concrete alternatives with the original query included; full stable handles are only needed for duplicate names. The help and listing commands never require a theater selection.

Each mpv process has a distinct Wayland application ID and window title. The Overview shows the requested display and mpv's observed display names; a mismatch is visible rather than assumed successful. Wayland windowed placement remains compositor-controlled. Fullscreen output requests depend on compositor behavior.

### External-room playback requests

Every theater now has an external request policy: ask local viewers (default), allow, or disable. For an occupied destination, the theater owner sends a 30-second vote in the destination room; viewers respond with `!yes ID` or `!no ID`. A majority of votes cast by currently connected destination viewers is required, ties and no votes reject. A known empty roster accepts automatically; missing roster information does not. Known local theater/bot connections are excluded, but unknown spectators count conservatively because MRR does not expose a universal bot flag. Both rooms must permit playback at execution time. Local requests and read-only commands are unaffected. All installations must upgrade to enforce this behavior; older owners may still execute external commands immediately.
