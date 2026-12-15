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

### Candidate media organization: shared virtual library

Proposed; catalog schema, contribution workflow and editing rules remain open.

- Maintain a replicated logical catalog independent of physical file placement. Theaters see the same shared hierarchy even when their stored files differ.
- Support customizable nested folders and categories, tags and collections/playlists. Preserve existing directory hierarchies when importing local libraries; do not require operators to move or rename original files.
- Keep shared and private libraries distinct. Each theater can select folders or collections for autoplay, while allowing configurable request access to the wider library.
- Identify immutable media bytes by a content hash; keep titles, logical paths, tags, descriptions and other editable metadata separate. Renaming, moving or adding an item to multiple collections must not duplicate or redistribute its bytes.
- Automatically extract technical metadata locally (duration, codecs, resolution, file size, etc.). Do not require external metadata providers.
- Allow everyone to contribute files easily, with a title and optional folder/category/tags. Default unspecified categories to Uncategorized or a similar inbox; support later organization. Contributor nicknames are informational, not verified identities.
- Deduplicate identical file contents while retaining distinct catalog references if needed. Do not silently overwrite files with identical names but different contents.
- Persist the catalog locally and synchronize incremental changes through MRR hidden chat, with batching, revisions or equivalent reconciliation and recovery after missed messages.
- Distinguish catalog membership from actual availability: local, remotely available, temporarily offline, pending replication, or unavailable. Autoplay should favor ready-to-play items.
- Define concurrent edit handling, local moderation/hiding, shared catalog deletion and conflict resolution before implementation. Without peer authentication, do not treat claimed contributor identity as proof of authority or allow arbitrary remote messages to erase local media. Keep local physical deletion separate from catalog removal.
- The exact category tree, upload interaction, editing permissions and conflict rules remain undecided.

## Other scope

No web management interface is planned at this stage. Playback implementation, configuration format, command syntax and technology choices remain open unless explicitly agreed later.

## References

- [Original TheaterPlayer](https://github.com/legop3/TheaterPlayer)
- [MRR spectator bot documentation](https://github.com/legop3/MultiRoombaRover/blob/main/docs/spectator-bot.md)
- [MRR inter-instance service](https://github.com/legop3/MultiRoombaRover/tree/main/server/src/services/interInstanceService)
- [Existing MRR instance directory](https://github.com/legop3/multi-roomba-rover-instance-directory)
