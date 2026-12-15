# RoverTheater2 — living plan

Status: planning. This document tracks agreed requirements and open decisions. Nothing listed here is claimed to be implemented yet.

## Goal

Rebuild TheaterPlayer as a modern, independent theater player for MultiRoombaRover (MRR), with multi-theater and cross-instance operation built in from the beginning. Geographically separated theaters should eventually be able to access the same shared media library while retaining independent playback.

## Agreed requirements

### Discovery
- [ ] Use the existing MRR inter-instance directory to discover MRR servers automatically.
- [ ] Connect to discovered MRR instances as spectator bots and discover other RoverTheater2 installations and theaters through chat.
- [ ] Automatically handle new, removed, offline and reconnecting instances and theaters.
- No separate discovery service, manual peer addresses, pairing or accounts.

### Communication and synchronization
- [ ] Use MRR chat for theater-to-theater communication, both within one MRR instance and across instances.
- [ ] Use MRR's existing hidden chat messages for machine-to-machine traffic (`chat:send` with `bot: true, hidden: true`; receive via `chat:message`).
- [ ] Keep normal user commands and useful theater announcements visible; keep protocol traffic hidden by default.
- [ ] Synchronize relevant theater and shared-library information between installations. The exact state and synchronization semantics remain to be designed; synchronized playback is not a requirement.
- [ ] Handle reconnects, missed updates, duplicate messages and chat rate limits without flooding chat.
- No separate peer authentication or trust-management system. Hidden chat is not private; messages are public and must be treated as untrusted input.
- No changes or additions to MRR itself.

### Multiple theaters on one MRR instance
- [ ] Support multiple theaters as a first-class feature, including separately hosted players connected to the same MRR server.
- [ ] Discover and distinguish theaters automatically, with independent playback state and request queues.
- [ ] Make chat commands address the intended theater without ambiguity or duplicate execution.
- [ ] A single-theater installation should remain easy to use.

### Cross-instance theaters
- [ ] Support theaters hosted at different geographical locations on different MRR instances.
- [ ] Enable automatic communication and relevant state synchronization between them through existing MRR chat connections.
- [ ] Keep local theater operation independent of the availability of remote theaters.
- No additional centralized services or external discovery infrastructure beyond existing MRR facilities.

## Media — OPEN / undecided

The media storage, distribution and initial import architecture has not been chosen.

Requirements and constraints established so far:
- The goal is a large shared library of our own media, not a catalog of videos hosted by unrelated online providers.
- All participating theaters should be able to access the shared library, and everyone should be able to contribute media easily, including ordinary MRR users and people who do not operate a theater. The contribution mechanism remains undecided.
- No additional paid hosting, external storage dependency or mandatory centralized media host.
- The initial collection is currently held by one operator with limited upload bandwidth. The solution must account for initial distribution without monopolizing that connection.
- Avoid requiring operators to configure peers manually.
- MRR chat is for coordination and metadata, not bulk media transfer.

Open questions:
- Where and how are media bytes stored and retrieved?
- How can the existing collection be introduced with minimal home upload?
- How do new uploads become available throughout the network?
- How are availability, caching, replication and offline behavior handled?
- What connectivity requirements and bandwidth/storage budgets are acceptable?

Do not commit to BitTorrent, cloud providers, a particular peer-to-peer transport, replication scheme or storage architecture until the media design is agreed. The discovery and communication work should remain independent of that decision.

### Candidate media design: distributed storage with asymmetric nodes

Under discussion; the final media transport and storage design is not yet selected.

- Allow anyone to contribute media without operating a theater. A possible mechanism is a browser upload page on an available participating node.
- Participating installations collectively provide storage and distribution; no designated central host.
- Storage capacity, upload bandwidth and download bandwidth must be independently configurable. A node with a very large original library and little upload capacity must be supported as a first-class configuration.
- Automatically index and gradually replicate existing shared files to other willing nodes in the background, without manual file selection or peer configuration.
- Enforce a global per-node outgoing media bandwidth cap across all transfers, including replication and playback downloads. Resume interrupted transfers, and allow replication to pause.
- Prioritize creating the first remote copy of unique files before unnecessary additional copies, subject to availability and available storage. Once remote copies exist, prefer other suitable sources for downloads so the original low-bandwidth node is not repeatedly serving the same bytes.
- Report which media is local-only, available remotely, or replicated, and continue local playback independently of replication progress.
- A complete shared catalog may be synchronized before all file bytes are replicated; remote availability must be represented accurately.
- Initial replication requires at least one complete copy of each unique file to leave its original location, unless another node independently obtains that file. The rate is limited by the configured budget, available peers and network conditions.

### Media organization: drop-in directory compatibility

- The existing media collection is a normal directory containing a mixture of files directly in its root and optional subdirectories. RoverTheater2 must work with that structure as-is.
- Point the player at an existing media directory (including the existing SMB library); recursively discover supported media files, including files directly in the root. Do not require moving, renaming, categorizing, tagging, or converting files, or creating a special directory hierarchy.
- Preserve original filenames and relative paths in the shared catalog. A flat collection and a partially organized collection are both valid. Search by filename and relative path.
- New contributions can be ordinary files in the library root, with optional subdirectories; no mandatory title, category, tag, or other metadata entry.
- Detect additions, removals and changes automatically. The index and technical metadata may be maintained internally without modifying the source directory.
- Keep content hashes and replica availability as internal distribution details; physical storage on other nodes need not match the source directory structure.
- Never silently overwrite different files that have the same relative path or delete an original file because of a remote catalog update. Exact collision handling and shared removal rules remain open.
- The exact storage/transfer design and contribution interface remain undecided. No virtual folder editor, curated category system, or collection management workflow is required.

### Storage pool: heterogeneous storage sources

- Each RoverTheater2 installation can contribute one or more storage locations to the distributed media pool, using local disks, attached drives, network storage shares, or any combination of these simultaneously.
- Support ordinary filesystem paths, including OS-mounted SMB/CIFS, NFS and other network filesystems. Direct share access and automatic mounting are desirable where supported; the exact protocol adapters and credential/configuration handling remain to be designed.
- Existing media directories can be indexed in place and offered to the shared pool without moving files or requiring a new directory layout.
- Allow each location to be configured independently for existing library imports, new incoming media, permanent replicas and/or temporary playback cache, with read-only sources supported and writable destinations selected according to available capacity and configured limits.
- Aggregate eligible locations into one logical pool per installation, and advertise available shared capacity and media availability to other installations. Do not double-count aliases of the same physical storage where detectable.
- Manage space, availability and failures per location. An offline or temporarily unmounted share must not be mistaken for an empty directory or cause destructive catalog changes. Continue using healthy locations and resume work when storage returns.
- Keep local storage credentials and physical paths local; other theaters need only media identifiers and availability, not direct access to the NAS or shares.
- Apply the installation-wide outgoing media bandwidth limit regardless of which storage location supplies a file.

## Other scope

No web management interface is planned at this stage. Playback implementation, configuration format, command syntax and technology choices remain open unless explicitly agreed later.

## References

- [Original TheaterPlayer](https://github.com/legop3/TheaterPlayer)
- [MRR spectator bot documentation](https://github.com/legop3/MultiRoombaRover/blob/main/docs/spectator-bot.md)
- [MRR inter-instance service](https://github.com/legop3/MultiRoombaRover/tree/main/server/src/services/interInstanceService)
- [Existing MRR instance directory](https://github.com/legop3/multi-roomba-rover-instance-directory)
