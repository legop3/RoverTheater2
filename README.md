# RoverTheater2

Docker-based theater player for MultiRoombaRover. [Full plan](PLAN.md).

## Initial implementation

Local media indexing, persistent SQLite configuration and queue, independent mpv sessions, basic MRR chat controls, and an operator UI importing the actual pinned MRR CardFrame, theme and styles. Distributed storage, cross-instance discovery, IPFS, replication and public contributions are not implemented yet.

## Start on Linux

Clone the repository and run from the logged-in desktop session:

    bash scripts/setup.sh

Set RT_MEDIA_DIR in .env to the existing mounted media directory. Add further bind mounts under /media in Compose to combine storage locations. The default mount is read-only; mount SMB/NFS shares on the host for now.

Wayland:

    docker compose -f compose.yaml -f compose.wayland.yaml up -d

X11:

    docker compose -f compose.yaml -f compose.x11.yaml up -d

Headless:

    docker compose up -d

Add -f compose.gpu.yaml for Intel/AMD render device access after checking the detected device and group. For local builds, add -f compose.build.yaml and --build. Published images require a successful CI run. NVIDIA support is not packaged yet.

Open http://localhost:8080, configure storage, display name/index, audio device and MRR URL, then enable the theater and save. Playback starts disabled. With no MRR URL, local autoplay works; with MRR configured it waits for open/turns mode.

The management port binds to loopback by default. There is no operator login yet: use SSH tunneling or trusted local access, never expose it directly to the Internet. /status is read-only in the UI, but uses the same operator API; it is not a separately secured public endpoint.

## Chat

!play filename, !q filename, !skip, !now, !info, !help. Use distinct prefixes per theater for now. This milestone searches local filenames, not remote media. No viewer playback controls in the web UI. Direct URLs, YouTube, stream aliases, prefetch and cross-instance routing remain pending.

## Build and development

Node 22.13+, Git.

    npm install
    npm run upstream
    npm test
    npm run build

Set RT_DATA to a writable local directory, RT_HEADLESS=1 for headless development. The server serves dist on 8080. Upstream revision is pinned in upstream-revision.txt. The compatibility bridge provides local card settings and neutral MRR-only state; no copied CardFrame.

## Verification and limits

Physical playback, Wayland/X11 authorization, audio, GPU output selection and SELinux permissions require hardware verification. Do not disable SELinux or use blanket xhost/privileged access. Desktop session socket changes may require recreating the container.

Scan errors preserve previous database entries and mark the root unavailable. A host unmount appearing as a valid empty bind mount requires future mount identity handling. No shared replication or deletion runs yet.

Back up data/state.sqlite with the app stopped or a SQLite-aware backup. Original media is untouched. YAML migration, complete original feature parity, dependency lockfile and full integration testing are still pending.
