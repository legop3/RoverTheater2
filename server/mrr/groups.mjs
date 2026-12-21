import { roomModes } from '../theater/modes.mjs';
// Instance-scoped synchronized playback. Ordinary MRR viewer commands establish
// groups; hidden chat carries bounded status and timing messages only.
// There is no global playback coordinator, and storage remains independent.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { resolveGroupYoutube, validYoutubeId } from '../theater/youtube.mjs';
import { folderPlaylist } from '../library/catalog.mjs';
import { selectRequest } from '../chat/resolve.mjs';
import { prepareRequest } from '../theater/player.mjs';
import { parseSeekTime } from '../chat/grammar.mjs';
import { displayTitle, queueLines, playbackMessage, newTelemetry, recordStage, validateMemberTelemetry } from '../theater/screen.mjs';

const PROTOCOL = 'rt2-room-groups/1';
const REPORT_MS = 4000; // MRR permits five chat sends per eight seconds per socket.
const LEASE_MS = 25000;
const PREPARE_MS = 4 * 60 * 60 * 1000;
const START_LEAD = 5000;
const MAX_GROUPS = 16;
const MAX_QUEUE = 100;
const addressPattern = /^[a-f0-9]{16}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const phases = new Set(['preparing', 'opening', 'ready', 'playing', 'ended', 'failed']);
const digest = (s) => createHash('sha256').update(s).digest('hex');
const modeAllows = (s) => s?.ready && roomModes.includes(s.session?.mode);
const memberKey = (members) => members.map((t) => t.address).sort().join(',');
const boundedNumber = (n, min, max) => typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;

// A common title alone is not evidence of identical media. Hash completed
// originals/cache files; verified IPFS copies already have a SHA-256 in the catalog.
export async function mediaFingerprint(item, resolved, library, signal, progress = () => {}) {
  const release=library.storage?.acquireLease(resolved.path);
  try{return await fingerprint(item,resolved,library,signal,progress);}
  finally{release?.();}
}
async function fingerprint(item, resolved, library, signal, progress) {
  let bytes = 0;
  const started = Date.now();
  const update = (chunk) => { bytes += chunk.length; progress({ stage: 'Checking media identity', bytes, total: item.size, started }); };
  // A shared CID can fall back to a downloaded original. Hash that actual
  // file rather than assuming the old CID's metadata still describes it.
  const managed=library.storage?.remote?.fromUrl(resolved.path);
  if(managed){
    if(managed.role==='replica'&&hashPattern.test(managed.hash))return managed.hash;
    const hash=createHash('sha256');
    for await(const chunk of await library.storage.remote.open(managed,{signal})){hash.update(chunk);update(chunk);}
    return hash.digest('hex');
  }
  if (!resolved.path?.startsWith('/')) {
    const gateway = URL.canParse(resolved.path) ? new URL(resolved.path) : null;
    // Compare parsed URL components so the default HTTP port is normalized.
    const cid=resolved.cid||item.cid;
    if (cid && gateway?.protocol === 'http:' &&
        gateway.hostname === '127.0.0.1' && !gateway.username && !gateway.password &&
        !gateway.search && !gateway.hash && gateway.pathname === '/ipfs/' + cid) {
      // A remotely advertised hash does not verify this playback handle.
      // Require the exact online repository that owns a committed local copy.
      const known = library.network?.localRows().find(x=>x.cid===cid&&x.verified===1&&
        library.network.repos.get(x.store_id)?.url(cid)===gateway.href);
      if (hashPattern.test(known?.hash || '')) return known.hash;
    }
    throw Error('Synchronized playback requires a verified library file');
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(resolved.path, { signal })) { hash.update(chunk); update(chunk); }
  return hash.digest('hex');
}

// Estimate the room clock from server-assigned chat timestamps. The minimum
// recently observed offset reduces queueing-latency error without requiring
// an external timing service. This is not a frame-lock or a hard real-time clock.
export class RoomClock {
  constructor(now = Date.now) {
    this.now = now;
    this.samples = new Map();
  }

  observe(room, message) {
    if (!boundedNumber(message?.ts, 1, 9e15)) return;
    const now = this.now();
    const samples = (this.samples.get(room) || []).filter((x) => now - x.at < 60000);
    samples.push({ at: now, offset: now - message.ts });
    this.samples.set(room, samples.slice(-64));
  }

  time(room) {
    const now = this.now();
    const samples = (this.samples.get(room) || []).filter((x) => now - x.at < 60000);
    return samples.length ? now - Math.min(...samples.map((x) => x.offset)) : null;
  }
}

export class RoomGroups {
  constructor(directory, { now = Date.now, resolveYoutube = resolveGroupYoutube } = {}) {
    this.directory = directory;
    this.now = now;
    this.resolveYoutube = resolveYoutube;
    this.clock = new RoomClock(now);
    this.groups = new Map();
    this.lastReport = new Map();
    this.sending = new Set();
    this.seen = new Map();
  }

  observeClock(room, message) {
    this.clock.observe(room, message);
  }

  player(t) {
    return t?.node === this.directory.node ? this.directory.players.items.get(t.id) : null;
  }

  owned(g) {
    return g.members.filter((t) => t.node === this.directory.node);
  }

  leader(g) {
    return g.members[0]?.node === this.directory.node;
  }

  say(g, text) {
    if (this.leader(g)) {
      const s = this.directory.rooms.get(g.room);
      if (s?.ready) void s.send((g.members.map((t) => t.name).join(', ') + ': ' + text).slice(0, 2000));
    }
  }

  respond(room, respond, text) {
    if (this.directory.leader(room)) respond(text);
  }

  active(room) {
    return [...this.groups.values()].filter((g) => g.room === room && !g.done);
  }

  find(room, targets) {
    const key = memberKey(targets);
    return this.active(room).find((g) => memberKey(g.members) === key);
  }

  // Each installation resolves its own playable sources. A shared event ID
  // gives the same shuffle across different scan orders and local paths.
  playlist(cmd, q, eventKey) {
    if (cmd === 'youtube') return [{cmd,q}];
    const items = folderPlaylist(q,this.directory.players.library,this.directory,() => 0);
    if (!items) return [{cmd:'play',q}];
    if (items.length > MAX_QUEUE) throw Error('Folder selection exceeds the synchronized queue limit.');
    const ranked = items.map(item => ({
      item, rank:digest(JSON.stringify([eventKey,item.relative,item.size])),
    })).sort((a,b) => a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0);
    const manifest = digest(JSON.stringify(ranked.map(x => x.rank)));
    return ranked.map(({item}) => ({cmd:'play',q:item.relative,item,manifest}));
  }

  // All participating owners see the same ordinary chat event. A group is
  // never instantiated from a hidden packet, a remote URL, or a replayed report.
  // A group lives in the room where it was named; every member installation
  // watches that room. Another household's theaters wait for its vote.
  command(room, socket, route, message, respond) {
    if (!modeAllows(socket)) return this.respond(room, respond, 'Playback is unavailable in this room mode.');
    const targets = [...route.targets].sort((a, b) => a.address.localeCompare(b.address));
    if (targets.some((t) => t.room !== room) && !['open', 'turns'].includes(socket.session?.mode))
      return this.respond(room, respond, 'Requests to other households are unavailable in this room’s current mode.');
    if (!targets.length) return this.respond(room, respond, 'No theaters selected in this room.');
    if (!message?.id || typeof message.id !== 'string' || message.id.length > 100 ||
        this.clock.time(room) === null)
      return this.respond(room, respond, 'The room has not provided a timing reference yet; try again shortly.');
    const eventKey = room + '\n' + message.id;
    if (this.seen.has(eventKey)) return;
    this.seen.set(eventKey, this.now());
    if (this.seen.size > 2048) this.seen.delete(this.seen.keys().next().value);
    const { cmd, q } = route;
    if ((cmd !== 'q' || q) && targets.some((t) => !t.available))
      return this.respond(room, respond, 'A selected theater is unavailable. Say theaters to check, or choose fewer theaters.');
    if (cmd === 'shuffle') {
      this.detach(room, targets);
      targets.forEach((t) => {
        const p = this.player(t);
        if (p?.allowed() && !p.headless) p.shuffle();
      });
      return this.respond(room, respond, 'Independent playback on ' + targets.length +
        ' theater(s). Existing individual queues are preserved.');
    }

    const existing = this.find(room, targets);
    if (cmd === 'q' && !q) {
      return this.respond(room, respond, existing
        ? queueLines(existing.playlist.slice(existing.round + 1).map((r) => r.q))
        : 'No synchronized group for these theaters. Say all play <title> to start one.');
    }
    if (cmd === 'q' && existing) {
      if (existing.playlist.length - existing.round > MAX_QUEUE)
        return this.respond(room, respond, 'Synchronized queue is full.');
      if (q.length > 1500)
        return this.respond(room, respond, 'Enter a media title or URL.');
      let additions;
      try { additions = this.playlist(cmd,q,eventKey); }
      catch (error) { return this.respond(room,respond,error.message); }
      if (existing.playlist.length - existing.round - 1 + additions.length > MAX_QUEUE)
        return this.respond(room,respond,'Synchronized queue is full.');
      existing.playlist.push(...additions);
      return this.respond(room, respond, playbackMessage('queued', q));
    }
    if (['pause', 'resume', 'skip', 'seek'].includes(cmd)) {
      let position;
      if (cmd === 'seek') {
        try { position = parseSeekTime(q); }
        catch (e) { return this.respond(room, respond, e.message); }
      }
      // A member's transport controls its group; independent screens remain independent.
      const affected = this.active(room).filter((g) => g.members.some((m) => targets.some((t) => t.address === m.address)));
      const grouped = new Set(affected.flatMap((g) => g.members.map((t) => t.address)));
      if (cmd === 'seek' && affected.some((g) => !g.started || !g.timeline ||
          this.allReports(g).some((p) => p?.duration && position >= p.duration)))
        return this.respond(room, respond, 'Group is not seekable at that position.');
      for (const g of affected) this.transport(g, cmd, message, position);
      for (const t of targets) {
        if (grouped.has(t.address)) continue;
        const player = this.player(t);
        if (player?.allowed() && !player.headless)
          player.run(cmd, q, () => {});
      }
      return this.respond(room, respond, (cmd === 'skip' ? 'Skipping' : cmd === 'pause' ? 'Pausing' : cmd === 'seek' ? 'Seeking' : 'Resuming') +
        ' selected theaters' + (affected.length ? ' and their synchronized groups.' : '.'));
    }
    if (!['play', 'q', 'youtube'].includes(cmd))
      return this.respond(room, respond, 'Use play, yt, queue, pause, resume, seek, skip or shuffle with a local group.');
    if (!q || q.length > 1500)
      return this.respond(room, respond, 'Enter a media title, YouTube search or URL.');
    if (targets.length > 32 || this.active(room).length >= MAX_GROUPS)
      return this.respond(room, respond, 'Too many theaters or synchronized groups.');

    // Every owner calculates the same ID from the server event and membership.
    // Divergent directory views therefore fail the readiness barrier rather than
    // allowing different groups to accidentally acknowledge one another.
    const id = digest(room + '\n' + message.id + '\n' + memberKey(targets)).slice(0, 32);
    let playlist;
    try { playlist = this.playlist(cmd,q,eventKey); }
    catch (error) { return this.respond(room,respond,error.message); }
    this.detach(room, targets);
    const g = {
      id, room, members: targets, playlist, round: 0, paused: false,
      startAt: null, started: false, created: this.now(), reports: new Map(),
      done: false, doneAt: 0, reason: '', timer: null, transportTimer: null,
      controller: null, prepared: null, failure: null, lastCorrection: 0,
      youtubeId: null, youtubeLive: false, timeline: true,
    };
    this.groups.set(id, g);
    const owned = this.owned(g);
    if (owned.length && owned[0].room !== room) this.ask(g, cmd, q, message, respond);
    else this.prepare(g);
  }

  // This installation's theaters belong to another household than the
  // group's room: they join only after their own room's vote.
  ask(g, cmd, q, message, respond) {
    const owned = this.owned(g);
    g.voting = true;
    const target = { ...owned[0], name: owned.map((t) => t.name).join(' + ') };
    this.directory.external.request(g.room, { cmd, q, target }, message,
      () => { if (g.done || !g.voting) return; g.voting = false; this.prepare(g); },
      respond, (text) => { if (!g.done) g.failure = text; });
  }

  // Single-screen play deliberately leaves its current group. Pause, resume,
  // skip and queue on a member are interpreted as controls for that whole group.
  targetCommand(room, socket, route, message, respond) {
    const group = [...this.groups.values()].find((g) => !g.done && g.members.some((t) => t.address === route.target.address));
    if (!group) return false;
    if (!['play', 'youtube', 'shuffle', 'q', 'pause', 'resume', 'skip', 'seek'].includes(route.cmd)) return false;
    if (group.room !== room) {
      // A theater in sync from another household's room is controlled there.
      // Its own household can take it back, which ends that group.
      if (route.target.node !== this.directory.node) return true;
      if (['play', 'youtube', 'shuffle'].includes(route.cmd)) {
        this.finish(group, route.target.name + ' left the synchronized group.');
        return false;
      }
      respond(route.target.name + ': in sync from ' + this.directory.rooms.household(group.room) +
        '. Control it there, or say shuffle on ' + route.target.name + ' to leave.');
      return true;
    }
    if (route.cmd === 'q' && !route.q) {
      this.respond(room, respond, queueLines(group.playlist.slice(group.round + 1).map((r) => r.q)));
      return true;
    }
    if (!modeAllows(socket) || !route.target.available) {
      this.respond(room, respond, 'Playback is unavailable in this room mode.');
      return true;
    }
    if (['play', 'youtube', 'shuffle'].includes(route.cmd)) {
      this.detach(room, [route.target]);
      return false;
    }
    this.command(room, socket, { ...route, targets: group.members }, message, respond);
    return true;
  }

  detach(room, targets) {
    const removed = new Set(targets.map((t) => t.address));
    for (const g of this.active(room)) {
      if (!g.members.some((t) => removed.has(t.address))) continue;
      for (const t of this.owned(g)) if (removed.has(t.address)) this.player(t)?.leaveSync();
      g.members = g.members.filter((t) => !removed.has(t.address));
      g.reports.clear();
      g.created = this.now(); // allow the new membership's reports to converge
      if (!g.members.length) this.dispose(g);
      else if (!this.owned(g).length) {
        g.controller?.abort();
        g.controller = null;
        g.prepared?.release?.();
        g.prepared = null;
      }
    }
  }

  prepare(g) {
    clearTimeout(g.timer);
    clearTimeout(g.transportTimer);
    g.transportTimer = null;
    g.controller?.abort();
    g.controller = null;
    g.created = this.now();
    g.reports.clear();
    g.startAt = null;
    g.contentHash = null;
    g.youtubeId = null;
    g.youtubeTitle = null;
    g.announced = false;
    g.progress = { stage: 'Resolving media' };
    g.preparationTelemetry = newTelemetry();
    g.selectedItem = null;
    recordStage(g.preparationTelemetry, g.progress.stage);
    g.youtubeLive = false;
    g.timeline = true;
    g.started = false;
    g.prepared?.release?.();
    g.prepared = null;
    g.failure = null;
    const owned = this.owned(g);
    // Directory spectators in every MRR room observe the same command.
    // Nonmembers retain only group metadata for status and chat replies.
    // They must never resolve/download media, acquire leases or join players.
    if (!owned.length) return;
    const controller = new AbortController();
    g.controller = controller;
    for (const t of owned) {
      const p = this.player(t);
      if (!p || !p.allowed() || p.headless) { g.failure = 'A local theater is unavailable'; break; }
      p.joinSync(g.id, g.round, { title: g.playlist[g.round]?.q,
        queueTitles: () => g.playlist.slice(g.round + 1).map((r) => r.q),
        progress: () => g.progress,
        readiness: () => this.readiness(g),
        preparation: () => ({ item: g.selectedItem, events: g.preparationTelemetry.events }) });
    }
    if (g.failure) return;
    const first = this.player(owned[0]);
    if (!first) return;
    const round = g.round;
    const progress = (value) => { if (g.controller === controller && !controller.signal.aborted) { g.progress = value; recordStage(g.preparationTelemetry, value.stage); } };
    void (async () => {
      const request = g.playlist[round];
      const item = request.item ?? selectRequest(request.q, first.library, this.directory.store.config().playback, {
        youtube: request.cmd === 'youtube',
      });
      g.selectedItem = item;
      // A folder is announced once, when its first file starts.
      const folder = request.manifest && g.playlist.filter((r) => r.manifest === request.manifest);
      if (!folder) this.say(g, playbackMessage('preparing', item.relative, item.fallback));
      else if (folder[0] === request) this.say(g, 'Preparing: ' + folder.length + ' shuffled files');
      let resolved, hash;
      if (item.kind === 'youtube') {
        // Only the leader searches. Every participant opens the exact same
        // canonical watch URL, never a separately evaluated ytsearch query.
        while (!g.youtubeId) {
          controller.signal.throwIfAborted();
          if (this.leader(g)) {
            const video = await prepareRequest(item, first.library, controller.signal, { resolveYoutube: this.resolveYoutube, progress });
            controller.signal.throwIfAborted();
            if (!validYoutubeId(video.videoId)) throw Error('YouTube search did not return a video');
            // A screen may leave while the search runs. Only the current
            // leader is authorized to publish a newly selected video.
            if (this.leader(g) && !g.youtubeId) {
              g.youtubeId = video.videoId;
              g.youtubeTitle = video.resolvedTitle;
              g.youtubeLive = video.live === true;
            }
          } else {
            // The selected ID is sent as part of the leader's regular report.
            // Recheck leadership in case the previous leader leaves the group.
            progress({ stage: 'Waiting for YouTube selection' });
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        }
        // All sources, including group-selected YouTube videos, use the same
        // preparation contract. The coordinator supplies the chosen identity.
        resolved = await prepareRequest(item, first.library, controller.signal, {
          resolveYoutube: async () => ({ id: g.youtubeId, title: g.youtubeTitle, live: g.youtubeLive }), progress,
        });
        hash = digest('youtube:' + g.youtubeId);
      } else {
        resolved = await prepareRequest(item, first.library, controller.signal, { progress });
        if(controller.signal.aborted){resolved.release?.();controller.signal.throwIfAborted();}
        // Keep the cache file protected while its contents are hashed.
        g.prepared = resolved;
        if (['stream', 'url'].includes(resolved.kind)) {
          // Links and stream files are identified by their URL, not
          // claimed to have byte-identical content. mpv readiness and
          // timeline agreement are still required before common start.
          hash = digest('url:' + new URL(resolved.path).href);
        } else {
          progress({ stage: 'Checking media identity' });
          hash = await mediaFingerprint(item, resolved, first.library, controller.signal, progress);
          if (request.manifest) hash = digest(request.manifest + hash);
        }
      }
      controller.signal.throwIfAborted();
      // Reserve a completed cache path until the round ends.
      g.prepared = resolved;
      progress({ stage: 'Media ready' });
      controller.signal.throwIfAborted();
      if (g.done || g.round !== round || g.controller !== controller) return;
      for (const t of this.owned(g)) {
        const p = this.player(t);
        if (p?.sync?.id !== g.id || p.sync.round !== round) throw Error('Player changed while preparing');
        p.stageSync(resolved, hash);
      }
    })().catch((e) => {
      if (!controller.signal.aborted && !g.done && g.controller === controller) {
        g.failure = e.message;
        g.prepared?.release?.();
        g.prepared=null;
      }
    });
  }

  transport(g, cmd, message, position) {
    if (cmd === 'skip') {
      this.advance(g);
      return;
    }
    if (cmd !== 'seek') g.paused = cmd === 'pause';
    if (!g.started) return;
    clearTimeout(g.transportTimer);
    const at = Number(message.ts) + 1500;
    const delay = Math.max(0, at - (this.clock.time(g.room) ?? at));
    g.transportTimer = setTimeout(() => {
      g.transportTimer = null;
      if (g.done || !modeAllows(this.directory.rooms.get(g.room))) return;
      for (const t of this.owned(g)) {
        if (cmd === 'seek') this.player(t)?.syncSeek(position);
        else this.player(t)?.syncPause(g.paused);
      }
      if (cmd === 'seek') g.lastCorrection = this.now() + REPORT_MS;
    }, Math.min(3000, delay));
    g.transportTimer.unref?.();
  }

  advance(g) {
    if (g.done) return;
    if (g.round + 1 >= g.playlist.length) return this.finish(g, 'Synchronized queue finished.');
    g.round++;
    this.prepare(g);
  }

  // End a group without deleting the pre-existing individual persistent queues.
  // Keep a terminal record briefly so a peer that missed the first report can stop.
  finish(g, reason, announce = true) {
    if (g.done) return;
    g.done = true;
    g.doneAt = this.now();
    g.reason = String(reason).slice(0, 300);
    clearTimeout(g.timer);
    clearTimeout(g.transportTimer);
    g.controller?.abort();
    g.prepared?.release?.();
    g.prepared = null;
    for (const t of this.owned(g)) {
      const p = this.player(t);
      if (p?.sync?.id === g.id) p.leaveSync();
    }
    if (announce) this.say(g, g.reason);
  }

  dispose(g) {
    clearTimeout(g.timer);
    clearTimeout(g.transportTimer);
    g.controller?.abort();
    g.prepared?.release?.();
    g.prepared=null;
    this.groups.delete(g.id);
  }

  // Reports are scoped to the room and accepted only from a directory socket
  // previously observed advertising that installation's identity in that room.
  sender(room, socket, node, message) {
    if (node === this.directory.node) return !!socket.id && message.socketId === socket.id;
    const peer = this.directory.remote.get(node);
    return peer?.sockets?.get(room) === message.socketId &&
      this.directory.clock() - peer.seen <= 90000;
  }

  receive(room, socket, message) {
    if (message?.hidden !== true || message.bot !== true || typeof message.text !== 'string' ||
        message.text.length > 32000) return false;
    let m;
    try { m = JSON.parse(message.text); } catch { return false; }
    if (m?.p !== PROTOCOL) return false;
    if (typeof m.node !== 'string' || typeof message.socketId !== 'string' ||
        !Array.isArray(m.groups) || m.groups.length > MAX_GROUPS || !this.sender(room, socket, m.node, message))
      return true;
    for (const report of m.groups) {
      const g = this.groups.get(report?.id);
      if (!g || g.done || g.room !== room || report.members !== memberKey(g.members) ||
          !g.members.some((t) => t.node === m.node)) continue;
      const fromLeader = g.members[0].node === m.node;
      if (fromLeader && report.done === true) {
        this.finish(g, 'Synchronized playback ended: ' + String(report.reason || 'finished').slice(0, 200), false);
        continue;
      }
      // An automatic next-round transition is leader-authorized, but its
      // title must already have been queued by ordinary viewer chat.
      if (fromLeader && report.round === g.round + 1 && g.round + 1 < g.playlist.length) this.advance(g);
      if (report.round !== g.round || !Array.isArray(report.players) || report.players.length > 32) continue;
      if (fromLeader && validYoutubeId(report.youtubeId) && !g.youtubeId) {
        g.youtubeId = report.youtubeId;
        g.youtubeTitle = typeof report.youtubeTitle === 'string' ? report.youtubeTitle.slice(0,200) : null;
        g.youtubeLive = report.youtubeLive === true;
      }
      const expected = new Set(g.members.filter((t) => t.node === m.node).map((t) => t.address));
      for (const p of report.players) {
        if (!p || !addressPattern.test(p.address || '') || !expected.has(p.address) || !phases.has(p.phase) ||
            !(p.hash === null || hashPattern.test(p.hash || '')) ||
            !(p.position === null || boundedNumber(p.position, 0, 604800)) ||
            !(p.duration === null || boundedNumber(p.duration, 0, 604800)) ||
            typeof p.paused !== 'boolean' || typeof p.buffering !== 'boolean' ||
            (p.seekable !== undefined && typeof p.seekable !== 'boolean')) continue;
        expected.delete(p.address);
        g.reports.set(p.address, { ...p, telemetry: validateMemberTelemetry(p.telemetry), seekable: p.seekable ?? (p.duration > 0), received: this.now(), sampleAt: message.ts });
      }
      if (report.failed === true) {
        this.finish(g, 'Synchronized playback cancelled: ' + String(report.reason || 'a participant failed').slice(0, 200));
        continue;
      }
      if (fromLeader && boundedNumber(report.startAt, 1, 9e15) && !g.startAt && !g.started) {
        const now = this.clock.time(room);
        if (now === null || report.startAt < now + 100 || report.startAt > now + 15000 ||
            !hashPattern.test(report.contentHash || '') ||
            !this.owned(g).every((t) => {
              const x = this.player(t)?.syncStatus();
              return x?.phase === 'ready' && x.hash === report.contentHash &&
                x.seekable === (report.timeline !== false);
            })) {
          this.finish(g, 'Synchronized playback cancelled: missed the common start time.');
          continue;
        }
        g.startAt = report.startAt;
        g.contentHash = report.contentHash;
        g.timeline = report.timeline !== false;
        this.schedule(g);
      }
    }
    return true;
  }

  schedule(g) {
    clearTimeout(g.timer);
    const now = this.clock.time(g.room);
    if (now === null) return this.finish(g, 'Synchronized playback lost its room clock.');
    g.timer = setTimeout(() => {
      if (g.done || !modeAllows(this.directory.rooms.get(g.room))) return;
      const results = this.owned(g).map((t) => this.player(t)?.startSync(g.paused));
      if (!results.every(Boolean)) return this.finish(g, 'Synchronized playback cancelled: a player was not ready.');
      g.started = true;

    }, Math.max(0, g.startAt - now));
    g.timer.unref?.();
  }

  localReports(g) {
    return this.owned(g).map((t) => {
      if (g.voting && !g.done) return { address: t.address, phase: 'preparing', hash: null, position: null,
        paused: false, duration: null, buffering: false, seekable: false };
      const p = this.player(t);
      const x = p?.sync?.id === g.id && p.sync.round === g.round && p.allowed() && !p.headless
        ? p.syncStatus() : null;
      return { address: t.address, ...(x || {
        phase: 'failed', hash: null, position: null, paused: false, duration: null, buffering: false, seekable: false,
      }) };
    });
  }

  readiness(g) {
    const reports = this.allReports(g).map(p => p && (p.received === undefined || this.now() - p.received <= LEASE_MS) ? p : null);
    const ready = reports.filter(p => p && ['ready','playing','ended'].includes(p.phase)).length;
    return { ready, total: g.members.length, pending: g.members.filter((_,i) => !reports[i] || !['ready','playing','ended'].includes(reports[i].phase)).map(t => t.name),
      members: g.members.map((t,i) => ({ name: t.name, phase: reports[i]?.phase || 'unknown', telemetry: reports[i]?.telemetry || null })) };
  }

  allReports(g) {
    const local = new Map(this.localReports(g).map((p) => [p.address, p]));
    return g.members.map((t) => local.get(t.address) || g.reports.get(t.address) || null);
  }

  tickGroup(g) {
    if (g.done) return;
    const now = this.now();
    if (!modeAllows(this.directory.rooms.get(g.room)))
      return this.finish(g, 'Synchronized playback cancelled: room unavailable.');
    if (g.failure) return this.finish(g, 'Synchronized playback cancelled: ' + g.failure);
    const reports = this.allReports(g);
    const failed = reports.find((p) => p?.phase === 'failed');
    if (failed) {
      const member = g.members.find((t) => t.address === failed.address);
      return this.finish(g, 'Synchronized playback cancelled: ' + (member?.name || 'A theater') +
        ': ' + String(failed.error || 'Playback failed').slice(0, 220));
    }
    if (now - g.created > LEASE_MS &&
        reports.some((p) => !p || (p.received !== undefined && now - p.received > LEASE_MS)))
      return this.finish(g, 'Synchronized playback cancelled: a participant stopped responding.');
    if (!g.started && now - g.created > PREPARE_MS)
      return this.finish(g, 'Synchronized playback preparation timed out.');
    if (g.started && this.leader(g) && reports.every((p) => p?.phase === 'ended')) {
      this.advance(g);
      return;
    }
    if (!g.started) return;
    if (!g.announced && !g.playlist[g.round]?.manifest && this.leader(g)) {
      const player = this.player(g.members[0]);
      if (player?.syncStatus()?.phase === 'playing' && (g.paused || player.sync?.hasStarted || player.props?.['time-pos'] > 0)) {
        g.announced = true;
        this.say(g, playbackMessage('playing', player.title() || g.prepared?.resolvedTitle || g.prepared?.relative));
      }
    }
    if (!g.transportTimer) for (const t of this.owned(g)) {
      const p = this.player(t), x = p?.syncStatus();
      if (x?.phase === 'playing' && x.paused !== g.paused) p.syncPause(g.paused);
    }
    // Correct against the leader's observed media position, not elapsed time
    // alone. The report is stamped by MRR; allow for ordinary network latency.
    if (!g.timeline) return;
    const reference = reports[0];
    if (!reference || reference.phase !== 'playing' || reference.position === null ||
        reference.buffering || now - g.lastCorrection < 3000) return;
    const roomNow = this.clock.time(g.room);
    const elapsed = reference.received === undefined || roomNow === null || reference.paused
      ? 0 : Math.max(0, Math.min(5, (roomNow - reference.sampleAt) / 1000));
    const position = reference.position + elapsed;
    for (const t of this.owned(g)) {
      if (t.address === g.members[0].address) continue;
      const p = this.player(t), x = p?.syncStatus();
      if (x?.phase !== 'playing' || x.position === null || x.buffering || x.paused !== reference.paused) continue;
      if (Math.abs(position - x.position) > 0.30) p.syncSeek(position);
    }
    g.lastCorrection = now;
  }

  async publish(room, groups) {
    const s = this.directory.rooms.get(room);
    if (!s?.ready || this.sending.has(room)) return;
    this.sending.add(room);
    try {
      const records = [];
      const commits = [];
      const ordered = [...groups].sort((a, b) => Number(a.done) - Number(b.done));
      for (const g of ordered.slice(0, MAX_GROUPS)) {
        const leader = this.leader(g);
        let proposed = g.startAt, contentHash = g.contentHash, timeline = g.timeline;
        if (!g.done && leader && !g.started && !g.startAt) {
          const states = this.allReports(g);
          if (states.every((p) => p?.phase === 'ready' && hashPattern.test(p.hash || '') &&
              (p.received === undefined || this.now() - p.received <= LEASE_MS))) {
            if (new Set(states.map((p) => p.hash)).size !== 1) {
              this.finish(g, 'Synchronized playback cancelled: selected files are not identical.');
            } else if (new Set(states.map((p) => p.seekable)).size !== 1) {
              this.finish(g, 'Synchronized playback cancelled: screens disagree about whether the media is seekable.');
            } else if (states[0].seekable &&
                Math.max(...states.map((p) => p.duration)) - Math.min(...states.map((p) => p.duration)) > 2) {
              this.finish(g, 'Synchronized playback cancelled: screens report different media durations.');
            } else {
              timeline = states[0].seekable;
              const roomNow = this.clock.time(room);
              if (roomNow !== null) {
                proposed = roomNow + START_LEAD;
                contentHash = states[0].hash;
                commits.push({ g, proposed, contentHash, timeline, round: g.round, membership: memberKey(g.members) });
              }
            }
          }
        }
        records.push({
          id: g.id, members: memberKey(g.members), round: g.round,
          players: g.done ? [] : this.localReports(g),
          failed: g.done && !leader, done: g.done && leader, reason: g.reason,
          startAt: leader && !g.done ? proposed : null,
          contentHash: leader && !g.done ? contentHash || null : null,
          youtubeId: leader && !g.done ? g.youtubeId : null,
          youtubeTitle: leader && !g.done ? g.youtubeTitle : null,
          youtubeLive: leader && !g.done && g.youtubeLive,
          timeline,
        });
      }
      const ok = await s.send(JSON.stringify({ p: PROTOCOL, node: this.directory.node, groups: records }),
        { hidden: true, priority: 'group', key: 'group' });
      // The echo normally schedules the owner too. If it has not arrived, a
      // successful server acknowledgement is sufficient to schedule locally.
      if (ok) for (const { g, proposed, contentHash, timeline, round, membership } of commits) {
        if (!g.done && !g.startAt && g.round === round && memberKey(g.members) === membership) {
          g.startAt = proposed;
          g.contentHash = contentHash;
          g.timeline = timeline;
          this.schedule(g);
        }
      }
    } finally {
      this.sending.delete(room);
    }
  }

  tick() {
    const now = this.now();
    for (const [id, seen] of this.seen) if (now - seen > LEASE_MS * 4) this.seen.delete(id);
    const byRoom = new Map();
    for (const g of this.groups.values()) {
      this.tickGroup(g);
      if (g.done && now - g.doneAt > LEASE_MS) { this.dispose(g); continue; }
      if (!this.owned(g).length) continue;
      const list = byRoom.get(g.room) || [];
      list.push(g);
      byRoom.set(g.room, list);
    }
    for (const [room, groups] of byRoom) {
      if (now - (this.lastReport.get(room) ?? -Infinity) < REPORT_MS) continue;
      this.lastReport.set(room, now);
      void this.publish(room, groups).catch(() => {});
    }
  }

  status() {
    return [...this.groups.values()].filter((g) => !g.done).map((g) => ({
      id: g.id, room: g.room, members: g.members.map((t) => ({ address: t.address, name: t.name })),
      title: g.playlist[g.round]?.q, queue: g.playlist.slice(g.round + 1).map((r) => r.q), paused: g.paused,
      timeline: g.timeline,
      state: g.started ? (g.paused ? 'paused' : 'playing') : g.startAt ? 'starting together' : 'preparing',
      ready: this.allReports(g).filter((p) => ['ready', 'playing'].includes(p?.phase)).length,
    }));
  }

  close() {
    for (const g of [...this.groups.values()]) {
      this.finish(g, 'Coordinator stopped', false);
      this.dispose(g);
    }
  }
}
