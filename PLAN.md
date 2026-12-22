# RoverTheater2: finished product and consolidation plan

This file is the single source of truth for what RoverTheater2 is and how the current codebase becomes the finished product. It supersedes `NEW_WAVE_OUTLINE.md`, `docs/library-storage.md` and `SOURCE_GUIDE.md`.

The feature set is already decided and is not up for expansion. The work is to make those features cohesive: one model per concept, shared by every feature that uses it, with no parallel subsystems.

---

## Part 1: The product

### 1.1 What it is

Viewers in MultiRoombaRover (MRR) chat tell theaters what to play. Theaters are screens run by installations. Each installation is one Compose stack on one computer. Every installation's shared media appears to viewers and operators as **one library**, no matter which computer, disk or cache holds the bytes. Operators organize that library in depth, and contributors upload files into the organization the operator defines.

**Households.** Decided 2026-12-21. One MRR instance is one household. Every installation belongs to one instance, its home, and all its theaters are there. The installations of a household work as one system; households work together, but each stays a separate household. This is a rule for every feature:

| | Within a household | Between households |
|---|---|---|
| Chat | One bot, `Theater`, answers; any theater is targeted by name; `theaters` lists the household's | `theaters all` lists every household's; a request for another household's theater is voted on there (1.2 item 9) |
| Sync | Any theaters of the household play in sync; `all` means all of the household's | Theaters of several households play in sync when named together; another household's theaters join after its vote |
| Library | With the storage network on, every file of every installation, everywhere; with it off, nothing leaves the installation | The same |
| Play, search, autoplay | Everything in the library | The same merged library |
| Cache | Copies serve everyone | Copies serve everyone |
| Shared NAS rescans | Yes | No |
| Status page | Full detail | Each other household by name, its theaters and their state |
| Names | Installation names unique in the household | A household is named by its MRR instance |
| `update`, announcements | The household's installations and room | Never |

Installations talk to each other only through MRR and IPFS (2.5).

### 1.2 Viewers (MRR chat)

1. Play or queue a title by name. The best match plays; `find` lists the others. A name that only resembles a title (a likely typo) is suggested, not played.
2. Search the library.
3. Pause, resume, skip, seek.
4. See what is playing and what is queued.
5. Play or queue whole folders, shuffled. More than one folder can be combined.
6. Play anything mpv can play from a link: files, streams and sites yt-dlp supports. A title with no library match plays the top YouTube search result.
7. Play live streams, which are `.m3u` files in the library.
8. Target a specific theater, or several theaters in sync: all of the household's, or theaters named together from several households (another household's theaters join after its vote). Decided 2026-12-21: sync works between households.
9. Send a request to a theater in another room; that room votes to accept it.
10. Talk naturally, with no prefix. Power users get very short shortcuts. See 1.7.

### 1.3 Theater screen

1. The status screen between items keeps the current informational HMI/SCADA utilitarian style. Its content may change when internals change (new stages, different fields), but the look stays: dense, factual status such as theaters, queue, next item, preparation stages, rates and recent activity.
2. Audio-only files show the visualizer.
3. When nothing is queued and autoplay is allowed, autoplay picks **uniformly at random** from the whole visible library. No cycles, no history, no weighting. The only filters: the file must currently be reachable, and it must not be a stream file. Repeats are allowed.
4. The theater decodes and draws video on the GPU when the machine has an Intel or AMD GPU, and on the CPU otherwise. The same Compose file works on every machine with no per-machine setup. NVIDIA's proprietary driver is not supported and plays on the CPU. Decided 2026-12-20: theaters mostly run on older Intel laptops.

### 1.4 Operators

**Theaters**
1. Several theaters per installation, each with its own screen and audio output. An installation belongs to one MRR instance, its home, set once for the installation; all its theaters are in that instance. Decided 2026-12-21: no installation runs theaters for two instances.
2. Per theater, separate choices of which MRR modes allow viewer requests and which allow autoplay.
3. Headless installations: no screen, storage and sharing only.

**Library**
1. Attach folders on this computer, any host path, and the network storage people run at home: SMB (Windows, Synology, QNAP, TrueNAS, Unraid), NFS, WebDAV (Nextcloud, Synology, QNAP), SFTP and FTP. Each kind of storage is one adapter module; adding or removing one touches nothing outside it. Decided 2026-12-21.
2. Find NAS devices on the LAN automatically.
3. Mount each attached library somewhere in the one library tree (see 2.2).
4. Browse, search, sort and preview across the whole tree.
5. Organize: create folders, rename, move, batch rename with preview, move between libraries, delete to trash and restore.
5a. Copy a file another installation shares into a writable folder here, as a permanent copy. Decided 2026-12-21.
6. Find duplicates by content.
7. Add a stream: paste a URL, choose a name and folder; the theater checks it once and writes a `.m3u` file there. From then on it is an ordinary library file.
7a. Upload files from the operator UI into any writable folder, by drag and drop or a file picker. Uploads use the same path as contributions and land under their own name, without review. Decided 2026-12-20.
7b. The library is managed in a file manager: a folder tree, a sortable file list with multi-select, a details panel, drag and drop to move, and a right-click menu. Decided 2026-12-20.
1a. A library is writable when its storage accepts writes: the adapter can write without replacing and the server allows it. There is no switch. Storage that refuses writes is read-only, with no workaround. Decided 2026-12-21.
8. Folder settings, inherited by subfolders: listed publicly, downloadable publicly, accepts contributions (and whether contributors may propose subfolders), replay destination. They are stored in the folder itself, so they move and rename with it and travel with the storage; a folder on storage that cannot be written has none. Decided 2026-12-21.
9. Review contributions in place in the tree: preview, approve or reject, singly or in batches, then rename or move with the ordinary file actions. Duplicates are flagged.
10. One Activity view for all long-running work (moves, transfers, uploads, replays, cache copies), with progress, failure reason, retry, cancel and discard.

**Sharing and cache**
1. With the storage network on, every installation shares everything it has with every other installation, with no per-folder choice; with it off, it shares nothing. Decided 2026-12-21. All of it merges into one library. Opening a folder in the file manager lists the files every connected installation shares under that path next to the ones here, each with the installation it lives on; other installations' files can be played, queued, previewed and copied here, never renamed, moved or deleted. Viewers search, play and autoplay from the same merged library. A file that no reachable installation or cache can supply is hidden. Decided 2026-12-21.
1a. A title held by another installation starts playing while it downloads. Decided 2026-12-21.
2. Contribute disk space to the distributed cache, one location per installation with an allocation and a free-space reserve, so titles stay playable when their owner is offline. Decided 2026-12-21: one location, not several.
3. One upload bandwidth limit for everything the installation sends to the internet. Traffic to private and link-local addresses (the LAN, its NAS, theaters and installations on the same LAN) is not limited.
4. Installations reach each other on the LAN, or over the internet when the operator has opened the IPFS port. There is no UPnP, relay or other NAT traversal; an installation that cannot be reached is a clear problem on Home and the status page. Decided 2026-12-21.

**Monitoring**
1. A status page for an always-on screen shows the whole theater network in the style of the theater status screen: each connected MRR room with its theaters (installation, title, state, progress, sync group), every installation with when it was last heard from and its part in the cache network (titles it shares, cache used of its allocation, connected peers and how many it cannot connect to, upload and download rate, transfers running), and problems anywhere. Every installation shows nearly the same page. Decided 2026-12-20; cache network added 2026-12-21.

**Setup**
1. Deploy by pasting one Compose file.
2. Web setup detects screens and audio devices. The operator enters the home MRR instance; the others come from its session.
3. Self-update. Decided 2026-12-20. The chat command `update` and a daily check (an hour set by the operator, default 04:00 host time, can be turned off) pull the published image. With no new image nothing restarts and nothing is interrupted. With one, the command updates right away; the daily check waits until no theater is playing a viewer request (autoplay does not count). Home shows the running version, the last check and its result.
4. Diagnostics. Decided 2026-12-20. `GET /api/diagnostics` on the operator port returns everything needed to debug an installation from another machine on the LAN: version, uptime, a problem log (every error any subsystem reports, with where, first and last time and count; crashes, unhandled rejections and warnings), the recent chat log (each command, who sent it, and the reply), the full status and the configuration with credentials removed. `lab/diagnose.py <host>` prints it. The Home page shows the problem count and the latest problems, so nothing fails silently.
5. Names. Each installation has its own name, required and distinct among connected installations; the file manager, the status page and Activity use it to say where something is. In chat every installation speaks under one bot name, `Theater`, so the room sees one bot whichever installation answers; a reply about one theater starts with that theater's name. Decided 2026-12-21: two installations had been given the same name because a reply from one about the other's theater read as the wrong installation answering.

### 1.5 Contributors and the public site

1. A public page, separate from the operator UI, for uploading files or whole folders, or adding a stream by URL. It uses the same library components as the operator UI, limited to public and contribution folders.
2. Each file uploads in one plain HTTP `PUT` with its bytes as the body, the way ordinary web pages upload: no upload protocol, batches or tokens. An upload is one shot: nothing about it is recorded once its request ends. A contributor's file lands in its folder under its name plus the pending marker `.rt2-pending`, which scans list apart from media, so playback, the catalog and peers ignore it; approval renames it to its name in place, rejection moves it to the trash (restorable from Activity). Operator uploads land under their own name. A file never replaces another: an upload whose name is taken is refused, and so is an approval. An interrupted upload is removed and is sent again from the start. The only size limit is per file. Decided 2026-12-21, replacing tus; one-shot with the marker decided 2026-12-21.
3. The contributor picks a destination from the folders in the operator's tree that accept contributions, and may propose subfolders where the operator allows it.
4. The public page lists and searches the folders marked public. Downloads appear only where public download is enabled.
5. Pending uploads are never visible to peers or playback until approved. The public page shows each fully uploaded, unapproved file as a ghost in the folder it will land in: name, size and "waiting for approval", with no download or preview. A rejected file disappears. Decided 2026-12-21.
6. The public page is a file browser first: open a folder, then upload into it by dropping files or folders or with an upload button, the way a file-sharing site works. Folders that accept uploads say so; uploading starts at once with per-file progress, and arrived files show in the folder as waiting for approval. A contributor may give a name, remembered by the browser. Decided 2026-12-21.
8. The browser fills the window: a toolbar with the folder path, search and actions; the folder tree on the left at full height; the file list taking the rest; details on the right only while something is selected; uploads in a tray along the bottom with each file's progress, speed, time left and errors. Dropping files anywhere in the window uploads them into the folder under the pointer, or the open folder, with an overlay that says where they will go or why they cannot. No explanatory paragraphs: labels and short state words only. The operator Library page uses the same layout. Decided 2026-12-21.
7. The theater announces contributions in MRR chat in every room where this installation has a theater: who contributed what when the files arrive, then what was approved. Announcements are grouped by contributor and folder and sent at most once a minute, so a batch of files is one message. Operator uploads are not announced. Decided 2026-12-21.

### 1.6 Replays

When MRR reports a finished replay, it is saved into the folder marked as the replay destination, in a folder per rover or camera from the replay's sources (several sources: their names joined with ` + `), as `<local date> <time> <title>.mp4`. MRR's default title (`Replay: <source>`) is left out; a requester's own title is kept. Duplicate notifications and an unavailable destination are handled. Decided 2026-12-20; earlier replays stay where they are.

### 1.7 Chat language

**Goals:** natural, unmistakable and fast. A few general rules decide what a message means; there is no list of accepted phrasings.

**What makes a message a command**
1. It starts with a command, or with a theater name, a list of names or `all` followed by a command. Every other word must fill one of that command's slots: its argument (a title, folders, a time, a help topic), a theater, or a filler word (`this`, `it`, `the`, `on`). Otherwise the message is ordinary chat and is ignored.
   - `skip`, `skip this`, `skip all`, `skip on all`, `all skip`, `skip shelf`, `shelf skip` → skip
   - `should we skip this?`, `skip lol this is boring`, `ship it` → ignored
2. Slots are recognized by what the words are, not by where they stand.
   - Commands without a title (skip, pause, resume, seek, shuffle, now playing, the queue list): a theater name, a list or `all` may come anywhere after the command, with or without `on`.
   - Commands with a title (play, queue, find, yt): a theater counts only before the command or after a final `on`, because a title can contain any word (`play shelf life` plays a title).
3. Spelling. Capitals never matter. A command without a title is also recognized with one letter added, missing or swapped (`skipp`, `skp`, `puase`), but not with one letter changed, so `ship it` stays chat. Commands with a title, shortcuts and filler words must be spelled exactly, so `pay the bills` stays chat. A command joined to a following theater name or `all` counts (`skipall`). A word in a theater slot may be a unique prefix or a close misspelling of a theater name.
4. A started command gets an answer, never silence. When a message is a command word alone, or a theater name and a command, but the argument is missing or invalid, the reply is that command's one-line usage (`seek needs a time: shelf seek 1:30`).
5. Questions are answered by replying. When the bot asks something, it remembers the question for that person in that room for two minutes. Their next message that is only an answer completes the original command:
   - `Which theater? shelf, corner or all` → `shelf`, `corner and shelf` or `all`
   - `Which folder? …` → the folder name
   - `Not found: … Closest: <title>. Play it?` → `yes`
   Any other command from that person replaces the question. Bare `yes` answers a question; `yes <id>` still votes on a request from another room.
6. Title matching.
   - Every typed word matches a word of the title or its folders, exactly or as its start → play the best result. Ties go to a typed file name or path (exact capitals first), then the higher search score, then the shorter name. Never ask; `find` lists the rest.
   - Only close spellings match → do not play. Reply `Not found: <query>. Closest: <title>. Play it?` (see 5).
   - Nothing close → `play` and `queue` play the top YouTube search result (when YouTube support is on) and say so. Other commands stay silent, unless the message named a theater. In that case always answer.
7. Every action is announced with the theater it affects, for example `Bravo: Skipping Ocean`. A folder is announced once when it starts (`Bravo: Preparing: 34 shuffled files`); its files then play without a message each.

**Commands**

| Natural | Shortcut | Action |
|---|---|---|
| `play <title or link>` | `p <title or link>` | Play now |
| `queue <title or link>` | `q <title or link>` | Add to queue |
| `queue`, `what's next` | `q` | Show queue |
| `play folder <folder>` | `pf <folder>` | Shuffle a folder and play |
| `queue folders <a> and <b>` | `qf <a>, <b>` | Shuffle folders into the queue |
| `skip` | `s` | Skip |
| `pause` / `resume` | `pa` / `r` | Pause / resume |
| `seek <mm:ss>` | `sk <mm:ss>` | Jump to a position |
| `shuffle` | `sh` | Random autoplay; splits a theater out of a group |
| `what's playing`, `now playing` | `n` | Current item |
| `find <text>` | `f <text>` | Search without playing |
| | `yt <search or link>` | YouTube, skipping the library |
| `streams` | `st` | List stream files |
| `theaters`, `theaters all` | `th` | Theaters in this room, or everywhere |
| `contribute` | | Where to upload media |
| `yes <id>`, `no <id>` | | Vote on a request from another room |
| `help`, `help <command>` | `h`, `h <cmd>` | Help |

**Targeting:** `play ocean on bravo` = `bravo play ocean` = `br p ocean`; `skip bravo` = `skip on bravo` = `bravo skip`. A theater name may be shortened to any prefix that is unique in the room. `all` (or `all theaters`) means every theater in the room, in sync. Lists work too: `play ocean on bravo and charlie`. A theater in another room is named `cinema at host` or `host/cinema`. When a name is shared, its handle (shown by `theaters`) picks one. A folder can be qualified by instance nickname: `pf catboy/replays`.

**Help:** chat boxes are narrow, so help is a few short lines with a blank line before examples. `help` lists the everyday commands (play, queue, skip, pause, resume, now playing, find) with their shortcuts, one theater example and the pointer to `help more`, which lists the rest. `help <command>` shows one command with examples built from real theater names and titles. `help <command>` shows details with examples built from real theater names and real titles. Help is generated from the same command table the parser uses, so it cannot drift from the parser.

### 1.8 Known limits that need checks outside the lab

These are listed so nobody claims them as verified from simulation alone:
1. Real MRR replay delivery.
2. Physical displays and audio devices.
3. Real residential internet connections (ISP NAT and routers).
4. GPU decoding and drawing on real Intel and AMD hardware.

Step 17 checked 3 and 4 on one Intel laptop behind a VPN and one home connection with forwarded ports; see its results. AMD and a connection where only automatic mapping is available remain unchecked.

---

## Part 2: Architecture

### 2.1 Containers

Each container exists to separate privileges. Keep all six.

| Container | Why it is separate |
|---|---|
| `theater` | Main app: operator UI, public site, peer serving, SQLite, Kubo. No host files, no desktop. |
| `desktop` | Only process with access to the host desktop. Runs mpv. |
| `host-storage` | Only process with access to host files. No network. |
| `bandwidth` | Only process with NET_ADMIN. Enforces the upload limit on internet-bound traffic. |
| `lan-discovery` | Only process on the host network. mDNS. |
| `updater` | Only process with the Docker socket. No network, media or database. Its one action: pull this stack's image and recreate this stack's containers from their own settings, rolling back if the new `theater` is not healthy. The theater asks through a shared folder. |

### 2.2 The library tree

This is the central model. Every library feature reads and writes through it.

- **Mounts.** Each attached library is mounted at a path in the tree (for example `/Movies` → NAS share, `/Movies/Animated` → local disk). The UI shows one tree, not a list of libraries.
- **Merging across installations.** Shared folders from peers merge into the same tree by path. Two installations with `/Movies` produce one `Movies` folder. Files with the same verified content collapse into one entry with several sources. A peer's file with the same path and size as a file in an attached library here is the same file on a shared NAS; it joins that entry, so the local read wins and the peer is a fallback. A cache copy held under an old name (the file was since moved or renamed) is dropped when the same content is available under a live name. Same path with different content: both entries appear, each disambiguated by the installation name.
- **Identity.** A file's identity is its SHA-256 once hashed. Before hashing, its provisional identity is (installation, mount, path, size, mtime). Hashing runs in the background as a job. Merging across sources happens only on verified hashes. IPFS CIDs are linked to the hash.
- **Folder settings** are inherited: `publicList`, `publicDownload`, `contributions` (`off` / `files` / `files+subfolders`), `replays`. They are a small file in the folder, in the reserved `.rovertheater2-` namespace that scans skip, written with the ordinary staged writes (a new version beside the old, never a replacement) and read by the scan. A tree folder backed by several libraries has a file in each; a folder that exists only in the tree (above a mount point) has no settings. The installation's configuration holds no folder settings. Decided 2026-12-21.
- **Pending contributions** are files in their destination folder under the pending marker. The last scan lists them per library apart from media; the operator's tree view shows them above the folder's files, the public page as ghosts, and nothing else sees them.
- **One catalog module** answers every question: search, folder resolution, autoplay pick, browse page, public listing, peer advertisement. Nothing else merges sources.
- **Search.** One search function serves chat, the operator browser, the public page and theater names. It is MiniSearch (BM25 ranking, prefix and typo matching), not a hand-written scorer. The catalog keeps one index of entry names and updates it when entries change; theater names use a throwaway index. A name is indexed as its title (file name without extension) and its folders, split into words and into letter and number runs (`Cars3` → `cars3`, `cars`, `3`), with case, accents and leading zeros folded; the title also gets a form without spaces from each word onward, which a query typed without spaces matches (`donutplains`, `hellodolly`). A search runs without typos first. Its results are confident. Only when it finds nothing does it run again allowing typos, and those results are marked as close, so a caller can suggest instead of act (1.7 rule 6).
- **Shared storage.** Two installations can attach the same NAS location. When a scan finds that a network library's contents changed (an approval, upload, replay or move here, or a change by anyone else), the installation sends a hidden message to the MRR rooms where it has theaters. The message carries SHA-256 hashes of the library's location (protocol, address and path) and of each folder enclosing it, never the location itself. An installation with a network library at the same location, or one enclosing or enclosed by it, rescans its libraries on its next tick instead of at the next scheduled scan. Host folders never match.

### 2.3 Jobs

Work that changes files is a durable job in one table:

```
jobs(id, kind, scope, state, data JSON, error, retry_at, created, updated)
```

- Kinds: `library` (move, transfer, trash, restore, discard), `replay` (capture one replay). Approving an upload is a rename and rejecting it a `library` trash.
- A kind's handler reads its plan from `data`, saves after each step it must not repeat, and returns or throws. The steps use the storage adapter's operations: stage, append, inspect, publish without overwriting, clean.
- The runner (`server/jobs/runner.mjs`) owns state, errors, automatic retry for kinds that allow it, one job per kind at a time, and shutdown. Each second it resumes interrupted jobs and due retries.
- States: queued, running, failed, done, cancelled. A job interrupted by shutdown stays running and resumes at the next start.
- The Activity view reads this table through `jobs.activity()`. Each kind's `describe(job)` gives its title, progress and the actions it offers (retry, restore, discard, cancel); `act()` carries them out. Uploads still arriving and cache transfers are shown beside the jobs.
- Not stored at all: the request queue. Each theater's queue is a list in its player; a restart empties it. Decided 2026-12-21.
- Not jobs: cache transfers, cache leases and the duplicate scan. They change only the cache or nothing, and are safe to lose on restart, so they stay in memory.

### 2.4 Storage adapters

A library root or cache location is either a local `path` under `/media` or a `remote` whose `protocol` names an adapter (`host`, `smb`, `nfs`, `webdav`, `sftp`, `ftp`). There is no other shape.

Each kind of storage is one module in `server/storage/adapters/`, and `server/storage/remote.mjs` is the only file that lists them. Nothing outside the adapters names a protocol; a unit test checks this. An adapter declares its protocol, name, settings fields (key, label, secret), which picker it uses (drives on this computer, container folders, or a connection form), its LAN discovery (DNS-SD service types, WS-Discovery) and its abilities (write without replacing, rename, trash). The operator page builds the add-library form and the connection settings from these declarations (`GET /api/storage/adapters`), and the LAN discovery helper browses for the service types the adapters declare.

Two interfaces:

- **Remote access**: `storage(remote)` gives `list`, `stat`, `about`, `mkdir`, `remove`, `read(range)` and `write`. It is used for scanning, browsing, reading originals and cache objects. Network adapters also implement `validate`, `missing` (what is still to choose, such as a share), `open` (into a folder), `fromDiscovery`, `boundary`, `label` and `location`. `test/storage-contract.mjs` runs the same check against a real server for every adapter in the labs.
- **Library publication**: an adapter that can write gives `publication(root)`, the staged-write operations (create, append, inspect, publish without replacing, clean, relocate), and optionally its own `info`, `directory` and `createFolder`. `library.mjs` builds `directory`, `createFolder`, `renameFile` and `planMove` on these for every writable adapter.

| Adapter | Remote access | Library publication |
|---|---|---|
| local path | direct filesystem (`local.mjs`) | `publication_fs.py` |
| host | `host-storage.py` worker | the same worker, which runs `publication_fs.py` |
| smb | rclone | `smb-library.py` |
| nfs | `nfs-client.c` | `nfs-client.c` |
| webdav, sftp, ftp | rclone | none: read-only libraries, cache only |

WebDAV, SFTP and FTP stay read-only, decided in step 40: rclone cannot write without replacing; WebDAV gives a folder no stable identity to anchor publication to; SFTP servers differ in whether a rename replaces a file; an FTP rename (RNFR/RNTO) replaces an existing file on common servers. FTPS and S3 are gone: they are not home NAS protocols.

Writes into an operator's library stay out of rclone. Tested against the Samba fixture: `rclone moveto` replaced an existing file without error, `--ignore-existing` checks first and writes second, so another writer can slip in between, and rclone exposes no file identity to anchor a folder. That breaks the rule that original files are never overwritten, so `smb-library.py` stays. rclone has no NFS client, so `nfs-client.c` stays. NFS RENAME replaces an existing target, so `nfs-client.c` moves a file by LINK, which fails on an existing name, then REMOVE; a folder moves by RENAME after its target is found absent, so a race can at worst replace a new empty folder. `publication_fs.py` is the one local implementation, shared by the theater container and the host worker.

### 2.5 MRR connection layer

Installations talk to each other only through MRR (coordination: theaters, presence, sync, requests between instances) and IPFS (catalogs and media). Nothing else between installations is external: no GitHub file, no other service. Decided 2026-12-21.

An installation connects to its home instance, where its theaters and chat are, and as a spectator to the other instances its home instance knows: MRR's own inter-instance service lists them in the session (`session.interInstances.instances`, each with its public URL and whether it is online). RoverTheater does not fetch the instance directory itself. Decided 2026-12-21.

One socket.io connection per MRR instance. These subscribe to it:
- chat commands
- the theater directory (routing between installations)
- peer discovery
- sync groups
- cross-room consent votes
- replay notifications

Hidden coordination messages share one envelope format: one presence message per installation (its theaters, cache summary and cache network addresses) and event kinds for sync groups and library changes. Every send goes through one outbox per room, which keeps within MRR's limit of five messages per eight seconds per connection, sends sync timing first, then chat replies, then presence, and records what it drops. All subsystems use one set of rooms.

### 2.6 Target source layout

```
server/
  main.mjs, installation.mjs, store.mjs, config.mjs
  http.mjs   router, JSON bodies, assets and byte ranges for every listener
  operator.mjs  the private operator API as one route table
  mrr/       connection, envelope, directory, groups, consent
  chat/      grammar (command table, parser, help), resolve (titles, folders, theaters)
  theater/   player, screen (status overlay, visualizer), autoplay, youtube, modes
  library/   tree, catalog, scan, duplicates
  jobs/      runner, primitives, kinds/*
  storage/   adapter interface and path rules, local, host, rclone, nfs
  cache/     network, ipfs, repositories, pressure, scheduler, status
  public/    public listener, uploads
  peer/      peer listener (catalog exchange, original serving)
  desktop/   desktop worker, display detection, hardware setup
  sidecars:  updater.mjs, host-storage.py, publication_fs.py, smb-library.py, lan-discovery.py, theater-lan.py, shaper.sh, yt-dlp.sh, kubo_plugin.go, nfs-client.c
web/
  operator/  ui, home, theaters, library (tree, settings, search), review, network, activity, storage-browser
  public/    upload and browse
```

### 2.7 Where current modules go

| Current | Target |
|---|---|
| media-catalog, search, folder-playback, library-directory, public-catalog (filtering), shared-library (merging) | `library/catalog` |
| library, library-paths, storage-boundaries | `library/tree`, `storage/paths`, `storage/boundaries` |
| library-filesystem, nas, remote-storage, host-storage.mjs | `storage/*` (smb-library.py and publication_fs.py stay as sidecars) |
| library-operations, library-transfer, contribution-publications, replay-capture (state machine), submissions (publication) | `jobs/*` |
| duplicate-scan | `library/duplicates` (hashing as `hash` jobs) |
| requests (parsing), theater-search | `chat/*` |
| requests (preparation), group-media | `theater/player`, `theater/youtube` |
| autoplay | `theater/autoplay` (a few lines) |
| intermission, playback-display, status-telemetry | `theater/screen` |
| access-modes | `theater/modes` |
| theater-directory, discovery, room-groups, external-requests | `mrr/*` |
| contributions, submissions (upload sessions), submission-manifest | `public/*` |
| shared-library (serving) | `peer/*` |
| network, ipfs, native-repository, remote-objects, media-storage, storage-pressure, storage-scheduler, storage-status | `cache/*`, logic largely unchanged |
| desktop, desktop-client, desktop-link, display, setup | `desktop/*` |
| main.mjs router, media-http | `http.mjs` + route modules per area |
| web/main.jsx | `web/operator/*` |

---

## Part 3: Work plan

### 3.1 Rules

1. Work on `main` in small commits. Each commit leaves the unit tests passing, and the runtime tests for the area it touches.
2. When a step replaces something, delete the old code in the same step. Nobody uses this software, so backward compatibility and migration are never needed, now or later: no shims, no legacy branches, no config or database migration, no old-version peer support. Old application state may simply be discarded. The one thing that must survive is the operator's attached original files, which startup and cache pressure must never modify.
3. No new features beyond Part 1. No new parallel subsystems. If something needs a new concept, it goes into this file first.
4. Each step should leave less code than it found. When it can't, the commit message says why.
5. Tick the checklist below at the end of each step.

### 3.2 Steps

- [x] **0. Docs.** Delete superseded docs (`NEW_WAVE_OUTLINE.md`, `docs/library-storage.md`, `SOURCE_GUIDE.md`). Add a short `CLAUDE.md` that points to this file and repeats the rules in 3.1.
- [x] **1. Catalog and library tree.**
  - Build `library/tree` (mounts and folder settings) and `library/catalog` (merged entries, identity, search, folder resolution).
  - Move search, folder playback, autoplay selection, browse, public listing and peer advertisement onto it.
  - Remove the per-feature merging code.
  - Replace autoplay with a uniform random pick.
  - Config: replace `roots` sharing and public flags, `contributions.destinationRoot`/`destinations` and `replays.destinationRoot` with mounts plus folder settings.
- [x] **2. Jobs.**
  - Build `jobs/` (runner and recovery).
  - Move move, transfer, trash and restore, upload review and replay capture onto it.
  - Delete the per-feature state tables and recovery loops.
- [x] **3. Storage adapters.**
  - Put every backend behind one interface.
  - Test whether rclone can replace `smb-library.py`, and whether adapters can absorb `publication_fs.py`. Remove what can be removed. (It cannot; see 2.4.)
  - Cache remote objects use the same adapters.
- [x] **4. MRR layer and chat.**
  - Build one connection per room.
  - Build `chat/grammar` per 1.7: command table, parser, generated help.
  - Delete all prefix, `requirePrefix` and legacy alias handling.
  - Move directory, discovery, groups and consent onto the shared connection.
- [x] **5. Theater.**
  - Merge player, preparation, status screen and modes into `theater/`. The status screen keeps its style; content may change.
- [x] **6. HTTP and UI.**
  - Build the shared router helper for the operator, public and peer listeners.
  - Split `web/main.jsx` into Theaters, Library (tree, folder settings, in-place review), Network and Activity.
  - Update the public page to pick destinations from the tree.
- [x] **7. Tests.**
  - Fold the `ipfs`, `nat` and `relay` labs into the integrated lab.
  - Keep unit, runtime, browser and Compose tests.
  - Make multi-hour sustained runs opt-in; the default acceptance run uses a short profile.
  - Remove tests for deleted code; add tests for chat grammar, the tree and jobs.
- [x] **8. Finish.**
  - Rewrite `README.md` for operators.
  - Run full acceptance with at least the 4-installation profile on the final commit.
  - Record the result and list the outside checks from 1.8 as open.

**Result (2026-12-19):** `python3 lab/acceptance.py` passed on commit `42757ec`, image `sha256:da962af0dd3d…`, seed 20261217: every stage, including the 4-installation household profile (107 assertions, five-minute workload with network faults). The sustained 10- and 20-installation profiles (`--sustained`) were not run.

Still open:
1. Real MRR replay delivery for replays hosted on the MRR server (1.8). Discord delivery was verified in step 13.
2. Real residential internet connections (1.8).
3. Once, in an earlier household run, playing an SMB library file on B right after a network partition failed with mpv reporting `Packet corrupt` a few frames in. Repeat runs did not reproduce it. Cause unknown.

- [x] **9. Complete the target layout (2.6, 2.7).** Steps 1–8 left part of 2.7 undone; 3.3 item 2 is not met while it is.
  - `jobs/primitives`: one bound-library check (the library identity captured when a folder setting is saved), one staged-file writer (blocks with digests, reservation), one publish. Library transfers, replay capture, upload appends and contribution review use them instead of their own copies.
  - `jobs/kinds/library` (library-operations, library-transfer), `jobs/kinds/replay` (replay-capture), `jobs/kinds/review` (review from contributions and submissions).
  - `library/`: media-catalog joins `catalog`; library.mjs becomes `scan`; duplicate-scan becomes `duplicates`.
  - `public/`: contributions, submissions, submission-manifest, public-catalog, contribution-publications.
  - `peer/`: the serving half of shared-library; its merged view goes to `library/catalog`.
  - `cache/`: network, ipfs, native-repository, remote-objects, media-storage, storage-pressure, storage-scheduler, storage-status.
  - `desktop/`: desktop, desktop-client, desktop-link, display, setup.
  - Run full acceptance again on the final commit.

  Result: `python3 lab/acceptance.py` passed on commit `00ca7b0` (image `sha256:6588192be24f…`), every stage, 107 household assertions.

- [x] **10. Links and YouTube through `play`.** Decided 2026-12-19 (see 1.2 item 6 and 1.7).
  - `play` and `queue` accept any http(s) link without credentials. mpv opens it, using yt-dlp for sites yt-dlp supports. No address restrictions: the operator accepted that viewers can make the theater fetch LAN addresses.
  - Remove the `directUrls` setting and its "Allow arbitrary viewer HTTP(S) URLs" checkbox.
  - `play` and `queue` with no library match fall back to the top YouTube search result when YouTube support is on. Several close library matches still ask which one. The announcement names the source, for example `Bravo: Not in the library. Playing from YouTube: <video title> (daniel)`.
  - Drop `youtube` as a natural command. `yt <search or link>` stays as the shortcut that skips the library. Help follows from the command table.
  - Tests: grammar, resolve and the player runtime for links, fallback and announcements.
  - Result: unit tests, frontend build, `runtime.mjs` (real mpv plays an http link) and `groups-runtime.mjs` passed.
- [x] **11. Streams are library files.** Decided 2026-12-19 (see 1.2 item 7, 1.3 item 3, 1.4 Library).
  - A stream is a `.m3u` playlist file (name and URL) in the library, managed like any other file: tree, settings, search, sharing, public listing, contributions.
  - Library → Add stream: the operator pastes a URL and picks a name and folder. The theater opens it once with a short timeout to check it and read a title, then writes `<Name>.m3u` into that folder. Needs a writable library there.
  - Contributors add streams on the public page the same way: a URL and a name become a pending `.m3u` in the folder they chose, reviewed like any upload.
  - Autoplay never picks a stream file. Everything else (play by name, folders, queue) treats it as a file.
  - The scanner indexes `.m3u` files without probing them over the network.
  - Remove the configured stream list (`playback.streams`, `default-streams.json`), the Live streams tab, remote stream approval and stream entries in the peer catalog. `streams` in chat lists stream files.
  - Result: unit tests, frontend build and the runtime, groups, host-storage, large-library, storage, full-disk, progressive, SMB and NFS runtime tests passed. Contributor streams are not checked by opening the link; review checks that the file is a stream file.
- [x] **12. One set of library components for operators and contributors.** Decided 2026-12-19 (see 1.4 and 1.5).
  - The public page and the operator UI use the same components: folder tree, file list, search, preview, and the add-files and add-stream dialog.
  - Contributors see the operator's tree limited to public and contribution folders, with browse, download (where allowed) and contribute. Operators see the whole tree with every action.
  - The permission boundary stays the listener: the operator API on 8080 (LAN only, no login), the public API on 8081 (list public folders, accept submissions). No accounts or logins.
  - Result: `web/library.jsx` holds the folder path, folder and file rows, search, pager, preview and add-stream form; `web/ui.jsx` the shared form controls. The public page browses the operator's tree by folder (`/catalog?path=`), and the open folder is the upload destination. Unit tests, the frontend build, `runtime.mjs` and the browser lab (both listeners in Chromium, including streams from both sides) passed. Operators still add media by attaching libraries; there is no operator upload.
  - Full acceptance after steps 10–12 passed on d78efe9 (`rt2-accept-f68151d68eae`, image sha256:7452a8ad0ab3…): every default stage including browser, SMB, NFS/WebDAV, storage, integrated and households-4 (300 s workload). Live MRR, physical display and audio, and real home internet remain unverified until step 13.
- [x] **13. Live check on real hardware and a real MRR server.** Run the production Compose stack on the developer's desktop with two theaters on the home MRR server over the LAN (`http://192.168.0.86:8080`), a small read-only test library, and a chat user on `rover.otter.land`.
  - Exercise chat as a viewer: help, theaters, play and queue by title, folder, link and YouTube fallback, pause, resume, seek, skip, now playing, sync on all theaters.
  - Confirm mpv in the desktop container runs the managed nightly yt-dlp (`/data/tools/yt-dlp/current`) through the `/usr/local/bin/yt-dlp` wrapper.
  - Record what was verified. This covers 1.8 item 2 (a physical display and audio) and part of a real MRR server; replay delivery and real home internet between installations stay open unless exercised.
  - Result (2026-12-20): production Compose stack with Kestrel on DP-1 and Osprey on HDMI-A-1, connected to `http://192.168.0.86:8080`, viewer `RT2 tester` on `rover.otter.land` in Turns mode with other people present. Verified in the real room: help and topic help, theaters, play and queue by title, play folder, a direct link, the YouTube fallback, yt, streams, find, a stream file (HLS), pause, resume, seek, skip, now playing, the queue advancing, `play` with no theater asking which, all play folder starting both theaters in sync, all pause, seek, resume and skip, shuffle on all splitting the group, and autoplay picking only video files. mpv ran the managed nightly through the wrapper (`python3 /data/tools/yt-dlp/current --js-runtimes node`). The mpv audio streams were live on the desktop's PipeWire sink.
  - Found and fixed: the installation joined the same MRR server twice (LAN URL from theaters, public URL from the instance directory) and answered every command twice; transport commands on independent theaters failed silently; theater and group announcements did not name the theater or who started a group.
  - The developer confirmed video and audio on the desktop's displays and headphones.
  - Replay delivery: a spectator client triggered replays from the Side, Concrete and 3D Printer room cameras on `rover.otter.land` (`replay:trigger`). MRR uploaded each to Discord and sent `replay:ready` to the theater's spectator connection. The installation saved all three, 20 s H.264, into `Replays/rover.otter.land/2026-12-20/` (named by the public URL although it connects over the LAN), and `play rt2 replay test 1797743895363 on kestrel` played one. Replays hosted on the MRR server itself (`/media/replays/`) were not exercised, because this server delivers through Discord.
  - Open: real home internet between installations was not exercised. (Saving a theater's settings restarted its player; fixed after step 15: only mpv startup options and enabling restart it.)
- [x] **14. GPU video on Intel and AMD.** Decided 2026-12-20 (see 1.3 item 4).
  - Found in step 13: the desktop container has no GPU device, so mpv decodes and draws in software (Mesa llvmpipe), about one CPU core per 720p theater, although it asks for `--hwdec=auto-safe`.
  - The desktop service gets the host's `/dev/dri` with a device rule for DRM devices (major 226). A machine without `/dev/dri` still starts and plays on the CPU.
  - The image adds Intel's VA-API drivers: `intel-media-va-driver` (Broadwell and newer) and `i965-va-driver` (older). AMD uses the Mesa drivers already present.
  - Access to the device must not need per-machine group IDs. Find out which of the usual host setups (world-readable render node, logind seat ACL for the desktop user, `video` group) reach UID 1000 in the container, and document the rest.
  - The operator UI shows whether each theater decodes on the GPU (mpv `hwdec-current`), so a person can check it on real hardware.
  - Tests: unit tests for the status field; on this desktop (NVIDIA, unsupported) the stack still starts and plays on the CPU. Real Intel hardware stays a 1.8 check.
  - Result: the desktop service mounts `/dev/dri` with the rule `c 226:* rmw`; the image has `iHD` and `i965` VA-API drivers. `group_add` was dropped: it did not reach the worker or mpv, and host group IDs differ anyway (Fedora `video` is 39, Debian 44). Access relies on the desktop user's own device access (a world-readable render node, or the logind seat ACL for UID 1000, which the worker already assumes). The observed mpv property list is shared by the player and the worker. On the developer's NVIDIA desktop, with and without `/dev/dri`, mpv draws with `wlshm` and decodes on the CPU, and the operator card shows `Decoding: CPU`. Unit tests and `runtime.mjs` passed. Not verified on Intel or AMD hardware.
- [x] **15. Library file manager.** Decided 2026-12-20 (see 1.4 Library items 7a and 7b). The operator Library page's Folders and Search tabs become one file manager; Attached libraries and Public page stay as tabs.
  - Layout: folder tree on the left (lazy, every mount), file list in the middle with sortable Name, Size, Modified and Library columns, details panel on the right with preview, details, folder settings and the folder's pending contributions.
  - Selection: click, Ctrl-click and Shift-click; a toolbar and a right-click menu act on the selection: open, preview, rename, batch rename with preview, move to (folder picker dialog, any library), delete to trash (one confirmation dialog), new folder, add stream, upload.
  - Drag and drop: selected files and folders onto a folder in the tree or list to move them; files from the computer onto the list or a folder to upload.
  - Search: one box searches the open folder and everything below it in the merged catalog; the catalog filters (duplicates, here, stored copies, network, streams, unavailable) are a dropdown; each result opens its folder. Duplicate scan and rescan are toolbar actions.
  - Operator upload: the operator API accepts submissions to any writable folder through the existing `Submissions` path, skipping contribution limits; a completed operator file is approved automatically through the review job. The upload client code is shared with the public page.
  - The public page uses the same browser (`web/browser.jsx`: folder tree, sortable file table with selection, details panel) over the public tree, read-only. Files dropped on a folder that accepts uploads go into a submission there. Where public download is on, the details panel previews and downloads the file; downloads honor Range requests. Search there uses the same word search as the catalog.
  - Tests: unit tests for operator submissions (any writable folder, auto-approve, rejected non-media), the browser lab rewritten for the new UI (selection, move dialog, drag and drop, delete, batch rename, upload, search to folder), `runtime.mjs`.
  - Result: `web/operator/files.jsx` replaces the Folders and Search tabs; `web/uploader.js` holds the upload client for both pages. Directory pages now carry size and modification time (local and host listings stat only the returned page). Catalog search takes `path`; preview takes a library and path. The list refreshes every 10 s and after each change. Moving several items asks each folder for its current version before each step. Folders move only within their library, as before. Unit tests, the frontend build, `runtime.mjs`, `host-storage-runtime.mjs` and the browser lab (17 PASS lines: selection, right-click menu, folder picker, cross-library move, new folder, drag and drop move, delete and restore, batch rename, operator upload by picker and by drop, 20000-file search, open folder from a result, paging and range selection) passed.
- [x] **16. Release from the developer machine.** Decided 2026-12-20. The GitHub Actions workflows (a long lab matrix, and publishing only through a manual dispatch naming an accepted commit) are replaced.
  - `lab/acceptance.py --quick` runs the build (which runs the unit tests and frontend build), the unit tests, `runtime.mjs`, `groups-runtime.mjs` and the Compose stack, for small changes. The full run stays the gate for networking, storage and group changes.
  - `--publish` refuses to start unless the checkout is clean, on `main`, equal to `origin/main` and Docker is logged in to ghcr.io. After every stage passes and the files are unchanged, it pushes the tested image as `latest` and `sha-<commit>` and records the digest in the report.
  - GitHub Actions keeps one workflow: build the image and start the Compose stack from it on each push. It publishes nothing.
  - Full acceptance after steps 13–15 and the settings fix passed on d8f58ec (`rt2-accept-8098d2f63e2b`, image sha256:bd4d44eb7c4e…): every default stage including browser, SMB, NFS/WebDAV, storage, integrated and households-4.
- [x] **17. Field test on two machines.** Decided 2026-12-20, for the 1.8 checks the labs cannot prove. `lab/field.py` runs one role per machine on the real MRR server: `desktop` on this LAN, `laptop` on an Intel laptop behind a VPN router (no port forwarding). Each role starts the stock Compose stack from the published image, adds `~/rt2-field` with generated clips as a library, and samples its own installation twice a second. The desktop drives room chat: theater listing, H.264 and HEVC on the laptop (GPU decoding), a desktop file on the laptop and the reverse (library across the VPN, direct or relayed), and a group across both with pause, resume and seek from each side (drift from both sides' samples by NTP time). The laptop pushes its results to a `field/<run>` branch.
  - Machines: desktop (Fedora 44, KDE Wayland, NVIDIA RTX 2060, home LAN with the MRR server) and laptop (Fedora 43, sway, Intel i5-10210U with UHD Graphics, CometLake, behind a router that sends all traffic through a Proton VPN tunnel). Image `sha256:685993860b22…`. Results: branches `field/2026-12-20` (first run, partial) and `field/2026-12-20b`, and `lab/field/results/2026-12-20b/desktop` (local).
  - First run found two bugs, both fixed: one host mount with an unusable name made the host storage worker reject every host library ("Invalid filesystem path"); a command for a theater whose installation had just joined the room was dropped without an answer. With neither machine reachable (the home router refuses automatic mapping, the VPN accepts nothing inbound) the installations discovered each other but never connected, so neither library reached the other: relays are reachable installations, and there was none.
  - Second run, with TCP and UDP 4001-4008 forwarded to the desktop and `network.publicHost` set to the home address by hand (automatic mapping still failed): inbound TCP and UDP verified, the laptop connected directly 82 s after joining. `theaters` got one answer.
  - GPU: the laptop decoded 1080p H.264 and HEVC with VA-API (`GPU (vaapi)`, video output `gpu`); whole-machine CPU averaged 28 % while playing against 23 % idle. Its render node is world-writable, so no group setup was needed. The desktop's clips were H.264 4:4:4 by mistake and decoded on the CPU, as they must; the script now makes 4:2:0. AMD not checked.
  - Library across the VPN: a desktop file started on the laptop 4 s after the command (streamed). A laptop file took 4 min 13 s to start on the desktop: the laptop's default 2 Mbit/s upload limit is below that clip's 3 Mbit/s, so it had to arrive first.
  - Group across the two installations: both playing 12 s after the command. Drift between the two screens from both machines' samples (clocks within 1 ms of NTP, samples every 0.5 s): median 0.065 s and at most 0.099 s in steady playback; at most 0.17 s after pause, resume and seek sent from either side. Each command was answered once.
  - Not resolved: on the laptop, the YouTube fallback failed with "unrecognized file format", probably YouTube refusing the VPN address. Not checked.
- [x] **18. yt-dlp status and update rate.** Decided 2026-12-20. The yt-dlp status moves from a card on the Theaters page to a tile on Home: version, whether it is the self-updated nightly or the image's copy, when it was last checked, and the last update error. Checks run hourly instead of every 6 hours, and a failed check retries after 10 minutes instead of 30. A check downloads only when a newer nightly exists. A YouTube item that mpv cannot open is reported as a likely outdated yt-dlp (with its version) instead of mpv's bare "unrecognized file format", and it triggers an update check right away, at most once per 10 minutes. The image's own copy is a pinned stable release, so a fresh install depends on that first update.
- [x] **19. Theater network status page.** Decided 2026-12-20 (see 1.4 Monitoring). `/status` becomes its own page (`web/status.jsx`); the read-only copy of the operator Home page is removed. The shared theater advertisement (`rt2-theaters/3`) adds position, duration and preparation percent; the directory status adds the installations with the age of their last advertisement and advances remote playing positions to now. Sync groups come from the existing room group state. Tests: unit test for the new fields and position advance, the browser lab opens `/status`; checked by screenshot against sample data for four installations in three rooms.
- [x] **20. Organize SMB and NFS libraries.** Found 2026-12-20 on a real OpenMediaVault NFS share: a writable NFS library could take uploads and replays but not move, rename or delete, and SMB could not rename; the browser then told the operator to turn on writes that were already on. `nfs-client.c` gains `library-plan` and `library-relocate` (move, trash, restore) with the same checks as SMB and local libraries; SMB and NFS rename a file as a move within its folder. Every library that supports writes now supports every organize action, decided by one check (`supportsLibraryWrites`). The note names the real limitation for read-only storage types. Tests: the NFS (UNFS3) and SMB (Samba) runtime tests move, rename a folder, rename a file, refuse to replace an existing name, trash and restore, and transfer in both directions.

- [x] **21. Self-update.** Decided 2026-12-20 (see 1.4 Setup item 3 and 2.1). `server/updater.mjs` runs in the new `updater` service with the Docker socket and `network_mode: none`. It finds its Compose project from its own labels and acts only on that project's containers running the same image. A request is `check` (pull, report whether the image changed) or `apply` (pull; if changed, recreate `theater` first, then the containers that share its network or volumes, then the rest, settings copied from each container with the old image's defaults dropped so the new image's apply; wait for `theater` to be healthy, else restore the old containers). The updater replaces itself last through a one-shot helper from the new image. `server/update.mjs` in the theater writes requests to and reads status from `/run/rt-update`, runs the daily check, and answers the `update` chat command once per installation in the room (a named theater limits it to that theater's installation). Tests: unit tests for the request and schedule rules and for the container settings copy; a runtime test against a local registry that publishes two image versions, checks that `check` leaves containers alone and `apply` recreates them on the new image, and that an unhealthy new image rolls back.

- [x] **22. Diagnostics.** Decided 2026-12-20 (see 1.4 Setup item 4). `server/diagnostics.mjs` keeps a bounded problem log (500 entries, repeats counted) fed by a walk over the status snapshot every 5 seconds (every `error`, `lastError`, `lastFailure` and similar field, recorded when it appears or changes), `console.error`/`console.warn`, unhandled rejections and uncaught exceptions; and a chat log (200 entries). Credentials are removed from the configuration copy by key name. Tests: unit tests for field discovery, repeat counting and redaction; the runtime test reads `/api/diagnostics` after a failing request.

- [x] **23. One operator UI.** Decided 2026-12-21. The operator pages had grown one card at a time: settings for one thing lived on another page, Home repeated the Network page and the status page, and most cards carried paragraphs of explanation. The UI becomes six pages, each about one thing, built from the same few parts (`web/ui.jsx`: card, stat tile, field grid, table, progress, notice):
  - **Overview**: problems, then one row per theater (state, title, progress, room), then one tile each for Library, Network, Cache, Activity and Software that opens its page. A setup list appears only while something essential is missing. The theater directory moves to `/status` only.
  - **Theaters**: one card per theater with Room, Output and Autoplay groups; device detection is one line at the top.
  - **Library**: Files, Libraries (attached libraries as a table, credentials behind each row) and Contributions (public page settings and every pending upload).
  - **Network**: Shared library (join, counts), Connections (peers, inbound ports, bandwidth, relay), Cache (locations with usage, drive groups) and network settings.
  - **Activity**: one list style for jobs, uploads arriving and cache transfers.
  - **Settings**: installation name, version and update schedule, playback options, rescan interval.
  Text is limited to labels, values, errors and an instruction where the operator has to act. No new settings or endpoints. Tests: the frontend build, unit tests and the browser lab with its selectors updated.

- [x] **24. Contribution page and announcements.** Decided 2026-12-21 (see 1.5 items 6 and 7). `web/upload.jsx` becomes the shared browser with an upload toolbar and drop target on folders that accept uploads; the separate contribution form, proposed-layout tree and path fields go. A batch starts as soon as files are chosen; an interrupted batch resumes when the same files are chosen again. The optional contributor name is stored in its own `contributors` table keyed by submission. `server/mrr/announcements.mjs` collects arrival and approval events and the theater directory sends them to the rooms of this installation's theaters. Tests: unit tests for grouping and message text, the submission tests for the name, the browser lab for the new page.

- [x] **25. Ghost files.** Decided 2026-12-21 (see 1.5 item 5). `Submissions.ghosts()` lists finished public uploads waiting for review by their tree path; the public catalog adds them to the folder listing and search as items marked pending, and adds folders they propose. The public page shows them greyed with the contributor and no download. Tests: the public catalog test lists a ghost and checks it is not downloadable.

- [x] **26. Uploads over plain HTTP.** Decided 2026-12-21. Browsers offer `crypto.subtle` only on HTTPS or loopback, so uploads failed from `http://<lan address>` on both pages, and the public page URL had to be HTTPS. The server now hashes each received chunk before handing it to the library (the library still checks it); the browser sends bytes and an offset only, and resumes from the committed offset. Resuming with a different file of the same name and size is no longer detected; the operator reviews public uploads anyway. The public page URL may be HTTP. Tests: the browser lab loads both pages from the container's LAN address and asserts the page is not a secure context.

- [x] **27. One search.** Decided 2026-12-21 (see 2.2 Search). Found 2026-12-21: `play DO NOT PLAY on all`, sent 2.5 s after `DO NOT PLAY.wav` was approved, played `2.07 SNES Donut Plains 3`. The group's leader had not scanned the new file yet, and the last-resort typo rule matched `donotplay` to `donutpla…`. Add the `minisearch` package. `library/catalog` keeps the index and exports one search returning results marked confident or close; the hand-written scorer (`searchTitles`, its tiers and edit distance) goes. The operator browser and the public page show confident results, or close ones when there are none. Chat applies 1.7 rule 6; until step 28, a close-only match answers `Not found: <query>. Closest: <title>` without the follow-up. Tests: unit tests for ranking (typed name first, title over folder, shorter name on ties), letter and number runs, the no-space form, confident versus close (`DO NOT PLAY` never plays `Donut Plains`), and theater names; the 20000-entry browser lab search; `runtime.mjs`.
  - Result: `searchTitles` in `library/catalog` is MiniSearch over one index of every name searched in the last day; each search filters it to the names it was given. A group cannot check a title before it starts, because installations without a member must not resolve requests; a close match there cancels the group with the `Not found` message. A first search over 20000 names builds the index in about 0.7 s, later ones take under 0.1 s.
- [x] **28. Slot-filling chat parser.** Decided 2026-12-21 (see 1.7). Found 2026-12-21 in the real room: `skip all`, `skip theater` and `skipall` were ignored; answering `Which theater?` with a theater name did nothing; `shelf seek` with no time got no answer. `chat/grammar` reads the command first, then sorts the remaining words into slots by kind (1.7 rules 1–3) instead of matching fixed positions. Missing arguments get the usage line (rule 4). Pending questions live in `mrr/directory`, keyed by room and sender, expire after two minutes and are cleared by the sender's next command (rule 5). Help stays generated from the command table. Tests: parser unit tests for every example in 1.7, including the ones that must stay chat (`ship it`, `pay the bills`, `skip lol this is boring`, `play shelf life` as a title); question and answer for which theater, which folder and the close match; `groups-runtime.mjs` answering `Which theater?` with `all`.
  - Result: `parse` reads the command, then fills slots: commands without a title take a theater anywhere after them (`read` in `chat/grammar`); loose command words come from a `loose` flag in the command table. Questions are keyed by room, connection and nickname (bridged users share a connection). Every installation records a `Which theater?` question, so the answer reaches the owner of the theater named; a close match or `Which folder?` is recorded by the installation that owns the theater. Not covered: a group cannot ask `Which folder?` or suggest a close title (installations without a member must not resolve requests), so those still end the group with the message. Tests: grammar unit tests for every 1.7 example, the directory test over real chat sockets (which theater, someone else's reply ignored, usage, `yes` to a close match, which folder), `groups-runtime.mjs` starting a group by answering `all`.
- [x] **29. Shared storage rescan.** Decided 2026-12-21 (see 2.2 Shared storage). Publishing tells peers the changed location and folder over the peer connection; a peer with a library at the same location rescans that folder only. Tests: unit test for matching locations (same NAS address and path, different paths, local disks never match); a runtime test with two installations attaching one NFS export, where a file published on one plays by name on the other within 10 s.
  - Result: changed from the plan above. The notice goes over MRR, not the peer connection: rooms deliver it at once and need no joined network, while peer catalogs are pulled on a timer. A notice rescans the whole library rather than one folder: a network library is listed in one recursive call, and on the real NAS each call costs about 11 s whatever its size. The sender is the scan, not each publish path, so every change is covered by one hook. The same NAS reached over NFS by one installation and SMB by another does not match, because the protocol is part of the location. Tests: unit tests for location matching and for a scan sending a notice only on a change; the directory test over real chat sockets (received by the other installations, not the sender, and malformed notices ignored). The two-installation NFS runtime test was not built; Shelf and Corner attach the same NFS export and are the real check, not yet done.
- [x] **30. Cache network on the status page.** Decided 2026-12-21 (see 1.4 Monitoring). The theater advertisement becomes `rt2-theaters/4` and carries a `cache` summary of the sending installation: whether it shares, titles it shares, cache bytes used and allocated, connected peers, relayed peers, upload and download rate in kbit/s, and transfers running. Receivers validate every field as a bounded number. The directory status adds the summary to each installation. The Installations panel of `/status` becomes one row per installation with these columns, and a totals line (cache used of allocated across the network, transfers running). An installation that shares but has no connected peer while another installation shares is a problem on the page. Installations without theaters do not advertise and so do not appear, as before. Tests: unit tests for the summary's validation and for the status field; the browser lab opens `/status`.
  - Result: as planned. The totals line also counts installations whose summary is missing as not sharing. Checked by screenshot against Shelf's real figures plus three sample installations (one stale with no peers, one with no summary). Not checked in the real room: the advertisement now carries about 200 more bytes, and both installations already report MRR "Slow down" on some messages.
- [x] **31. Uploads over tus.** Decided 2026-12-21 (see 1.5 item 2). Found 2026-12-21: uploads to Shelf's public page from Firefox on the LAN failed with `NetworkError` after their first 8 MB chunk, nothing was logged on the server, and the first network error stopped the whole batch. Add `@tus/server` on the server and `@uppy/core` with `@uppy/tus` in the browser. A tus data store over the existing submission tables replaces our chunk protocol: `POST` creates one file in the batch named by the bearer token (metadata: destination, path, contributor name), `HEAD` gives the committed offset, `PATCH` appends through the same staged library writes in blocks of at most 8 MB. Contribution limits are checked as each file is created (file size, batch total, destination, media type). Endpoints: `/files/` on the public port, `/api/files/` on the operator port. The client sends 8 MB chunks (small enough for common proxy limits), retries with backoff, and resumes a reselected file from the server's offset. `web/uploader.js`, the manifest `POST`, the status `GET`, the chunk `PUT` and the last-chunk digest columns go. Tests: unit tests for the store (create within limits, refusals, append and offset, resume after an interrupted `PATCH`, operator auto-approval); the browser lab uploads through Uppy on both pages, including an upload interrupted by a dropped connection that completes by itself.
  - Result: as planned, with these findings. `@tus/server` noticed a client disconnect only through a request error and then never settled its handler, so shutdown hung after any dropped upload: the endpoint now destroys the request when the response closes early and tracks the request until then. Bytes that arrived before a disconnect are committed. Parallel writes wait for one of four slots instead of failing with 429, which the tus client does not retry. The public port allowed 16 connections and dropped the rest at once, which a browser reports as `NetworkError`; idle keep-alive connections count, so a few visitors could reach it. It now allows 128. That may have been the reported failure; not confirmed. The full-disk test can no longer fill the disk during a write (the worker checks space after admission), so it now proves a refused write leaves the stage and offset unchanged and resumes; the worker's rollback after a partial write is unchanged and no longer exercised there. Checked: unit tests, the browser lab (dropped connection recovered without a failure, pause, reload, the same upload resumed), `runtime`, `host-storage-runtime`, `full-disk-runtime` and the SMB runtime. Not run: the integrated WAN lab (ported to tus with curl). Not checked: Firefox, and Shelf's NFS library.
- [x] **32. Full-window browser.** Decided 2026-12-21 (see 1.5 item 8). The user found the public page to be small fragmented panels in one middle column, covered in explanatory text, with drag and drop that did not work from the desktop. `web/browser.jsx` becomes the whole-window layout for both pages; the Theater library header, the Upload card, the separate uploads card and the explanatory sentences go. The window is one drop target that resolves the folder under the pointer. Tests: the browser lab for both pages; screenshots at 1920×1080 and 1280×720 checked by eye; drag and drop from a real desktop file manager in Firefox and Chromium checked by hand, since the lab can only simulate drops.
  - Result: as planned. `Explorer` in `web/browser.jsx` fills the window below whatever sits above it: a toolbar (up, breadcrumb, search, actions), the folder tree at full height on screens at least 768 px wide, the file list with a sticky header, details only while something is selected (the operator's Folder settings button shows them for the open folder), and an upload tray with per-file progress, speed, time left, errors, Pause, Resume, Retry and Clear finished. `useWindowDrop` takes files dragged anywhere over the window, names the folder under the pointer or the reason it cannot take uploads in an overlay, and uploads there; drops onto tree and row elements now only move library items. Operator pending contributions sit above the file list of their folder. The operator shell drops its width limit on the Library page. Checked: unit tests, the browser lab (simulated drop with its overlay), and screenshots of both pages at 1920×1080, 1280×720 and 390 px wide, looked at by eye. Not checked: drag and drop from a real desktop file manager in Firefox or Chromium.

- [x] **33. Plain uploads.** Decided 2026-12-21 (see 1.5 item 2). The user found tus uploads slow and wanted ordinary uploads; most of the slowness was the bandwidth limiter holding NAS writes to the internet upload cap (fixed separately), but the protocol is more than the feature needs. `PUT /files?folder=&path=&by=` on the public port and `PUT /api/files?...` on the operator port take one file, sized by `Content-Length`, and answer `201` when it is in the library (pending, or published for the operator). The server streams the body into a staged file in 4 MB blocks with the same library writes and space reservations as before, and removes the staged file and its row when the request fails or the client goes away. One table, `submission_files`, holds each upload with its folder, library binding and contributor name; the `submissions` and `contributors` tables, batch tokens, the batch size limit setting, `server/public/tus.mjs`, `@tus/server`, `@uppy/core` and `@uppy/tus` go. The browser sends up to three files at once with `XMLHttpRequest` for progress; Pause and Resume go, Cancel and Retry stay. Tests: unit tests for a `PUT` within limits, refusals (size, folder, subfolders, media type), a cut connection leaving nothing behind, operator auto-approval and review; `full-disk-runtime` (a full disk refuses the upload and leaves nothing); the browser lab on both pages, including a connection dropped mid-upload that fails, leaves nothing and succeeds on Retry.
  - Result: as planned, with these changes. The pending file stays in the library's hidden pending area rather than in the destination folder under a marked name: that area is already ignored by scans and peers and approval already links the file into its folder without copying, while a marked name in the folder would need new write operations in every storage backend. A refused upload of at most 64 MB is read to its end before the answer, so browsers show the server's reason instead of a lost connection; a larger one is answered at once and closed. Both ports drop their request time limit for a 2-minute idle limit, so one large file is not cut off. Browsers do not abort a request in flight when DevTools goes offline, so the lab cuts the upload with Cancel instead. The lab now waits for the index before the duplicate scan (a race that was already there). Uploads interrupted by a restart stay listed as uploading until the operator discards them. Checked: unit tests, the browser lab, `full-disk-runtime`, `host-storage-runtime` and the SMB runtime. Not run: the integrated WAN lab (ported to `curl -X PUT`). Not checked: Shelf's NFS library and Firefox.
- [x] **34. One-shot uploads.** Decided 2026-12-21 (see 1.5 items 2 and 5). The user: nobody needs an upload history and nothing needs to track uploads. `submission_files`, `server/public/submissions.mjs` and the `review` job kind go. An upload is staged and checked as media in the hidden pending area as before (so a cut upload leaves no file in a folder), then published into its folder as `<name>.rt2-pending` for a contributor or `<name>` for the operator, without replacing anything; a taken name answers `409`. Scans list marked files apart from media per library (`library.waiting`); `Contributions.pending()` gives them by tree path for the operator view, the duplicate scan and the public ghosts. Approval is the library's no-replace rename, in place; rejection is a `library` trash job. Activity lists uploads still arriving from memory. Ghosts lose the contributor name; the name still goes to chat on arrival. Rename or move a file after approving it, with the ordinary file actions. Tests: unit tests for an upload under the marker, refusals (not media, taken name, size, folder, method), a cut connection leaving nothing, operator upload under its own name, approval announcement, ghosts from the waiting list and duplicate matching of waiting files; runtime, host-storage, full-disk, SMB and NFS runtime tests and both labs ported.
  - Result: as planned. Rejection creates the library's hidden trash folder (`.rovertheater2-trash`), as any delete does. A taken name reads "A file or folder already has that name" on every backend. A staged upload cut by a server crash stays in the hidden pending area; nothing removes it. The integrated lab's upload cap check had downloaded from home B's own LAN, uncapped since only internet traffic is limited; it now downloads from the internet side. Checked: unit tests, the full acceptance run (runtime, large-library, groups, host-storage, progressive, full-disk, Compose persistence, self-update, browser lab, SMB, NFS and WebDAV, storage, integrated lab and four households), the last five after fixes to the tests. Not checked: Firefox and Shelf's NFS library.
- [x] **35. Households.** Decided 2026-12-21 (see 1.1 Households, 1.4 Setup item 5, 2.5). The installation gets one home MRR instance; the theaters' `mrrUrl` goes. MRR sets a sender's name per connection (`nickname:set`, any 1–32 characters, not unique); a client cannot name a single message, so every installation uses the nickname `Theater`, and replies about one theater start with its name. `network.name` defaults to `Installation` and four random characters (the container cannot see the host name) and must be unique in the household. The other instances come from the home session's `interInstances`; the GitHub directory fetch goes. Every feature follows the table in 1.1: chat targeting, `theaters`, `all`, `update`, announcements and shared NAS rescans stay in the household; a request to another household's theater, alone or in a sync group with theaters here, goes to its vote, and a group may then span households (its timing messages stay in the instance where it was named, which every member installation watches, so the group has one clock). The `shared` folder setting goes: with the storage network on, everything is shared with every installation. Tests: unit tests for each row of the table that has code (targeting, `theaters` and `theaters all`, `all` limited to the household, a group across two households after a vote, `update` scope, everything shared with the network on and nothing with it off, duplicate names); the new labs (step 36). Not checked in the lab: real MRR instances and their `interInstances` field, which the latest MRR source has (main 3b12386) but no live instance was read for.
  - Result: as planned, with these choices. A refused vote cancels the whole group. A theater in sync from another household's room is controlled from that room; in its own room, play or shuffle on it takes it back and ends that group. A duplicate installation name shows on the status page as an error; nothing renames it. Shared NAS rescans, `update`, announcements and general replies come only from the household's installations. Checked: unit tests (176), the build, and the runtime and sync-group runtime tests in a local image. Not checked: the integrated and operational labs (step 36 replaces them), real MRR instances and their `interInstances` field.
- [x] **36. New labs.** Decided 2026-12-21. `lab/` and the runtime tests written for its stages are deleted and replaced by labs built for the product as it is now; unit tests (`test/*.test.mjs`) stay. One runner (`lab/run.py`, with `--quick` and `--publish` as now) with these stages: unit tests and build; one installation with real mpv (play, queue, folders, streams, uploads and approval, file manager operations, full disk); one stage per storage adapter, each running the same contract test against its fixture (step 40); the browser lab on both pages; households: two MRR servers from the image the real instances run (`ghcr.io/legop3/multiroombarover:latest`), each with an inter-instance directory listing both, household A with two installations on one LAN, household B on the other instance reaching A over an open port, checking the table in 1.1 with real hidden messages, send limits, nicknames and votes between instances; Compose persistence, self-update and publish. The largest run (`--desktop`) runs the households' theaters with real mpv windows on the operator's desktop, so sync and playback can be watched; the gate stays headless. Still simulated: the live public instances and real home internet stay unverified (1.8). Decided 2026-12-21: the user allowed lab windows on their screen. Each later step adds its checks to these stages.
  - Result: `lab/households/run.py` replaces the integrated, operational and field labs, which used a simulated MRR; `lab/run.py` replaces `lab/acceptance.py`. The MRR servers are configured through MRR's own configuration module (public URL, inter-instance directory, profile name, an administrator), since the image has no setup command; the viewer logs in as that administrator to open each room. 20 checks, all passing headless and with `--desktop` (three mpv windows on the operator's Wayland desktop, drawn without the GPU): rooms open, each instance's session lists the other, one nickname `Theater`, `theaters` and `theaters all`, targeting, `all`, a vote for another household's theater, a sync group across households after a vote, `update` scope, sharing with the network on, off and on again, duplicate names, hidden messages from every installation, and the upload cap (973 kbps measured against 1000). Found and fixed: a list of names could not include another household's theater (6874a44). The one-installation stage is the existing runtime tests run in the image (they test the product as it is), and the storage stages stay as they are until step 40 gives them one contract test. Gone with the old labs: network faults, public IP changes and the 10- and 20-installation sustained profiles. Not measured: dropped sends under MRR's send limit (step 37 counts them). With the network turned off, a file another installation already cached stays playable there; that is expected.
- [x] **37. One MRR envelope and outbox.** Decided 2026-12-21 (see 2.5). Today four hidden protocols (`rt2-theaters/4`, `rt2-storage/4`, `rt2-room-groups/1`, `rt2-library-change/1`) each have their own format, version, validation, expiry and send pacing. They become one envelope `{p:'rt2/5', node, kind, ...}`: `presence` every 15 s (installation, household, theaters, cache summary, IPFS address), `group` (sync status and timing, sent in the instance where the group was named) and `library-change` (home instance only). One validator per kind, one expiry for presence (90 s). `mrr/connection` gets one outbox per instance with MRR's send limit (five messages per eight seconds per connection), priorities (group, reply, presence) and dropped sends counted in the status and diagnostics. Older protocol versions are ignored. Tests: unit tests for each kind and for the outbox under a burst; the household lab. Not checked in the lab: real MRR rooms.
  - Result: as planned, in `mrr/envelope.mjs` and `mrr/connection.mjs`; `mrr/discovery.mjs` is gone. Choices: storage peers ride in the presence (up to four repositories), so the cache network no longer joins rooms or announces itself, and an installation with no theaters sends presence but never answers chat. The outbox drops messages that waited over 30 s or overflow a 32-message queue; drops show as a room error (and so in diagnostics) and on the status page. Its send window uses real time, whatever clock the rest of the program is given. Checked: unit tests (178), including the outbox under a burst and every kind's validator; the household lab, 21 checks against the real MRR image, with no message dropped at the send limit (171 hidden messages from three installations in room A). Not checked: the live public instances.
- [x] **38. One cache location.** Decided 2026-12-21 (see 1.4 Sharing item 2). The cache uses one location per installation: storage slots, placement across locations, sibling reclaim and per-volume accounting go from `cache/`. The location keeps its allocation and free-space reserve. Tests: unit tests for admission, reserve and reclaim with one location; the household lab.
  - Result: as planned. `config.cache` holds the one location (a path or a NAS remote, its allocation and free-space reserve); slots, placement and fallback across locations, sibling reclaim, the cross-location existing-copy path and per-drive totals are gone. With one repository its ports are fixed, so only 4001 is forwarded, mapped and advertised, and presence carries at most one storage peer. The operator page has one cache card with a change-location action that starts an empty cache at the new place. Checked: unit tests (177), including admission, the reserve with other writes on the disk, reclaim before refusing, and an offline cache; every lab stage. The first full run failed the host-storage and storage runtimes, which still used the old shapes, and showed that a cancelled copy reported the stream's abort instead of its reason; after the fix both stages passed against a rebuilt image.
- [x] **39. No NAT traversal.** Decided 2026-12-21 (see 1.4 Sharing item 4). `router-mapping.py`, the relay and reachability probes in `relay_plugin.go`, the public address checks and their settings go. Installations on one LAN find each other on the LAN; others dial the address and port the operator gives. Whether LAN discovery can be Kubo's own instead of `theater-lan.py` is checked in this step. A peer that cannot be reached is a problem on Home and the status page. Tests: the household lab (LAN and open port; a closed port shows the problem).
  - Result: as planned. `router-mapping.py`, the relay service and reservations, the reachability probes, Kubo's UPnP, relay client, hole punching and AutoNAT, and the `relay` and `autoMapping` settings are gone; `relay_plugin.go` is now `kubo_plugin.go`. `network.publicAddress` (host or host:port) is the only address an installation advertises. An online installation still not connected after 90 s gets an error in the network status (so on Home) and counts as unreachable in the cache summary shown on the status page. LAN discovery stays in `theater-lan.py`: the application runs on a Docker bridge network, where Kubo's mDNS cannot reach the LAN; the helper now also reports the LAN address for the forwarding instructions. Part 1 Setup item 1 said "how many are relayed"; it now says how many it cannot connect to. Checked: unit tests (175); the household lab, 24 checks against the real MRR image: A2 connects to A1 at its LAN address, B1 connects to A1 through router port 4100 forwarded to 4001, and A2 and B1, which cannot reach each other, both show the problem on Home and the status page. Not checked: real home routers and internet.
- [x] **40. Storage adapter modules.** Decided 2026-12-21 (see 1.4 Library item 1, 2.4). Each kind of storage becomes one module under `server/storage/adapters/` that declares its protocol, its settings fields, its LAN discovery (service types) and what it can do (read, write without replacing, rename, trash), and implements one interface: list, stat, read a range, and, when it can write, the staged writes. The settings form, discovery, scanning, playback and library operations use only the interface and the declared abilities, so adding or removing an adapter touches nothing else. Adapters: local and host paths, SMB, NFS, WebDAV, SFTP, FTP. Whether WebDAV, SFTP and FTP can write without replacing an existing file is decided per protocol in this step; one that cannot stays read-only. The contract test in the labs runs against every adapter. Tests: the contract test per adapter; unit tests for the registry.
  - Result: as planned. Adapters: `local`, `host`, `smb`, `nfs`, `webdav`, `sftp`, `ftp`; FTPS and S3 are gone. WebDAV, SFTP and FTP stay read-only (2.4 gives each reason). `GET /api/storage/adapters` feeds the add-library form and the connection settings; the LAN discovery helper browses the service types the adapters declare; the server sends each location's label and write ability, so the web code names no protocol. `test/storage-contract.mjs` passed against Samba, UNFS3, rclone's WebDAV and SFTP servers, pyftpdlib (added to the NFS fixture, as the image's rclone has no FTP server) and the host worker; SFTP refuses a wrong host key. The full lab run passed except a new unit test that read `web/`, which the image lacks; fixed and checked in the image. Server and web code grew by about 180 lines, the declarations that replace the protocol branches.
- [x] **41. One peer catalog.** Decided 2026-12-21 (see 2.2). Each peer is pulled twice today, the replica catalog and the original-source catalog, with separate versions, validation and expiry. They become one catalog per installation: every file it offers by tree path with size and modification time, its CID once hashed, and the CIDs of the cache copies it holds. It offers everything it has (1.4 Sharing item 1). `library/catalog` merges it with the files here into entries with sources. An entry with no reachable source is dropped from every view. Tests: unit tests for validation and merging (shared NAS, same CID, same name with different content shown with installation names, unreachable entries hidden); the household lab.
  - Result: as planned. One catalog file, `rt2-catalog.json` version 7, over one libp2p protocol `/rovertheater2/catalog/7`: entries `{id, name, size, mtime, cid, hash, copy}`. Peers' catalogs live in memory and drop out when the peer goes offline; the `catalog_providers` table and the verified column are gone (`catalog_content` holds only content checked here). The library's `available` field and the Offline filter went with the hidden unreachable entries. Unit tests and the storage, browser and household labs passed (the household check that read `available` was rewritten). Server and web code shrank by about 140 lines.
- [x] **42. One path from library to player.** Decided 2026-12-21. `library.open(entry, {signal, progress, intent})` returns `{url, release}` for any entry: a file attached here, a cache copy here, or a transfer from a peer. `resolveRequest`'s `local`, `shared` and `original` branches and the `kind` of library queue rows go; a queue row holds the entry and sources are chosen when it plays. YouTube and links keep their own branches. Tests: unit tests for source choice and fall-through; the one-installation and household labs.
  - Result: as planned. A library request is `{kind: 'entry', relative, size, cid, prefer}`; `library.open` finds the entry in the catalog when it plays and tries its sources with `prefer` first, falling through on failure. Unit tests, the runtime, large-library, progressive and groups runtimes and the storage and household labs passed. Server code grew by 16 lines: finding the entry again at play time and falling through are new.
- [x] **43. Merged folders in the file manager.** Decided 2026-12-21 (see 1.4 Sharing item 1). `GET /api/library/directory` takes a tree path and lists the entries attached here plus the merged catalog's entries and folders under it, with a Where column (installation and, for another household, its name). Rows from elsewhere are read-only: open, play, queue, preview through `library.open`, copy here. The public page stays limited to this installation's public folders. Tests: unit tests for the merged listing; the browser lab with a second installation.
  - Result: changed in two ways. A separate `GET /api/library/elsewhere?path=` lists the merged catalog's folders and entries with no source here, with Where (the installation, and for another household that household's name), so the per-library directory listing keeps its paging and versions; the file manager merges both. To tell households apart, presence now names the installation's home instance: the room a presence arrives through does not say which household sent it. Rows from elsewhere are read-only and preview through `library.open`; the file manager has no play or queue buttons for any row (chat plays them), and copying here is step 44. The household lab checks the listing across households in place of a second installation in the browser lab. Unit tests, the browser lab and the household lab passed. Server and web code grew by about 60 lines, the new listing, preview and household name.
- [x] **44. Copy to this installation.** Decided 2026-12-21 (see 1.4 Library item 5a). A `library` job action `copy`: read the entry through `library.open`, write it into a writable folder with the staged writes and space reservations, check its SHA-256 when a hash is known, publish without replacing. Activity shows progress, cancel and retry. Started from the menu, the toolbar, or by dragging a remote row onto a folder here. Tests: unit tests for the job; the browser and household labs.
  - Result: as planned, with one difference: the copy does not hold the library lock while it downloads. Like a replay it is staged in the destination, bound by identity, so other file operations go on meanwhile. "Copy here" copies the selected files into the folder on screen, keeping their tree path; dragging them onto a folder copies them there. The job runner gained a per-job stop, so Activity offers Cancel while a copy runs and after it fails; cancel removes the staged file. Unit tests cover the copy, a refused replacement, a hash mismatch and cancel during and after a failure. The household lab copies A1's file into B1 and compares SHA-256. The browser lab passed but has no second installation, so it does not exercise the copy buttons. Server and web code grew by about 120 lines, the new job.
- [x] **45. Play while downloading.** Decided 2026-12-21 (see 1.4 Sharing item 1a). Inside `library.open`, a transfer from a peer returns a loopback URL at once that serves ranges as they arrive and waits for a range not yet received; a seek far ahead moves the transfer there first. The bytes come through our own admitted transfer, not Kubo's gateway, which an earlier feasibility test rejected (it bypasses storage admission, has no per-CID authorization, and originals have no verified blocks). A file becomes a verified cache copy only once complete and checked. This step adds code. Tests: unit tests for ranges over a partial file and seek ahead; the household lab measures time to first frame and a seek past the received part. Not checked in the lab: real home internet.
  - Result: as planned, for a peer's original and a peer's cache copy, when the player needs it now; a prefetch, or a cache on network storage, still waits for the whole file. When the last player stops before the end, the transfer stops and nothing is kept; a file that arrives whole goes through the cache's usual import, which checks it. A copy to this installation (step 44) reads through the same URL. The household lab played a 120 s file only A1 had on B1 over A1's 1 Mbit/s upload: first frame at 6.8 s (the whole file needs 46.8 s), a seek to 1:00 played at 7.3 s (a sequential transfer reaches it at 23.4 s), then the cache had a verified copy. Server code grew by about 210 lines, the partial file and its server. Not checked: real home internet.
- [x] **46. Request queue in memory.** Decided 2026-12-21 (see 2.3). The user: the queue does not need to survive a restart. Each player keeps its queue as an array; the `requests` table and `Store.queue`, `enqueueMedia`, `enqueuePlaylist` and `removeRequest` go. Immediate requests still go first and replace earlier immediate ones; the 200-item limit stays. Tests: unit tests for queue order, immediate replacement and the limit; the runtime and groups-runtime labs.
  - Result: as planned. A player replaced by a settings change hands its queue to the new one. Unit tests, the runtime and groups-runtime labs and the household lab passed. Server code shrank by 36 lines.
- [x] **47. Writable when the storage allows.** Decided 2026-12-21 (see 1.4 Library item 1a). The `writable` root setting, the Allow writes checkbox and every message that tells the operator to turn it on go. A library is writable when its adapter can write and its last check (`info()`, which already tests writing) succeeded; the library page shows read-only with the reason (the kind of storage, or the server refused). Everything that asked `root.writable` asks the library's checked state. Tests: unit tests for config without `writable` and for a refused write showing read-only; the SMB, NFS and host runtimes with a read-only share or folder; the browser lab.
  - Result: changed in two ways. `info()` did not test writing (the SMB worker reports every share writable), so each scan makes a real test write instead: it creates and removes a staged file in the library's reserved pending area. The library page shows Writable, or Read-only with the reason (the kind of storage, or what the storage said). Which library takes new files in a folder is now chosen from this checked state when a contribution or replay folder is bound, not when the configuration is validated: the kind of storage alone cannot tell a read-only SMB share from a writable one at the same folder. A library added in a save is checked by its first scan, so a contribution folder on it is set in a later save; the browser and Compose labs now do that. Unit tests, the host, SMB (a read-only Samba share) and NFS/WebDAV runtimes, the runtime, groups, large-library and full-disk runtimes, Compose persistence, the storage, browser and household labs passed. Server and web code grew by 15 lines, the test write.
- [ ] **48. Folder settings in the folder.** Decided 2026-12-21 (see 1.4 Library item 8, 2.2). `config.folders` and its validation go. Each folder's settings are a file in the reserved namespace inside it, written through the adapter's staged writes as a new numbered version, the old one removed after; the scan reads the newest. Inheritance and `folderPolicy` work from the scanned settings. Moving or renaming a folder carries its settings, so the rule that blocks moving a contribution or replay folder goes. Two contribution or replay settings that conflict (two replay folders, after a move or from another installation on the same storage) are a problem on Home, and the first by path wins. A shared NAS shares its folder settings. Tests: unit tests for reading, writing and inheritance; moving a folder keeps its settings; a read-only folder cannot take settings; the SMB, NFS and host runtimes; the browser lab.

### 3.3 Definition of done

1. Every feature in Part 1 works through the shared models: library tree and catalog, jobs, storage adapters, MRR layer.
2. No code outside `library/catalog` merges sources. No code outside `jobs/` implements staged, verified publishing or crash recovery. Nothing outside `chat/` parses chat text.
3. `python3 lab/run.py` passes on the final commit, and the report names that commit and image.
4. The checks in 1.8 are listed as outstanding, not claimed.
