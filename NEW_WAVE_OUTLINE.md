# RoverTheater2 system outline

**Target design.** A viewer asks for a title in MultiRoombaRover (MRR) chat. The selected theater plays it on its screen. An operator decides which theaters to run, which media to share, and how much disk space and bandwidth the installation can use.

## 1. What an installation owns

One Compose stack runs on a computer. It can host several independent theaters, contribute storage to the network, or do both. The operator configures it through one private web interface. Each theater has a name, an MRR room, a display and audio output, its own queue, and separate settings for the MRR access modes in which it may autoplay and accept viewer requests. A cache-only installation needs no display or attached library.

## 2. How a title gets played

1. **Route the request.** A viewer says “play Ocean on Bravo.” The chat handler resolves the theater and title, asks when a name is ambiguous, and routes the request to the installation that owns Bravo. That installation checks the room’s mode and the theater’s permissions.
2. **Prepare the media.** The catalog identifies possible sources. The media service opens an attached original, uses a verified local replica, or obtains and verifies a complete remote file. Configured live streams and supported online sources use their own playback paths.
3. **Play and report.** Bravo’s controller owns its queue and tells mpv what to load. While preparing or playing cached media, it holds a lease that prevents eviction. It releases the lease on completion, skip, cancellation, or failure. Viewers see preparation progress, playback, or a specific failure. The next queued request or autoplay selection follows the theater’s policy.

### What viewers can ask for

Viewers use ordinary chat without a command prefix. All media visible to their theater forms one searchable library, whether the bytes are on that installation or another one.

| Viewer says | Expected behavior |
|---|---|
| `play wall-e` | Search the accessible library and play the best title match. Ask for clarification when the match is ambiguous. |
| `play folder catboy/replays` | Resolve “catboy” to the matching MRR instance, such as `rover.catboy.city`, and shuffle the playable files in its shared Replays folder. |
| `play folders replays and movies` | Resolve both folders and shuffle their combined contents. |

These commands use the same folder names, sharing rules, and verified file identities as the library manager. Instance nicknames are resolved from discovery.

## 3. How theaters cooperate

Installations discover each other through the LAN and MRR. They exchange shared catalog entries and use direct connections or a relay as connectivity permits. Each installation remains responsible for its own files, players, and permissions.

Within one MRR room, viewers can ask several theaters to play together. A group coordinator waits for every player to prepare the same verified, seekable media, schedules a common start, and corrects drift. Individual queues survive the temporary group. A request sent to a theater in another MRR room follows that destination’s consent policy.

## 4. Where media lives

| | Attached libraries | Distributed IPFS cache |
|---|---|---|
| Purpose | Permanent home of original files in the operator’s existing folder trees. | Verified copies used to deliver shared media across installations. |
| Control | The operator chooses sharing and explicitly enables writes. One library filesystem interface handles browsing and all file changes. | The operator assigns cache locations, quotas, and free-space reserves. The software schedules transfers and reclaims idle copies. |
| During an outage | An unavailable library keeps its identity and configuration. Reconnection triggers reconciliation. | A surviving replica can still serve the title. If every source is offline, the title is reported unavailable. |

One installation-wide upload bandwidth limit covers outgoing media traffic, including IPFS transfers, original-file serving, relaying, and public downloads.

The catalog records names, verified content identity, and current locations. A rename changes the location of unchanged bytes. The cache manager can remove only copies it can prove it owns. It is never authorized to reclaim an attached original.

## 5. How contributions become ordinary library files

The operator selects one writable library and exposes the destination folders contributors may choose. A separate public page accepts files and folders, shows progress, and resumes interrupted submissions. Partial and pending files stay in a private directory on that library. Losing the library pauses the upload.

In the library manager, the operator previews, renames, approves, or rejects items individually or in batches. Approval publishes the verified file without overwriting an existing one. A conflict stays pending with a reason. Once published, the ordinary library scanner, sharing policy, and playback workflow apply.

The public contribution page also lets visitors browse the catalog the operator makes public. File downloads require a separate operator setting. Public browsing excludes private libraries, pending uploads, credentials, and host paths.

### Optional replay capture

An operator can enable replay capture and choose a writable library. When MRR reports a completed replay, the theater saves it there and uses the metadata MRR actually supplies to organize it. Replay capture must tolerate duplicate notifications and an unavailable destination. The [pinned MRR delivery service](https://github.com/legop3/MultiRoombaRover/blob/82b8e2cc293edb73238f0d94308d5bd96ad95a09/server/src/services/replayDeliveryService/workflow.js) emits `replay:ready` with a job ID, title, timestamp and media URL for authorized spectators. The source may be a Discord attachment or a [server-hosted MP4](https://github.com/legop3/MultiRoombaRover/blob/82b8e2cc293edb73238f0d94308d5bd96ad95a09/server/src/services/replayMediaService/index.js). Real upstream delivery still needs a live check.

## 6. What happens when something goes wrong

The installation persists settings, individual queues, upload offsets, and unfinished filesystem operations. On restart it checks the identity of the affected file and storage location before resuming. Foreground playback takes priority over background replication. The operator can see which source, transfer, or file operation failed and what needs attention.

## 7. How the operator verifies the system

One command, `python3 lab/acceptance.py`, is the intended acceptance entry point. It should build the checkout, use disposable data, and write a report identifying the exact build, scenario, and outcome. The defining scenario is a folder submitted from one household, resumed after interruption, approved into a library, discovered in another MRR room, and decoded by that room’s player. The report should distinguish simulated internet coverage from observations on real household connections and physical displays.


## 8. Implementation checklist

The boxes track remaining delivery work. An open box can include implemented behavior still awaiting workflow evidence. The installation lifecycle is covered by shutdown tests for interrupted initialization, active library work and operator requests, plus disposable Compose recreation.

- [x] **Startup and ownership.** Give configuration, request routing, players, library operations, and cache management explicit dependencies and shutdown responsibilities. Remove superseded paths as each replacement takes over.
- [ ] **Requests and playback.** Implement prefix-free chat, unified title search, folder and instance resolution, shuffled multi-folder playback, and separate per-theater autoplay and request mode settings. Preserve room consent, independent queues, and synchronized playback.
- [ ] **Library management.** Use one filesystem interface for browsing, search, preview, batch rename, verified duplicate detection, moves across libraries, and explicit deletion. Expose only operations the adapter can perform safely.
- [ ] **Contributions and public browsing.** Finish batch upload and review across supported writable libraries. Add public catalog browsing and operator-controlled downloads. Verify that private and pending files stay inaccessible.
- [ ] **Replay capture.** Confirm MRR’s completion event, implement opt-in capture to the chosen library, and cover duplicate events, naming collisions, and interrupted saves.
- [ ] **Cache and bandwidth.** Coordinate all outgoing media under one installation upload limit. Make leases authoritative for in-use copies and keep library writes outside the cache allocation.
- [ ] **Operator interface.** Group controls by theaters, libraries and submissions, and distributed cache. Remove filler text throughout the UI. Keep labels, useful next actions, and actionable errors.
- [ ] **Acceptance and release.** Cover the workflows above with the single report-producing command. Include simultaneous requests, cross-room consent, catalog changes during playback, interrupted transfers, and restart recovery. Record simulated coverage and outstanding hardware or actual-WAN checks separately.

The detailed filesystem, cache, and network acceptance requirements are in [Library and storage requirements](docs/library-storage.md).

## 9. Where to check each workflow

Run `python3 lab/acceptance.py` from the checkout. Start with the generated `summary.md`. The table below maps the checklist to evidence produced by the suite. An interrupted run leaves later scenarios unverified.

| Workflow | Report stages and evidence |
|---|---|
| Startup and restart | `node-tests` exercises startup cancellation and shutdown during requests. `compose-persistence` recreates the services and reads the original state. |
| Requests and playback | `runtime`, `groups-runtime` and the household labs exercise mpv, group queues, folder shuffle, independent request and autoplay modes, and votes across two simulated rooms. |
| Library management | `browser`, `large-library-runtime`, `host-storage-runtime`, `smb` and `nfs-webdav` cover supported filesystem operations, playback during mutations and recovery. Cross-library transfers operate on individual files. |
| Contributions and public access | `browser` covers resume, editing, privacy and revocation. The household labs check approved bytes at the destination and remote playback after publication. |
| Replay capture | `node-tests` includes a replay delivery fixture, native worker, duplicate events, an outage and collision handling. Live upstream delivery needs external verification. |
| Cache and bandwidth | `storage`, `progressive-runtime`, `integrated` and the household reports cover pressure, leases, interrupted reads, egress limits, relays, cache participation and network recovery. |
| Operator interface | `browser` exercises the production private and public bundles in Chromium. The household labs exercise virtual outputs. Physical display and audio devices require external verification. |
| Acceptance | Inspect the 4-, 10- and 20-installation summaries, source fingerprint, image ID, cleanup and failed stages. Real residential WAN checks are separate. |
