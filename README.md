# RoverTheater2

**Development policy:** This project is pre-release. No backwards compatibility, migration, import or preservation of prior application state is required. Use fresh application-owned state and cache locations for architectural cutovers. See [AGENTS.md](AGENTS.md) and the controlling [library overhaul plan](LIBRARY_OVERHAUL.md). The implementation details below describe the current build, not a promise to keep obsolete behavior. Actual attached library files are not disposable.

Docker-based theater player for MultiRoombaRover. [Full plan](PLAN.md).

## Implementation

Local media indexing, persistent SQLite configuration and queue, independent mpv sessions, basic MRR chat controls, and an operator UI importing the actual pinned MRR CardFrame, theme and styles. The integrated distributed storage network now passes the three-installation acceptance test, including on a Fedora desktop.

## Deploy

Paste [compose.yaml](compose.yaml) into your stack manager or save it as compose.yaml and run:

    docker compose up -d

There is no setup script, environment file, repository checkout, or Compose override required. Named volumes provide persistent configuration and an initially empty media directory. The container runs as UID/GID 1000 by default, without root.

Open http://localhost:8080. All application settings are in the web UI. For an existing library, open Storage and select This computer or a network share. Add writable locations and set their total usage and minimum free-space limits on the same page. Explicit Compose mounts remain optional. No host script is required.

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

Use a fresh application namespace for incompatible development changes; no previous application data or settings need migration or backup/restore support. Keep attached media directories separate from disposable application data. See [clean deployment](STORAGE_DEPLOYMENT.md). Physical display/audio and public-WAN operation require deployment verification.

## Single-computer storage acceptance

Run `python3 lab/storage/run.py` from this checkout to test isolated real Kubo storage pressure, transfer coordination and the existing three-installation network without touching your deployment. See [storage test instructions](lab/storage/README.md).

## Distributed storage feasibility lab

The historical [isolated IPFS experiment](lab/ipfs/README.md) predates the production storage network. The production acceptance runner is `python3 lab/storage/run.py`.

## Distributed storage

Enable shared storage under Library. The default writable location uses the data volume. Add further writable locations on Storage. Each location has a combined media budget and minimum free space for verified network copies and retained contributions. Original folders remain read-only. The bandwidth helper enforces the installation-wide egress cap; application and native file clients run without mount privileges.

Discovery uses the MRR inter-instance directory and hidden spectator announcements, not public IPFS bootstrap. Each repository advertises its peer ID and reachable/relayed addresses; a reachable installation can offer relay service without a per-circuit byte cap. The configured installation-wide rate still applies. Optional public hostname and TCP/UDP port forwarding 4001–4008 help where automatic mapping is unavailable. At least one reachable peer is required when direct NAT traversal cannot work. The Kubo APIs and gateways remain loopback only. No accounts or peer pairing are required. Shared media/catalogs are readable by participating peers; only share material you intend to distribute. This is an open network, not authenticated or private storage.

The integrated application uses pinned Kubo plus the tested explicit-reservation approach. It has persistent content inventory, per-location pins, peer catalog exchange, deterministic replication targets, verified downloads and shared-media playback. The integrated real-world networking, repair behavior, aggregate relay cap, multi-mount failure behavior and hole punching are not yet independently validated. Catalog snapshots are bounded to 16 MiB per repository and peer scanning is bounded; large libraries and churn need stress testing. Replication is application-managed instead of relying on Cluster's unproven NAT RPC path. The separate contribution endpoint is described below. No existing local files are deleted.

The build workflow also runs the actual application in three isolated home networks, with a local MRR chat fixture, real relay traffic, two repository mounts on one installation, automatic placement, and restart/origin-loss checks. Image publication is gated on this integrated acceptance test. A failed test is not considered a production-ready release. The helper requires NET_ADMIN and DAC_OVERRIDE to manage qdiscs and update the shared volume as root; it has no other added capabilities. The supplied single-interface Compose topology is required for the current aggregate limiter; additional non-loopback interfaces cause shaping acknowledgement to be withheld.

## Run the entire network test on your own computer

On Linux with Docker Engine, Docker Compose v2, Git and Python 3 installed:

    git clone https://github.com/legop3/RoverTheater2.git
    cd RoverTheater2
    python3 lab/integrated/run.py

The runner pulls the latest successfully published image (use a matching checkout and image tag when reproducing a historical build), builds only a small router/helper image, and starts three isolated simulated home networks and a local MRR chat fixture. It generates its own data, enables the actual application through its configuration API, verifies automatic discovery/replication through a relay, placement on a second storage mount, byte integrity and replica survival after stopping the origin and restarting the destination. No public MRR connection, port forwarding, media library, display or manual configuration is required. The lab generates a real playable video, exercises a library with 2,049 source entries, decodes the receiving copy with mpv (null display/audio) before and after restart, and checks the source bytes remain unchanged. It does not verify real ISP reachability or physical display/audio output. It saves `integrated-lab-report.json` and `integrated-lab-report-docker.log` and automatically removes only its uniquely named disposable project and volumes. Use `--keep` for inspection, or `--image IMAGE` to test a different build. Docker must permit NET_ADMIN for isolated router/shaper containers. The fixed virtual subnets must not overlap existing Docker networks; stop other copies of this lab before running. Fedora SELinux bind mounts are labeled with the shared `:z` option for the fixture and router script.

## Theater operation and contributions

The new command interface is library-first. Use `!find <title>` to search across local files, remote originals, replicas and streams; `!queue [title]` to inspect or add to the queue; `!pause` and `!resume` to control current playback. `!youtube <search>` explicitly searches YouTube; a missing library title no longer silently plays unrelated online media. Old commands remain compatibility aliases: `!play` / `!p` / `!tfind`, `!q`, `!yt` / `!youtube`, `!streams` / `!ls`, `!skip` / `!tskip` / `!tsk` / `!s`, `!now`, `!info`, `!help` / `!h`, and `!contribute`. Use each theater's configured prefix. Stream aliases are initialized from the original TheaterPlayer and editable in Configuration. Requests are persisted as source descriptors (including CIDs), and queued shared media can prefetch during playback. Immediate play replaces pending immediate requests, not the explicit queue. The current request is removed when playback actually starts. The player stops in restricted MRR modes and resumes after mode recovery. Autoplay uses a persistent per-theater shuffle cycle across all available local and shared media. Titles are counted only when playback actually starts; newly available media joins the current cycle, and duplicate copies with a common content ID or matching filename and size count once. Other theaters' current and reserved titles are avoided when possible. Shuffle returns to independent autoplay without partitioning the library. yt-dlp is packaged in the image; external extractor compatibility is not guaranteed. Arbitrary viewer HTTP(S) URLs require explicit opt-in because arbitrary URLs and redirects may target internal network services; use only with trusted viewers and isolated network access. Configured stream aliases are operator-trusted. Public YouTube URLs and searches are enabled by default.

Public contributions are disabled by default. The separate upload listener on port 8081 serves only an upload page, limits endpoint and upload endpoint, never operator configuration. For Internet access expose ONLY 8081 through an HTTPS reverse proxy, configure its upload body size and timeout, and enter its public HTTPS URL in Configuration. Keep 8080 private. Users use `!contribute` in MRR chat and upload directly using a browser. The upload page uses the same pinned upstream MRR CardFrame and theme assets as the operator UI. The individual file-size limit can be disabled; the destination's shared budget, free-space reserve, timeout, one-at-a-time guard and approval remain. Files are accepted one at a time, and remain quarantined until an operator approves them in Contributions. Approval probes media format and adds the file to local playback and shared replication when networking is enabled; rejection removes pending bytes. No accounts or external upload service. There is no remote review or content preview yet. Operator approval is a trust decision, not a malware or copyright detector. Approved originals remain stored even after replication and are never automatically evicted. Storage limits are admission limits, not hard filesystem quotas. Upload endpoint rate limiting beyond one active upload should be configured at the proxy for hostile public traffic.

The [storage acceptance report](STORAGE_PHASE_SEVEN.md) links the current engineering evidence and remaining operational checks. Real-WAN operation and multiple physical displays still require deployment verification.

The overview displays measured upload/download rates for the installation network interface (all egress, not merely media). Contribution review includes a private attachment download for inspection. The build also exercises real mpv with null display/audio, a local Socket.IO spectator fixture, and an actual generated video upload/approval, without needing a physical display or an external service. Physical playback and Internet extractors still need live verification.

## Multiple theaters and MRR instances

An installation owns storage, bandwidth and one or more independently configured theater players. Each player has a persistent ID, display/audio output, queue, nickname and home MRR URL. Enable as many players as needed; the same MRR URL, name and command prefix are permitted on the same or different installations. All combinations use the same theater directory, even with shared storage disabled. No central theater coordinator or MRR changes.

- `!theaters` lists theaters in the current MRR room; `!theaters all` lists known theaters across instances.
- `!play @ADDRESS title`, `!q @ADDRESS title`, `!skip @ADDRESS`, `!now @ADDRESS`, `!yt @ADDRESS search`, `!info @ADDRESS`, `!streams @ADDRESS`, `!contribute @ADDRESS` select a theater. Playback transport and queue commands address its group if synchronized. Prefer its friendly name, or copy the full handle from the chat list or management UI. Its 16-character identity suffix remains stable across renames/restarts; the suffix alone is also accepted. A unique friendly slug works when unambiguous.
- Unqualified commands and custom legacy prefixes select a single matching theater in the current MRR room; collisions prompt for an explicit address instead of intentionally broadcasting playback to multiple theaters. After connection, shorthand and friendly-name targeting have an 18-second discovery grace period. Membership is eventually consistent, so use a full address for deterministic targeting during joins, disconnects or partitions.
- Each installation listens to the existing MRR instance directory and its explicitly configured rooms, announces its theaters via hidden chat, and handles only commands addressed to players it owns. Cross-instance requests work through an MRR room both installations can observe; no arbitrary remote connection URLs are accepted from announcements. Cross-instance playback requests respect both rooms’ modes and the destination theater's approval policy. Initial command replies appear in the originating room; later playback notifications appear in the theater's home room. A deterministic best-effort leader replies to directory requests, so converged installations do not all flood chat. Offline advertisements expire after 90 seconds. Hidden chat is not authenticated, and the directory is not a security boundary. Playback groups coordinate only within one MRR room; ordinary chat is not bridged.

For long lists use `!theaters 2` or `!theaters all 2` for the next page. The operator Overview shows the full directory and copyable addresses, including remote theaters. These commands work without enabling IPFS storage. Exact stable addresses are the safe choice when multiple players join or leave at the same time; a disconnected or partitioned directory cannot guarantee that shorthand names are globally unique.

## Easier configuration and network media

Use Theaters to select a display, audio device and MRR instance. Storage handles media folders and writable locations, whether local or network-based. The unprivileged discovery service uses IPv4 WS-Discovery and DNS-SD; unadvertised servers can be entered manually. Source credentials stay in the private installation database. Originals are never changed. Scan failures are retried. Real LAN discovery and physical hardware depend on the deployment.

## Unified library and daily operation

Home shows setup and status. Storage manages original folders and writable locations. Library joins or leaves the shared network and browses media and streams. Settings controls network and playback behavior.

Original media is advertised through the unified library, even before the owner imports it. Playback of a peer original streams it once through the private Kubo libp2p source transport into the receiver's managed content store, computes its canonical UnixFS CID and SHA-256, and makes the verified copy available for playback and further replication. Native destinations write a single private object and derive the CID from verified readback, rather than storing a second Kubo database on the NAS. Attached originals are read directly, including native shares; no full-file playback cache is created. All supported replica transfers use the same leased source transport and verify the CID and checksum. Unleased Bitswap serving and gateway remote fetching are disabled; the store remains IPFS content-addressed and there is no second distribution network. The receiver needs enough allocation for the media plus repository overhead. The owner checks source sharing and version; already distributed copies cannot be recalled by turning off a source. The operator does not need to import a library first. Catalogs are bounded at 16 MiB, and each origin serves up to four simultaneous source transfers under its aggregate upload limit.

Public stream aliases are advertised in the same catalog (no credentials, query strings, literal IP addresses or local hostname suffixes). Other installations discover them automatically while joined. Identical URLs are deduplicated and name collisions get an installation suffix. Operators must explicitly allow playback of other installations' URLs: DNS and redirects can still reach private services, so this is a trust setting, not an SSRF sandbox. Existing locally configured aliases remain usable. Remote streams are not relayed or transcoded by their contributor.

### Automatic internet connectivity

Joining the shared library requests short-lived TCP and UDP mappings for active peer ports (4001–4008) through the existing host-network LAN discovery helper. UPnP and NAT-PMP are tried using the host's default IPv4 route. The helper only reads a bounded local status endpoint on the standard management port and writes its result to the existing discovery volume; it does not read NAS credentials, require administrator credentials, or contact a public IP lookup service. Existing manual UPnP rules for other devices are not overwritten. Only the peer transport is mapped, never the operator API or contribution server. Leases expire when sharing stops; routers may implement leases differently. Public IPv4 directly on the host is also detected. The application advertises fresh public endpoints, tries known direct addresses and automatically reserves peer relays. The Library shows actual connected installations separately from discovered ones. The operator can opt out of automatic mappings or use a manual public-address override in advanced settings. No Compose edits are required on existing standard installations. If UPnP/NAT-PMP is unavailable or an ISP uses CGNAT, a reachable peer can relay traffic; if every installation is unreachable, one must become reachable (manual forwarding, a publicly reachable installation, or an ISP-provided public address). No outside relay is introduced. Real router and ISP compatibility must still be validated; a successful mapping is not an external reachability test.

Direct inbound connectivity is recommended for every participating installation, even if relay connectivity is already working. Peers periodically test public IPv4 endpoints using fresh authenticated libp2p connections with independent identities, without reusing existing connections or coordinating hole punching. The Library distinguishes network membership from verified incoming TCP/QUIC connectivity per active port. Evidence expires after five minutes and is bound to the currently advertised address; no peer available to test means unverified, not necessarily blocked. Manual forwarding of TCP and UDP 4001–4008 to the theater host is recommended when automatic mapping does not establish reachability; configure a public IP or DNS override only if no public endpoint is detected. Keep the operator and contribution ports private. These probes demonstrate connectivity from participating peers, not universal reachability across all ISPs. The isolated network test now requires both transports to be independently verified on the forwarded node.

## Product direction: a network-first theater

The original TheaterPlayer is a reference, not a compatibility target. The canonical chat interface is defined centrally, with old aliases accepted only for convenience. Search ranks titles across sources rather than selecting the first source type that happens to match. Playback controls and queue inspection use the same cross-instance target routing and room-mode policy. Autoplay includes remote originals even when local media is present. Further work should center on predictable queue and scheduling policy, clear user feedback and efficient preparation/playback across the shared library, not on recreating legacy commands. No viewer playback controls are added to the management UI.

### Current operator setup

1. Start the supplied Compose stack; log into the desktop if physical playback is wanted.
2. Open localhost:8080, configure name, MRR URL, display/audio and enable the theater, then save.
3. In Storage add media folders and writable locations, then join the shared library on Library and choose what to publish.
4. Allow automatic peer port mapping; manually forward TCP/UDP 4001–4008 to the host if needed. If the app cannot discover a public address, enter the address override. Peer discovery and relay selection are automatic.
5. Optional: expose only port 8081 via a public HTTPS reverse proxy, set its public URL, enable contributions and choose limits. Configure the reverse proxy upload body size and timeout independently of the app limits. Approve submissions in the operator UI. Never expose port 8080 publicly.

No separate IPFS setup, accounts, external media service or peer configuration is required. Native network storage uses unprivileged clients rather than host mounts. Remote stream playback is opt-in.

### Playback status screen

The player automatically shows a single operational screen while idle, preparing, opening, buffering or waiting for synchronized playback. It displays the selected media, actual preparation stage, measured transfer bytes and average rate when available, elapsed time, stream buffering information when reported by mpv, and readiness of the selected theaters. The black, high-contrast display uses saturated operation colors, a preparation pipeline, measured rolling transfer and stream-buffer graphs, individual theater readiness, and the upcoming queue. Remote theater progress follows the existing room-report cadence; missing reports are shown as unknown. Unknown totals are never represented as percentages. No appearance settings or timed breaks remain. Old configuration compatibility is not a requirement. MRR mode restrictions still apply. Physical rendering requires verification on a theater display.

### Chat with multiple theaters

Start with `!help` (or `!theaterhelp` if another bot also answers it). `!theaters` / `!list` lists theaters in the current room, `!theaters all` lists the network, and `!now` shows what is playing in this room. The list uses short friendly names when unique. For example, `!play @cinema movie name` or `!queue @upstairs video`. An ambiguous command returns concrete alternatives with the original query included; full stable handles are only needed for duplicate names. The help and listing commands never require a theater selection.

Each mpv process has a distinct Wayland application ID and window title. The Overview shows the requested display and mpv's observed display names; a mismatch is visible rather than assumed successful. Wayland windowed placement remains compositor-controlled. Fullscreen output requests depend on compositor behavior.

### External-room playback requests

Every theater now has an external request policy: ask local viewers (default), allow, or disable. For an occupied destination, the theater owner sends a 30-second vote in the destination room; viewers respond with `!yes ID` or `!no ID`. A majority of votes cast by currently connected destination viewers is required, ties and no votes reject. A known empty roster accepts automatically; missing roster information does not. Known local theater/bot connections are excluded, but unknown spectators count conservatively because MRR does not expose a universal bot flag. Both rooms must permit playback at execution time. Local requests and read-only commands are unaffected. All installations must upgrade to enforce this behavior; older owners may still execute external commands immediately.

### Synchronized playback within an MRR instance

The same MRR room is a cooperative venue, even when its players are hosted on different computers. `!play @all title` creates a temporary synchronized group of every enabled theater in that room. `!play @first,second title` selects a subset. Every participating owner prepares the media, checks that the complete bytes have the same SHA-256 fingerprint, and loads a paused, finite, seekable file. The room coordinator waits for all players, schedules a common start using the MRR server's chat clock, and periodically corrects drift against the leader's media position. Live streams and arbitrary URLs are not supported for synchronized playback. There is no frame-lock guarantee; buffering, clock estimation, compositor/audio delays and network partitions can affect sync. Missing peers or preparation failures cancel the group instead of silently starting different files.

`!queue @all title` adds to an existing group (or creates one if none exists), `!queue @all` lists it, and pause/resume/seek/skip affect the group together. Targeting one group member with pause, resume, seek, skip or queue also affects its group. `!play @name title` detaches that player; `!shuffle @all` returns the room to independent autoplay, preferring distinct titles while preserving previously queued individual requests. Independent persistent queues remain separate; synchronized groups and group queues are temporary and do not survive an application restart. When a synchronized queue finishes, players return to their individual queue/autoplay policy. External requests for grouped players are rejected until a local viewer splits them. `!play @rover.example/theater-name title` targets another MRR room and follows destination approval. `@all` always means the current room, never the global network. All participating installations need the new version.

### Natural chat commands

`!help` gives a short introduction. Use `!help playback`, `!help groups`, `!help remote`, or `!help play` for details. No @ sign is required: `!play wall-e on Theater 1`, `!queue wall-e on Theater 2`, `!skip Theater 1`, `!play wall-e on all theaters`, `!play wall-e on Theater 1 and Theater 2`, and `!shuffle all theaters` work with the same routing and approval policies. Names are case-insensitive and support unique fragments, abbreviations and minor typos using Fuse.js. Close matches prompt you to choose; names are never assigned from list order. Use `!play wall-e on Cinema at rover.example` for another instance. Quote a media title if it could be mistaken for a destination, such as `!play "Life on Mars"`. Existing @ selectors still work.

### Optional command prefixes

The per-theater Require command prefix option defaults to off, including existing configurations. Full-word playback requests such as `play wall-e on Rooftop Cinema`, `queue movie`, `pause Rooftop Cinema` and `shuffle all theaters` can omit `!`. Play, queue and YouTube requests need a media argument; transport commands without `!` need a recognized destination. Help, listings, now, search, info, uploads, votes and short command aliases still require a prefix. A bare group command requires every selected theater to permit prefix-free commands; it never silently drops strict theaters. Untargeted requests require a prefix in mixed-policy rooms. Explicit prefixed commands and remote approval behavior are unchanged. Older installations advertise no prefix-free capability and must be upgraded to participate in bare group commands.

Help examples adapt to each theater's prefix policy. In the default mode, `!help` teaches plain-language playback commands directly. Prefix-required theaters retain `!` in their examples, and mixed-policy groups show a prefixed group command. Single-screen rooms omit unnecessary screen selection.

### Operator storage settings

The Storage page combines read-only media sources with writable locations. One budget per location covers all managed media.

Synchronized playback accepts YouTube searches, YouTube video links, approved stream aliases and operator-enabled direct URLs as well as library files. The group leader resolves YouTube to one canonical video ID before screens open it. Seekable media uses the common readiness barrier and drift correction; genuinely non-seekable live streams start together but cannot be position-synchronized. External URL trust and YouTube settings are enforced by every installation. URL identity is not a byte hash; finite durations must agree before a group starts.

YouTube support uses a pinned upstream yt-dlp release with its matching JavaScript challenge solver and the container's Node runtime. Both individual and synchronized playback share that executable. Group searches resolve a video ID from the search listing rather than extracting playback formats twice. Public YouTube availability can still change independently of RoverTheater2.

### YouTube runtime maintenance

The bundled official Unix yt-dlp binary includes its matching EJS solver. The theater checks the official nightly channel at startup and every six hours, even when playback is healthy. The upstream updater runs on a staged copy, validates its executable before atomic activation, keeps the preceding version, and retries failed checks after 30 minutes. The data volume retains updates across recreation; the read-only desktop worker and the backend use the same wrapper. No extra service or operator configuration is required. Settings shows the active version and update status. YouTube itself remains an external dependency.

Storage coordinates media transfer reservations by filesystem, applies the highest configured free-space reserve on a shared volume, and reports the same usage and limits on Home, Library and Storage. Explicit playback can preempt speculative transfers. Ordinary verified copies are disposable even if the original is offline; active readers, original files, retained contributions and unknown-provenance copies are protected. Reclamation measures actual reclaimed capacity before admitting the next write. Limits are ceilings, not guaranteed allocations.

The production Compose acceptance test checks the extractor in both theater and desktop containers. A separate external smoke test attempts the real nightly update, search and mpv playback; its result is reported independently of deterministic release acceptance because YouTube may block hosted CI IPs. The storage tests also exercise original-backed reclamation and active-media protection.

### Native media source connections

Native file services use the same storage interface for read-only media and writable destinations. SMB, WebDAV, SFTP, FTP, implicit FTPS and S3 use rclone; NFSv3/v4 use an unprivileged libnfs client. SFTP requires a trusted server host key.

### Unified writable storage

Each writable location has one byte budget and one minimum free-space reserve. Placement, concurrent reservations and automatic replica reclamation are automatic. MB, GB and TB inputs accept decimals.

Native writable locations use whole-file immutable objects with streamed writes, readback SHA-256 verification and private HTTP range reads. The existing peer source transport exchanges verified replicas with native and Kubo-backed stores; local control repositories retain metadata rather than native media blocks. Services that cannot report physical free space require a zero free-space reserve and an explicit maximum usage limit.

The native writable storage browser tests a small write/read/delete before adding a network location. If a service cannot report free space, a zero physical reserve is required; its configured byte limit is still enforced. The Samba acceptance fixture now exercises real native writable caching, range playback reads, upload and approval.

### Local computer storage

The standard Linux Compose stack includes a filesystem-only worker running as UID/GID 1000. It has a host-root bind mount with inward mount propagation, no network, no added capabilities and a private Unix socket. The main application and desktop player never mount the host root. Storage > Add folder/location > This computer browses ordinary folders and available mounted drives using the account's actual access permissions. System and hidden directories, symbolic links and special files are excluded. Select folders explicitly; nothing on the host is automatically shared. Local originals play directly through a private range endpoint without a full-file cache. Writable locations use private managed directories and the same storage budgets as network locations. A missing drive is rejected rather than writing to its former mount point. Existing explicit /media mounts remain available. The worker is unlabeled on SELinux systems to avoid relabeling the host; this and the root bind mount are an intentional trust decision, not a guarantee against arbitrary code execution in that worker. Use a dedicated ordinary account where possible. Installations with other UID/GID ownership or restricted filesystems may need permissions adjusted. New mount visibility depends on host mount propagation.

The worker prevents write operations outside the managed object namespace, rejects symbolic links and uses exclusive file creation followed by checksum verification and database publication. Host files do not require special rename or hard-link support. The main application retains permission to call the worker and is still part of the security boundary; its management port must remain private.

Interrupted native transfers are recorded before writing and recovered on the matching storage location after the transfer is no longer active. Unknown complete files are retained rather than guessed to be disposable. Local staging files are recovered on first use of each location. Local managed directories use the filesystem's existing permissions, including fixed directory modes on NTFS and exFAT mounts. RoverTheater requests private permissions when creating directories but does not require the filesystem to honor them. On shared writable filesystems other local users may access or alter stored files; this does not grant RoverTheater permission to overwrite originals or follow symlinks.

Managed acquisition retries a different eligible location after a destination failure. Physical pressure may reclaim unleased ordinary replicas from sibling folders on the same measured volume. A folder's logical usage limit remains independent. Unreplayable public uploads return a failure rather than silently losing data. Storage totals cover enabled, available locations; remote services that do not expose a shared physical identity cannot be deduplicated beyond their connection/volume descriptor.

### Storage protocol update

The current unified acquisition path uses storage protocol v4. Update participants together; no mixed-version support or migration is required. Use a clean deployment and fresh dedicated cache namespaces for incompatible changes; do not import old application state. See [deployment instructions](STORAGE_DEPLOYMENT.md). The new library/cache overhaul supersedes retired-cache and protected-contribution behavior.

### Approved contribution destination (current pre-overhaul behavior)

In Settings > Public media contributions, choose **Approved contributions go to**. The default is Protected managed storage. Choose an enabled attached host folder, an explicitly writable mounted `/media` folder, or a native NFS folder that supports a directory mount and atomic no-replace hard links. The standard Compose `/media` volume is deliberately read-only; use the existing This computer browser to attach a host folder if you want to receive contributions there. SMB, WebDAV, SFTP, FTP and S3 native sources are not offered as publication destinations; a host-mounted share can be selected if the filesystem supports atomic no-replace publication. No change is required to read or use those shares as managed storage.

Uploads remain quarantined until approved. Approval verifies playable media, reserves destination disk capacity, writes and verifies a hidden staging file, then publishes an ordinary media filename without replacing existing files. A collision gets a unique suffix. The completed original is indexed by the existing media-folder scanner and follows that folder's sharing settings. The quarantine is removed only after verified publication and database commit; an unavailable, full, read-only or changed destination leaves the upload pending, with an error on Contributions. Interrupted publication is recovered from its journal, and a verified completed publication is never duplicated. Existing originals are not modified or deleted. Published originals count against real disk space, not managed-media quota. A locally verified permanent original allows a matching managed contribution replica to be reclaimed; remote provenance claims alone do not authorize eviction of an irreplaceable contribution.

### Progressive playback experiment

Phase 5 measured the actual Kubo gateway and mpv with isolated throttled peers. Early playback and seeking worked, but generic fetching/serving bypassed storage and source-lease policy, so progressive remote playback is not enabled. See the [measured decision report](STORAGE_PHASE_FIVE.md). Production continues to prepare verified complete files for remote requests; attached originals and committed native objects remain directly seekable. To reproduce the experiment with a locally built image, run `docker run --rm --network none -e RT2_DISPOSABLE_PROGRESSIVE_TEST=1 -v "$PWD/test/progressive-runtime.mjs:/app/test/progressive-runtime.mjs:ro" rovertheater2:test node /app/test/progressive-runtime.mjs` from the repository. It requires an empty disposable container and does not touch theater storage. CI publishes the `progressive-playback-report` artifact and runs the existing full integration suite. Do not enable the lab-only Kubo fetching/serving flags on real installations.

### Managed storage status

Home, Library and Storage use one backend snapshot of managed usage, configured allocation, reservations, current admission headroom and estimated protected/reclaimable media. The Storage page shows per-location measurements and physical volumes once, including the strictest reserve on shared drives. Reclaimable estimates are verified logical payload sizes capped by measured usage; shared IPFS blocks, staging and repository overhead can reduce the actual recovered bytes. Contribution copies whose permanent original needs re-verification remain protected in the estimate. Actual space is measured after reclamation. Unavailable locations are excluded from available capacity, and services without physical measurements are labelled. Storage activity reports playback, queued, autoplay, prefetch and background transfers, consumer count, destination, progress and the last allocation failure. Library has a Stored network copies filter; the old private CID-only catalog endpoint is removed. Attached originals remain outside managed allocation and no new settings or services are needed.
