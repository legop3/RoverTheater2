# RoverTheater2

RoverTheater2 plays media on theater screens when viewers ask for it in MultiRoombaRover (MRR) chat. Each installation is one Compose stack on one computer and can run several theaters. The shared folders of every installation appear as one library, wherever the bytes live.

[PLAN.md](PLAN.md) records the product definition and architecture.

## Install

On a Linux Docker host, paste [compose.yaml](compose.yaml) into a stack manager or run in a cloned repo folder:

```sh
docker compose up
```

Open the operator interface at `http://localhost:8080`, or from another computer on the LAN at `http://<theater-ip>:8080`. The stack has six containers, each separated for privilege reasons:

| Container | Role |
|---|---|
| `theater` | Operator UI, public page, library, chat, distributed cache |
| `desktop` | Runs mpv in your desktop session |
| `mounts` | The only process that mounts: host folders, NFS, SMB, WebDAV, SFTP and FTP libraries and the cache location |
| `bandwidth` | Enforces the upload limit |
| `lan-discovery` | Finds NAS devices on the LAN |
| `updater` | Watchtower: updates this stack when the theater asks |

The desktop worker uses the Wayland session and PulseAudio or PipeWire-Pulse of UID 1000 by default. For X11 or another account, change the display and socket mappings in the Compose file. An installation without a screen can still share libraries and cache storage.

Video is decoded and drawn on an Intel or AMD GPU when the host has one; the Compose file passes `/dev/dri` to the desktop worker, and the logged-in user's access to it is enough. NVIDIA's proprietary driver is not supported, so those machines and machines without a GPU play on the CPU. The theater's card in the operator UI shows `Decoding: GPU (...)` or `Decoding: CPU` while a video plays.

### Security

1. Port 8080 has no login and is open to the LAN: anyone on the network has full operator control. Never forward it or put it behind a reverse proxy. On an untrusted network, change its Compose mapping to `127.0.0.1:8080:8080` and use an SSH tunnel.
2. Port 8081 serves the public page and is open to the LAN. To accept contributions from outside your LAN, forward it, or put it behind a reverse proxy if you want HTTPS.
3. The desktop worker can act in the selected desktop session, the mounts worker runs as root with the right to mount and can reach every host file, and the updater controls Docker. Use a trusted image and a dedicated computer. On SELinux hosts the theater, desktop, mounts and updater containers run without SELinux labels so they can reach mounted libraries, the desktop and Docker.

## Operator interface

The interface has five pages.

1. **Home:** status of this installation, including the YouTube support (yt-dlp) version and its last update check.
2. **Theaters:** add theaters, then pick each one's MRR room, screen and audio device from the detected lists. Each theater has two mode lists: the MRR modes that accept viewer requests, and the modes where autoplay may run. Both default to Open and Turns. Playback preferences are here too.
3. **Library:** the library tree and everything in it. See below.
4. **Network:** join the shared library, set the upload limit and assign cache storage.
5. **Activity:** all long-running work, including moves, transfers, deletes, upload review, replay capture and cache transfers. Each job shows progress and a failure reason, with **Retry**, **Cancel**, **Discard** or **Restore** where they apply.

`/status` (the **Status page** link) is for a screen that stays on. It shows the whole theater network, not only this installation: every theater in each connected MRR room with what it plays, its progress and its sync group, every installation and when it was last heard from, and problems anywhere. Every installation shows nearly the same page.

## Library

### Attach libraries

Under **Library → Attached libraries**, attach a folder on this computer, a container folder, an SMB or NFS share, or WebDAV, SFTP or FTP storage. NAS devices on the LAN are listed automatically. Choose where each library is mounted in the tree. Libraries mounted at the same place appear as one folder. Libraries start read-only. Make one writable to allow folder creation, moves, renames, deletes and uploads into it. Folders on this computer, container folders, SMB and NFS can be writable; WebDAV, SFTP and FTP stay read-only, because none of them can add a file without risking replacing one.

Scans, startup and cache pressure never modify attached originals. Only operator actions change them.

### Organize

**Library → Folders** shows the tree.

1. Create folders, move or rename files and folders, and move files between writable libraries.
2. Batch rename: select files (or **Select files on this page**), edit names or add a prefix, check the preview, then apply. A conflict leaves that file unchanged.
3. **Delete** asks for the full path and moves the item into private trash on the same storage. Restore it from **Activity**. Restore needs the original parent folder and a free name.
4. A move between libraries copies the file, verifies the copy, then moves the source to trash. If it fails, **Retry** in Activity resumes from the last checkpoint. **Discard** removes only the unfinished copy and keeps the original.

**Library → Search** searches the whole library across installations, sorts by name or size, and previews files. **Find duplicates** groups files with identical content. It never deletes anything.

### Folder settings

Select a folder in the tree to edit its settings. Subfolders inherit each setting unless they set their own, and the panel shows inherited values.

| Setting | Effect |
|---|---|
| Shared with peers | Other installations see and play these files. On by default. |
| Listed publicly | The public page lists these paths and file sizes. |
| Public download | The public page offers downloads. Needs the bandwidth worker. |
| Contributions | Contributors may upload here, optionally proposing subfolders. |
| Replays | Destination for captured replays. One folder only. |

A contribution folder or the replay folder needs exactly one writable library at or above it.

### Review contributions

Pending uploads appear in the folder they were sent to. Preview them, change their paths, group them in a folder, and approve or reject them singly or in batches. **Compare pending files with libraries** flags uploads whose bytes already exist. A name collision leaves the file pending. Pending files are invisible to peers, the public page and playback until approved.

### Streams

A stream is a small `.m3u` file in the library that names one link. In **Library → Folders**, paste a link under **Add stream** and optionally name it. The theater opens the link once to check it, then writes `<name>.m3u` into the current folder, which needs a writable library. From then on it is an ordinary file: it is searched, shared, listed and moved like any other, and `play <name>` opens its link. Autoplay never picks a stream file. Contributors can add streams on the public page; they arrive as pending files for review.

## Public page

Port 8081 serves the public page. It shows your library tree with the same folder, file and search views as the operator interface, limited to folders marked **Listed publicly** and folders that accept contributions. Downloads appear where **Public download** is on. Visitors open a folder that accepts uploads and add files, whole folders where subfolders are allowed, or a stream link. Uploads survive a pause, a reload or a dropped connection: reselect the same files in the same tab and the upload continues after checking what already arrived. Viewers can type `contribute` in chat to get the link.

## Shared library and cache

On **Network**, join the shared library and give the installation a name. Shared folders from every joined installation merge into one library. Choose the cache location, its size allocation and the free space to keep on its drive. The cache keeps verified copies of shared titles so they stay playable when their owner is offline. Cache copies are disposable; keep permanent media in attached libraries.

One upload limit covers everything the installation sends. Installations find each other through MRR rooms and connect on the LAN. To connect installations on different LANs, at least one of each pair needs an open port: forward a TCP and UDP port on its router to port 4001 on the computer, and enter the router's public address or hostname (with `:port` if it is not 4001) under **Public address**. There is no UPnP, relay or hole punching. Two installations that cannot connect show as a problem on Home and on the status page.

## Chat

Viewers talk to theaters in MRR chat with no prefix. A message counts only if the whole message is a command, so ordinary chat is ignored. Every action is announced with who asked for it.

| Natural | Short | Action |
|---|---|---|
| `play <title or link>` | `p` | Play now |
| `queue <title or link>` | `q` | Add to queue |
| `queue` | `q` | Show queue |
| `play folder <folder>` | `pf` | Shuffle a folder and play |
| `queue folders <a> and <b>` | `qf` | Shuffle folders into the queue |
| `skip` | `s` | Skip |
| `pause` / `resume` | `pa` / `r` | Pause or resume |
| `seek <mm:ss>` | `sk` | Jump to a position |
| `shuffle` | `sh` | Random autoplay; splits a theater out of a group |
| `now playing` | `n` | Current item |
| `find <text>` | `f` | Search without playing |
| | `yt <search or link>` | Play from YouTube, skipping the library |
| `streams` | `st` | List stream files |
| `theaters`, `theaters all` | `th` | Theaters in this room, or everywhere |
| `contribute` | | Where to upload |
| `yes <id>`, `no <id>` | | Vote on a request from another room |
| `help`, `help <command>` | `h` | Help |

**Targeting:** `play ocean on bravo`, `bravo play ocean` and `br p ocean` do the same thing. Any prefix of a theater name that is unique in the room works. `on all` plays in sync on every theater in the room, and lists work too: `play ocean on bravo and charlie`. A theater in another room is `cinema at host` or `host/cinema`, and that room votes on the request. A folder can name its instance: `pf catboy/replays`.

`play` and `queue` also take any http(s) link that mpv can open, including sites yt-dlp supports. When several titles match equally well, the theater asks which one. When nothing in the library matches, `play` and `queue` use the top YouTube result and say so. With YouTube support off, the theater stays silent unless a theater was named. With nothing queued and autoplay allowed in the current mode, a theater plays a uniformly random reachable file from the whole library. Audio-only files show a visualizer. Between items, the status screen shows theaters, queue, preparation stages and transfer rates.

A theater queue holds 200 files. A synchronized group selection holds 100.

## Replays

Mark one folder as the replay folder. When MRR reports a finished replay in a room one of your theaters uses, it is saved to `<replay folder>/<room>/<UTC date>/`. MRR must let the installation's spectator connection receive replay media. Failed captures retry after outages and restarts and appear in Activity. An interrupted download restarts from the source, so recovery depends on the replay still being hosted.

## Build and test

Use Node.js 22.13 or later. Tests also need Linux, Python 3, FFmpeg and ffprobe. The frontend uses components from the upstream revision in [upstream-revision.txt](upstream-revision.txt).

```sh
npm install
npm test
npm run upstream && npm run build
```

Compose uses the published image. To test the working checkout in Docker, run the labs on a Linux machine with Docker Compose v2:

```sh
python3 lab/run.py
```

It builds the checkout into a temporary image and runs these stages: unit tests and the build; one installation with real mpv (playback, sync groups, uploads, full disk, large libraries); each storage adapter; the browser lab; the household lab; Compose persistence and self-update. Results go to `operational-test-results/<run>/summary.md`, with a log per stage and a `summary.json` naming the commit, worktree fingerprint and image. If files change during the run, the result is "source-changed" instead of a pass. To stop, press Ctrl-C once and wait for cleanup.

The household lab (`lab/households/run.py`, also runnable alone) starts two real MRR servers from `ghcr.io/legop3/multiroombarover:latest`, each listing the other in its inter-instance directory. Household A has two installations on one LAN behind a router that forwards one peer port; household B has one installation behind a router that forwards nothing. A viewer in each room chats, opens the room as its administrator and votes, and the lab checks each row of the households table in PLAN.md 1.1.

Options:

| Option | Effect |
|---|---|
| `--quick` | Only the build, unit, playback, sync, household and Compose stages |
| `--desktop` | Show the household lab's three theaters as mpv windows on this desktop |
| `--hold N` | Keep the household lab running N seconds after its checks, to watch it |
| `--live-youtube` | Also contact YouTube and play a short clip. Needs internet. |
| `--publish` | If every stage passes, push the tested image as `latest` and `sha-<commit>` |

The labs run real MRR servers, but on isolated networks. They do not verify:

1. The live public MRR instances and real replay delivery.
2. Physical displays and audio devices, except what `--desktop` shows you.
3. Real residential internet connections (ISP NAT and routers).
4. GPU decoding and drawing on real Intel and AMD hardware.

## Releasing

Images are built and published from a developer machine, not from GitHub Actions. Commit and push `main`, then run:

```sh
python3 lab/run.py --quick --publish
```

Leave out `--quick` for a release that changes networking, storage or groups. The run refuses to start unless the checkout is clean, on `main` and equal to `origin/main`, and Docker is logged in to ghcr.io. It pushes the image it tested, and `summary.md` names the published digest. To log in once:

```sh
gh auth refresh -s write:packages
gh auth token | docker login ghcr.io -u legop3 --password-stdin
```

GitHub Actions only builds each push and starts the Compose stack from it.
