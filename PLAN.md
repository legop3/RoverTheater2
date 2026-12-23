# RoverTheater2: finished product and consolidation plan

This file is the single source of truth for what RoverTheater2 is, how it is built and what work remains.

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
1. Several theaters per installation, each with its own screen and audio output. An installation belongs to one MRR instance, its home, set once for the installation; all its theaters are in that instance. Decided 2026-12-21: no installation runs theaters for two instances. Every configured theater runs: there is no on/off switch, and a fresh installation has no theaters. Decided 2026-12-21.
2. Per theater, separate choices of which MRR modes allow viewer requests and which allow autoplay.
3. Headless installations: no theaters, storage and sharing only.

**Library**
1. Attach folders on this computer, any host path, and the network storage people run at home: SMB (Windows, Synology, QNAP, TrueNAS, Unraid), NFS, WebDAV (Nextcloud, Synology, QNAP), SFTP and FTP. Each kind of storage is one adapter module; adding or removing one touches nothing outside it. Decided 2026-12-21.
2. Find NAS devices on the LAN automatically and fill in everything that can be known: the address, each kind's usual settings, the shares or exports (opened when there is only one) and, for NFS, the owner of the chosen folder as the user and group. Decided 2026-12-22.
3. Mount each attached library somewhere in the one library tree (see 2.2).
4. Browse, search, sort and preview across the whole tree.
5. Organize: create folders, rename, move, batch rename with preview, move between libraries, delete to trash and restore.
5a. Copy a file another installation shares into a writable folder here, as a permanent copy. Decided 2026-12-21.
6. Find duplicates by content.
7. Add a stream: paste a URL, choose a name and folder; the theater checks it once and writes a `.m3u` file there. From then on it is an ordinary library file.
7a. Upload files from the operator UI into any writable folder, by drag and drop or a file picker. Uploads use the same path as contributions and land under their own name, without review. Decided 2026-12-20.
7b. The library is managed in a file manager: a folder tree, a sortable file list with multi-select, a details panel, drag and drop to move, and a right-click menu. Decided 2026-12-20. Decided 2026-12-22: it behaves like a desktop file manager (Explorer, Finder), as specified here, and the public page is the same component with fewer actions (1.5 item 1). The user found the file manager growing by one requested feature at a time; this is the whole behavior, built once.
   - List: Name, Size, Modified and Where columns; click a header to sort, drag its edge to resize; widths and sort are remembered by the browser. A folder or search of tens of thousands of files scrolls smoothly, with no pages. Uploads waiting for approval show as ghosts (1.5 item 5); the replay folder carries a "replays" note.
   - Selection: click selects one; Ctrl or Cmd click toggles; Shift click selects a range; dragging a rectangle from empty space selects what it touches; Ctrl+A selects all; Escape clears. A refresh keeps the selection of items that still exist.
   - Keyboard: arrows move the focus and Shift extends the selection; Home, End, Page Up and Page Down; Enter opens a folder or previews a file; Backspace or Alt+Up opens the parent; Alt+Left and Alt+Right go back and forward; F2 renames; Delete moves to the trash after one confirmation; Ctrl+C, Ctrl+X and Ctrl+V copy and move between folders; typing a name's first letters jumps to it; Ctrl+F or / focuses search; Shift+F10 or the menu key opens the context menu.
   - Rename happens in place in the list: Enter saves, Escape cancels, and the name is selected without its extension. Renaming several files keeps the batch rename dialog.
   - One menu for each kind of target (a file, a folder, several items, empty space), the same on right-click, on a long press on touch screens and in the toolbar. An action that does not apply is shown disabled, with the reason on hover (another installation's file, read-only storage).
   - Folder tree: loads lazily, follows the open folder, expands and collapses with the arrow keys, and takes drops.
   - Drag and drop: items dropped on a folder in the list, the tree or the folder path move there, or copy when Ctrl is held or the items are on another installation. Files and folders dropped from the computer upload (1.5 item 8).
   - The open folder is in the page's URL, so reload, the browser's back and forward buttons and a pasted link return to it.
   - The details panel, preview, upload tray and window drop stay as they are (1.5 item 8).
1a. A library is writable when its storage accepts writes: the adapter can write without replacing and the server allows it. There is no switch. Storage that refuses writes is read-only, with no workaround. Decided 2026-12-21.
8. No folder settings. The installation has one replay folder, a tree path in its configuration that the operator picks from a folder's right-click menu (Save MRR replays here). Moving or renaming that folder does not carry the setting along. There are no settings for public listing, public download or contributions: the public page shows the whole library and takes uploads into every writable folder (1.5). Decided 2026-12-22.
9. Review contributions in place in the tree: preview, approve or reject, singly or in batches, then rename or move with the ordinary file actions. Duplicates are flagged.
10. One Activity view for all long-running work (moves, transfers, uploads, cache copies), with progress, failure reason, retry, cancel and discard.

**Sharing and cache**
1. With the storage network on, every installation shares everything it has with every other installation, with no per-folder choice; with it off, it shares nothing. Decided 2026-12-21. All of it merges into one library. Opening a folder in the file manager lists the files every connected installation shares under that path next to the ones here, each with the installation it lives on; other installations' files can be played, queued, previewed and copied here, never renamed, moved or deleted. Viewers search, play and autoplay from the same merged library. A file that no reachable installation or cache can supply is hidden. Decided 2026-12-21.
1a. A title held by another installation starts playing while it downloads. Decided 2026-12-21.
2. Contribute disk space to the distributed cache, one location per installation with an allocation and a free-space reserve, so titles stay playable when their owner is offline. Decided 2026-12-21: one location, not several.
3. One upload bandwidth limit for everything the installation sends to the internet. Traffic to private and link-local addresses (the LAN, its NAS, theaters and installations on the same LAN) is not limited.
4. Installations reach each other on the LAN, or over the internet when the operator has opened the IPFS port. Each installation's presence lists the addresses to dial it at, in order: the host's LAN IPv4 addresses, its home MRR server's host on port 4001, then the address the operator entered. There is no UPnP, relay or other NAT traversal; an installation that cannot be reached is a clear problem on Home and the status page. Decided 2026-12-21.

**Monitoring**
1. A status page for an always-on screen shows the whole theater network in the style of the theater status screen: each connected MRR room with its theaters (installation, title, state, progress, sync group), every installation with when it was last heard from and its part in the cache network (titles it shares, cache used of its allocation, connected peers and how many it cannot connect to, upload and download rate, transfers running), and problems anywhere. Every installation shows nearly the same page. Decided 2026-12-20; cache network added 2026-12-21.
2. A page for one theater, for the laptop screen beside its display: `/status/<theater id>` on the operator port shows that theater in the status page's style, larger: title, state, time played and left with progress, its sync group, what is up next (the queue, or autoplay), its MRR room, and its problems. Each theater on the operator Theaters page has a button that opens it. Decided 2026-12-22.

**Setup**
1. Deploy by pasting one Compose file.
2. Web setup detects screens and audio devices. The operator enters the home MRR instance; the others come from its session.
3. Self-update. Decided 2026-12-20. The chat command `update` and a daily check (an hour set by the operator, default 04:00 host time, can be turned off) pull the published image. With no new image nothing restarts and nothing is interrupted. With one, the command updates right away; the daily check waits until no theater is playing a viewer request (autoplay does not count). Home shows the running version, the last check and its result.
4. Diagnostics. Decided 2026-12-20. `GET /api/diagnostics` on the operator port returns everything needed to debug an installation from another machine on the LAN: version, uptime, a problem log (every error any subsystem reports, with where, first and last time and count; crashes, unhandled rejections and warnings), the recent chat log (each command, who sent it, and the reply), the full status and the configuration with credentials removed. `lab/diagnose.py <host>` prints it. The Home page shows the problem count and the latest problems, so nothing fails silently.
5. Names. Each installation has its own name, required and distinct among connected installations; the file manager, the status page and Activity use it to say where something is. In chat every installation speaks under one bot name, `Theater`, so the room sees one bot whichever installation answers; a reply about one theater starts with that theater's name. Decided 2026-12-21: two installations had been given the same name because a reply from one about the other's theater read as the wrong installation answering.

### 1.5 Contributors and the public site

1. A public page, separate from the operator UI, for browsing the library and uploading files or whole folders, or adding a stream by URL. It shows the same merged library as the operator's file manager. The only difference in what it allows: a contributor's upload waits for approval, an operator's lands at once; contributors cannot rename, move or delete. Decided 2026-12-22.
2. Each file uploads in one plain HTTP `PUT` with its bytes as the body, the way ordinary web pages upload: no upload protocol, batches or tokens. An upload is one shot: nothing about it is recorded once its request ends. A contributor's file lands in its folder under its name plus the pending marker `.rt2-pending`, which scans list apart from media, so playback, the catalog and peers ignore it; approval renames it to its name in place, rejection moves it to the trash (restorable from Activity). Operator uploads land under their own name. A file never replaces another: an upload whose name is taken is refused, and so is an approval. An interrupted upload is removed and is sent again from the start. The only size limit is per file. Uploads are not inspected and may be any file; the operator's review is the check. A file that is not media is kept like any other but never plays or shows in the catalog. Decided 2026-12-21. Decided 2026-12-21, replacing tus; one-shot with the marker decided 2026-12-21.
3. A contributor uploads into any folder backed by a writable library of this installation, and may create subfolders. Decided 2026-12-22.
4. The public page lists, searches, previews and downloads every file in the library, including other installations' files, which stream through Kubo as playback does. The public port is the one operators expose to the internet, so the whole library is downloadable by anyone with the link. Decided 2026-12-22.
5. Pending uploads are never visible to peers or playback until approved. The public page shows each fully uploaded, unapproved file as a ghost in the folder it will land in: name, size and "waiting for approval", with no download or preview. A rejected file disappears. Decided 2026-12-21.
6. The public page is a file browser first: open a folder, then upload into it by dropping files or folders or with an upload button, the way a file-sharing site works. Folders that accept uploads say so; uploading starts at once with per-file progress, and arrived files show in the folder as waiting for approval. A contributor may give a name, remembered by the browser. Decided 2026-12-21.
8. The browser fills the window: a toolbar with the folder path, search and actions; the folder tree on the left at full height; the file list taking the rest; details on the right only while something is selected; uploads in a tray along the bottom with each file's progress, speed, time left and errors. Dropping files anywhere in the window uploads them into the folder under the pointer, or the open folder, with an overlay that says where they will go or why they cannot. No explanatory paragraphs: labels and short state words only. The operator Library page uses the same layout. Decided 2026-12-21.
7. The theater announces contributions in MRR chat in every room where this installation has a theater: who contributed what when the files arrive, then what was approved. Announcements are grouped by contributor and folder and sent at most once a minute, so a batch of files is one message. Operator uploads are not announced. Decided 2026-12-21.

### 1.6 Replays

When MRR reports a finished replay, it is saved into the installation's replay folder, in a folder per rover or camera from the replay's sources (several sources: their names joined with ` + `), as `<local date> <time> <title>.mp4`. MRR's default title (`Replay: <source>`) is left out; a requester's own title is kept. The video is written straight into that folder under a hidden `.part` name and renamed when it is complete, with a number added if the name is taken; a duplicate notification is ignored. A failed download is retried twice and then reported in Problems; a replay arriving while the installation is down or restarting is lost. Decided 2026-12-20, simplified 2026-12-23; earlier replays stay where they are.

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

Each container exists to separate privileges. Keep all five.

| Container | Why it is separate |
|---|---|
| `theater` | Main app: operator UI, public site, peer serving, SQLite, Kubo, and mpv in the host's desktop session. No host files. Decided 2026-12-23 (step 64). |
| `mounts` | Only process that mounts: host folders by bind mount, NFS and SMB with the kernel clients, WebDAV, SFTP and FTP with `rclone mount`, all under one shared folder the `theater` container sees live. Has `CAP_SYS_ADMIN` and `/dev/fuse`, no network but the LAN, no database. Decided 2026-12-22 (step 54). |
| `bandwidth` | Only process with NET_ADMIN. Enforces the upload limit on internet-bound traffic. |
| `lan-discovery` | Only process on the host network. mDNS. |
| `updater` | Watchtower (the maintained fork), limited to this stack by label. Only process with the Docker socket. It updates when the theater calls its HTTP API (the `update` command, the daily check); there is no rollback, because an older version cannot open a database a newer one has changed. Decided 2026-12-22 (step 53). |

### 2.2 The library tree

This is the central model. Every library feature reads and writes through it.

- **Mounts.** Each attached library is mounted at a path in the tree (for example `/Movies` → NAS share, `/Movies/Animated` → local disk). The UI shows one tree, not a list of libraries.
- **Merging across installations.** Shared folders from peers merge into the same tree by path. Two installations with `/Movies` produce one `Movies` folder. Files with the same verified content collapse into one entry with several sources. A peer's file with the same path and size as a file in an attached library here is the same file on a shared NAS; it joins that entry, so the local read wins and the peer is a fallback. A cache copy held under an old name (the file was since moved or renamed) is dropped when the same content is available under a live name. Same path with different content: both entries appear, each disambiguated by the installation name.
- **Identity.** A file's identity is its CID, from adding it to Kubo's filestore: Kubo reads the file once and keeps only references to its blocks, never a copy. Before that, its provisional identity is (installation, mount, path, size, mtime). Adding runs in the background. Merging across sources happens only on CIDs. A file that changes or moves is added again; an unchanged size and mtime is not read again. Decided 2026-12-22 (step 56).
- **Replay folder**: `replayFolder` in the configuration, a tree path or none (1.4 Library item 8). Nothing is written into library folders besides media and pending uploads. Decided 2026-12-22.
- **Pending contributions** are files in their destination folder under the pending marker. The last scan lists them per library apart from media; the operator's tree view shows them above the folder's files, the public page as ghosts, and nothing else sees them.
- **One catalog module** answers every question: search, folder resolution, autoplay pick, browse page, public listing, peer advertisement. Nothing else merges sources.
- **Search.** One search function serves chat, the operator browser, the public page and theater names. It is MiniSearch (BM25 ranking, prefix and typo matching), not a hand-written scorer. The catalog keeps one index of entry names and updates it when entries change; theater names use a throwaway index. A name is indexed as its title (file name without extension) and its folders, split into words and into letter and number runs (`Cars3` → `cars3`, `cars`, `3`), with case, accents and leading zeros folded; the title also gets a form without spaces from each word onward, which a query typed without spaces matches (`donutplains`, `hellodolly`). A search runs without typos first. Its results are confident. Only when it finds nothing does it run again allowing typos, and those results are marked as close, so a caller can suggest instead of act (1.7 rule 6).
- **Shared storage.** Two installations can attach the same NAS location. When a scan finds that a network library's contents changed (an approval, upload, replay or move here, or a change by anyone else), the installation sends a hidden message to the MRR rooms where it has theaters. The message carries SHA-256 hashes of the library's location (protocol, address and path) and of each folder enclosing it, never the location itself. An installation with a network library at the same location, or one enclosing or enclosed by it, rescans its libraries on its next tick instead of at the next scheduled scan. Host folders never match.

### 2.3 Jobs

Work that changes files is a durable job in one table:

```
jobs(id, kind, scope, state, data JSON, error, retry_at, created, updated)
```

- Kinds: `library` (move, transfer, trash, restore, discard). Replays are not jobs (1.6). Approving an upload is a rename and rejecting it a `library` trash.
- A kind's handler reads its plan from `data`, saves after each step it must not repeat, and returns or throws. The steps use the storage adapter's operations: stage, append, inspect, publish without overwriting, clean.
- The runner (`server/jobs/runner.mjs`) owns state, errors, automatic retry for kinds that allow it, one job per kind at a time, and shutdown. Each second it resumes interrupted jobs and due retries.
- States: queued, running, failed, done, cancelled. A job interrupted by shutdown stays running and resumes at the next start.
- The Activity view reads this table through `jobs.activity()`. Each kind's `describe(job)` gives its title, progress and the actions it offers (retry, restore, discard, cancel); `act()` carries them out. Uploads still arriving and cache transfers are shown beside the jobs.
- Not stored at all: the request queue. Each theater's queue is a list in its player; a restart empties it. Decided 2026-12-21.
- Not jobs: cache transfers and cache leases. They change only the cache or nothing, and are safe to lose on restart, so they stay in memory.

### 2.4 Storage adapters

Decided 2026-12-22 (step 54): every library and the cache location is a folder. The `mounts` container mounts each one under `/media/mounts/<id>`, shared live with the `theater` container, so scanning, reading, writing, publication and Kubo see ordinary paths. There is one remote-access implementation (the filesystem) and one publication implementation (`storage/files.mjs`).

Each kind of storage is one module in `server/storage/adapters/`, and `server/storage/remote.mjs` is the only file that lists them. Nothing outside the adapters names a protocol; a unit test checks this. An adapter declares its protocol, name, settings fields (key, label, secret), its LAN discovery (DNS-SD service types, WS-Discovery), `draft` (a complete connection with the usual settings, for a found server or an empty form), `validate`, `label`, `location`, and how to mount it (the mount command and options for the `mounts` container). Browsing a server for its shares or exports before it is mounted is the adapter's `list`. The operator page builds the add-library form from these declarations (`GET /api/storage/adapters`).

| Adapter | Mounted by |
|---|---|
| host | bind mount of the host path |
| smb | kernel CIFS client |
| nfs | kernel NFS client |
| webdav, sftp, ftp | `rclone mount` |

A library is writable when a test write without replacing succeeds on its mount: exclusive create, then `link` to publish, which fails on an existing name. Kernel NFS and SMB mounts are expected to pass; a mount where `link` is refused is read-only. `rclone mount` libraries stay read-only (rclone cannot write without replacing). `smb-library.py`, `nfs-client.c`, `host-storage.py`, `nas.mjs`, `remote-objects.mjs` and the per-protocol publication code go.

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

Hidden coordination messages share one envelope format: one presence message per installation (its theaters, cache summary and cache network addresses) and event kinds for sync groups and library changes. The envelope is plain JSON: MRR's profanity filter skips hidden messages. Every send goes through one outbox per room, which keeps within MRR's limit of five messages per eight seconds per connection, sends sync timing first, then chat replies, then presence, and records what it drops. All subsystems use one set of rooms.

### 2.6 Source layout

```
server/
  main.mjs, installation.mjs, store.mjs, config.mjs, diagnostics.mjs, update.mjs
  http.mjs      router, JSON bodies, assets and byte ranges for every listener
  operator.mjs  the private operator API as one route table
  mrr/       connection, envelope, directory, groups, consent, announcements
  chat/      grammar (command table, parser, help), resolve (titles, folders, theaters)
  theater/   player, screen (status overlay, visualizer), autoplay, youtube, modes
  library/   tree, catalog, scan, duplicates, reader, stream
  jobs/      runner, kinds/library, kinds/replay
  storage/   adapters, mounts, paths, boundaries, files (every library write), local, remote
  cache/     network, ipfs (Kubo), transfers
  public/    public listener, uploads, contributions, manifest
  peer/      peer listener (catalog exchange, original serving)
  desktop/   display detection, hardware setup
  sidecars:  mounts.py, lan-discovery.py, shaper.sh, yt-dlp.sh, kubo_plugin.go
web/
  operator/  overview, theaters, library, files, settings, review, network, activity, storage-browser
  main.jsx, ui.jsx, upload.jsx, browser.jsx, library.jsx, status.jsx
```

---

## Part 3: Work plan

### 3.1 Rules

1. Work on `main` in small commits. Each commit leaves the unit tests passing, and the runtime tests for the area it touches.
2. When a step replaces something, delete the old code in the same step. Nobody uses this software, so backward compatibility and migration are never needed, now or later: no shims, no legacy branches, no config or database migration, no old-version peer support. Old application state may simply be discarded. The one thing that must survive is the operator's attached original files, which startup and cache pressure must never modify.
3. No new features beyond Part 1. No new parallel subsystems. If something needs a new concept, it goes into this file first.
4. Each step should leave less code than it found. When it can't, the commit message says why.
5. Tick the checklist below at the end of each step.

### 3.2 Steps

Finished steps are one line each; what they did is in git history.

- [x] **0. Docs.**
- [x] **1. Catalog and library tree.**
- [x] **2. Jobs.**
- [x] **3. Storage adapters.**
- [x] **4. MRR layer and chat.**
- [x] **5. Theater.**
- [x] **6. HTTP and UI.**
- [x] **7. Tests.**
- [x] **8. Finish.**
- [x] **9. Complete the target layout (2.6, 2.7).**
- [x] **10. Links and YouTube through `play`.**
- [x] **11. Streams are library files.**
- [x] **12. One set of library components for operators and contributors.**
- [x] **13. Live check on real hardware and a real MRR server.**
- [x] **14. GPU video on Intel and AMD.**
- [x] **15. Library file manager.**
- [x] **16. Release from the developer machine.**
- [x] **17. Field test on two machines.**
- [x] **18. yt-dlp status and update rate.**
- [x] **19. Theater network status page.**
- [x] **20. Organize SMB and NFS libraries.**
- [x] **21. Self-update.**
- [x] **22. Diagnostics.**
- [x] **23. One operator UI.**
- [x] **24. Contribution page and announcements.**
- [x] **25. Ghost files.**
- [x] **26. Uploads over plain HTTP.**
- [x] **27. One search.**
- [x] **28. Slot-filling chat parser.**
- [x] **29. Shared storage rescan.**
- [x] **30. Cache network on the status page.**
- [x] **31. Uploads over tus.**
- [x] **32. Full-window browser.**
- [x] **33. Plain uploads.**
- [x] **34. One-shot uploads.**
- [x] **35. Households.**
- [x] **36. New labs.**
- [x] **37. One MRR envelope and outbox.**
- [x] **38. One cache location.**
- [x] **39. No NAT traversal.**
- [x] **40. Storage adapter modules.**
- [x] **41. One peer catalog.**
- [x] **42. One path from library to player.**
- [x] **43. Merged folders in the file manager.**
- [x] **44. Copy to this installation.**
- [x] **45. Play while downloading.**
- [x] **46. Request queue in memory.**
- [x] **47. Writable when the storage allows.**
- [x] **48. Folder settings in the folder.**
- [x] **49. No theater on/off switch.**
- [x] **50. No warning for several replay folders.**
- [x] **51. Uploads are not inspected.**
- [x] **52. NAS autofill.**
- [x] **53. Updates through Watchtower.**
- [x] **54. Mounted libraries.**
- [x] **55. Kubo manages the cache.**
- [x] **56. Library files in Kubo's filestore.**
- [x] **57. A page for one theater.**
- [x] **58. The public page shows the whole library.**
- [x] **59. A desktop-grade file manager.**
- [x] **60. Replays are a plain download.**
- [x] **61. Library files are plain file operations.**
- [x] **62. Kubo manages its own storage.**
- [x] **63. Each installation lists the addresses peers dial, in order.**
- [x] **64. The player runs in the theater.**
- [x] **65. One code style.**
- [ ] **66. No defensive overbuild.** Decided 2026-12-23 (see CLAUDE.md rule 6). Data from this installation, its LAN and its MRR rooms is checked only for what the code needs to not crash or misbehave: caps, counters, rate guards, "never trust" re-validation and security framing for things nobody attacks go, module by module.
- [ ] **67. Plain comments and docs.** Decided 2026-12-23. A comment says what is not obvious from the code, in a line or two, without argument or history. README says how to install and use it. PLAN.md keeps Parts 1 and 2 and the open steps; finished steps become one line each, their history stays in git.
- [ ] **68. Tests and labs prove the features, once.** Decided 2026-12-23. Unit tests that repeat each other or test removed behaviour go; runtime tests and lab scripts keep one check per feature and lose their scaffolding.

### 3.3 Definition of done

1. Every feature in Part 1 works through the shared models: library tree and catalog, jobs, storage adapters, MRR layer.
2. No code outside `library/catalog` merges sources. No code outside `jobs/` implements staged, verified publishing or crash recovery. Nothing outside `chat/` parses chat text.
3. `python3 lab/run.py` passes on the final commit, and the report names that commit and image.
4. The checks in 1.8 are listed as outstanding, not claimed.
