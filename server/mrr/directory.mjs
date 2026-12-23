// Discover theater players across MRR rooms and route chat to one owner. This directory is separate from storage peer discovery and does not transport media.

import { createHash } from 'node:crypto';
import { Rooms, roomUrl } from './connection.mjs';
import { ExternalRequests } from './consent.mjs';
import { RoomGroups } from './groups.mjs';
import { displayTitle } from '../theater/screen.mjs';
import { parse, help, usage } from '../chat/grammar.mjs';
import { resolveTheaters, selectRequest } from '../chat/resolve.mjs';
import { catalogEntries, searchCatalog } from '../library/catalog.mjs';
import { isStreamName } from '../storage/paths.mjs';
import { decode, encode, PRESENCE_TTL as TTL } from './envelope.mjs';
const HEARTBEAT = 15000,
  SETTLE = 18000;
// Playback seconds, or null.
const seconds = (n) =>
  n === null || (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n < 1e7);
const slug = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 30) || 'theater';
export { roomUrl };
// Stable short address derived from installation and theater IDs; survives renames.
export function theaterAddress(node, id) {
  return createHash('sha256')
    .update(node + ':' + id)
    .digest('hex')
    .slice(0, 16);
}
// Human-readable slug plus stable suffix for unambiguous addressing.
export function theaterHandle(node, id, name) {
  return slug(name) + '-' + theaterAddress(node, id);
}
// Preparation progress as a whole percent, when a transfer reports bytes.
function preparation(p) {
  if (!Number.isFinite(p?.bytes) || !Number.isFinite(p?.total) || p.total <= 0) return null;
  return Math.max(0, Math.min(100, Math.floor((p.bytes / p.total) * 100)));
}
const fold = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const groupCommands = new Set([
  'play',
  'q',
  'youtube',
  'pause',
  'resume',
  'skip',
  'seek',
  'shuffle',
]);
const QUESTION = 120000;

// Complete an open question with a reply that is only an answer: a theater, a
// list or "all"; "yes" to a close title; one of the folders offered.
function answer(asked, text, room, entries) {
  const value = text.trim().replace(/[?!.]+$/, '');
  if (asked.kind === 'theater') {
    const targets = resolveTheaters(value, room, entries, { spelling: true });
    return targets.length && !targets.ambiguous
      ? { ...asked.parsed, targets, named: true, destination: value }
      : null;
  }
  if (asked.kind === 'close')
    return /^(yes|y|yeah|yep)$/i.test(value) ? { ...asked.parsed, q: asked.choice } : null;
  const lower = value.toLowerCase(),
    choices = asked.choices || [];
  const exact = choices.filter((c) => c.toLowerCase() === lower);
  const picked = exact.length ? exact : choices.filter((c) => c.toLowerCase().includes(lower));
  if (!value || picked.length !== 1) return null;
  const names = asked.parsed.q
    .replace(/^folders /, '')
    .split(' and ')
    .map((n) => (n === asked.folder ? picked[0] : n));
  return { ...asked.parsed, q: 'folders ' + names.join(' and ') };
}

// The shortest name that identifies a theater from this room.
export function displayName(t, entries, room) {
  const unique =
    entries.filter((x) => x.room === t.room && fold(x.name) === fold(t.name)).length === 1;
  return (unique ? t.name : t.handle) + (t.room !== room ? ' at ' + new URL(t.room).host : '');
}

export class TheaterDirectory {
  // Keep transient directory state and room connections; inject transport and clock for integration tests.
  constructor(node, players, store, { rooms = new Rooms(), clock = rooms.clock } = {}) {
    Object.assign(this, {
      node,
      players,
      store,
      rooms,
      clock,
      remote: new Map(),
      // Open questions by room and sender (PLAN.md 1.7 rule 5).
      questions: new Map(),
      lastPublish: -Infinity,
      // This installation's cache network summary and storage peer; the
      // installation supplies them and receives other installations' peers.
      cache: () => null,
      storage: () => null,
      onStorage: null,
      busy: false,
      closed: false,
    });
    this.external = new ExternalRequests(this, { clock });
    this.groups = new RoomGroups(this);
    this.players.discovery = { node, entries: () => this.entries() };
    this.unsubscribe = [
      rooms.on('ready', () => {
        this.lastPublish = -Infinity;
      }),
      rooms.on('chat', (room, m) => {
        if (!this.wants(room.name)) return;
        this.groups.observeClock(room.name, m);
        if (m.bot || m.hidden) {
          this.external.observe(room.name, m);
          const x = decode(m);
          if (x?.kind === 'presence') this.receive(x, m, room.name);
          else if (x?.kind === 'group') this.groups.receive(room.name, room, x, m);
          else if (x?.kind === 'library-change') this.libraryChange(x, room.name);
          return;
        }
        if (room.ready && typeof m.text === 'string') this.handle(room.name, room, m.text, m);
      }),
    ];
  }
  wants(url) {
    return !!this.rooms.wanted.get('directory')?.has(url);
  }
  // Advertise the players owned by this installation, including readiness and current state.
  local() {
    if (!roomUrl(this.store.config().mrrUrl)) return [];
    return [...this.players.items.values()].map((t) => {
      const x = t.status(),
        id = t.config.id;
      return {
        id,
        name: t.config.name,
        room: this.rooms.identity(roomUrl(this.store.config().mrrUrl)),
        state: String(x.state).slice(0, 80),
        ready: !!t.ready,
        available: !t.headless && t.allowed(),
        current: x.current ? String(x.current).slice(0, 200) : null,
        position: seconds(x.position) ? x.position : null,
        duration: seconds(x.duration) ? x.duration : null,
        progress: preparation(x.statusScreen?.progress),
        handle: theaterHandle(this.node, id, t.config.name),
        address: theaterAddress(this.node, id),
        node: this.node,
        installation: this.store.config().network.name,
      };
    });
  }
  // Merge local entries with nonexpired remote announcements.
  entries() {
    const now = this.clock(),
      all = this.local();
    for (const [id, p] of this.remote) {
      if (now - p.seen > TTL) {
        this.remote.delete(id);
        continue;
      }
      all.push(...p.theaters);
    }
    return all.sort(
      (a, b) =>
        a.room.localeCompare(b.room) ||
        a.name.localeCompare(b.name) ||
        a.address.localeCompare(b.address),
    );
  }
  // Another installation's presence: its theaters, and its storage peer for the cache network.
  receive(x, m, room) {
    if (x.node === this.node || (!this.remote.has(x.node) && this.remote.size >= 256)) return;
    const sockets = this.remote.get(x.node)?.sockets || new Map();
    if (room && typeof m.socketId === 'string') sockets.set(room, m.socketId);
    const theaters = x.theaters.map((t) => ({
      ...t,
      handle: theaterHandle(x.node, t.id, t.name),
      address: theaterAddress(x.node, t.id),
      node: x.node,
      installation: x.name,
    }));
    this.remote.set(x.node, { ...x, theaters, sockets, seen: this.clock() });
    // Another household is named by its instance (PLAN.md 1.4 Sharing item 1).
    if (x.storage)
      this.onStorage?.({
        ...x.storage,
        node: x.node,
        name: x.name,
        household: x.home && x.home !== this.home() ? this.rooms.household(x.home) : null,
      });
  }
  // Return rooms whose spectator handshake has completed.
  readyRooms() {
    return this.rooms
      .ready()
      .map((r) => r.name)
      .filter((url) => this.wants(url));
  }
  // Serialize local entries, omitting derived values that receivers recompute.
  snapshot() {
    return encode(this.node, 'presence', {
      name: this.store.config().network.name,
      home: this.home(),
      rooms: this.readyRooms(),
      cache: this.cache(),
      storage: this.storage(),
      theaters: this.local().map(
        ({ id, name, room, state, ready, available, current, position, duration, progress }) => ({
          id,
          name,
          room,
          state,
          ready,
          available,
          current,
          position,
          duration,
          progress,
        }),
      ),
    });
  }
  // Join the home instance and the instances it knows. Never dial URLs
  // contained in remote advertisements.
  async refresh() {
    this.rooms.want('directory', [this.rooms.home(), ...this.rooms.others()]);
  }
  // Say something in every ready room where this installation has a theater.
  async announce(lines) {
    const text = lines.join('\n');
    await Promise.all(
      this.myRooms().map((url) => {
        this.diagnostics?.log({ room: url, reply: text });
        return this.rooms.get(url).send(text);
      }),
    );
  }
  myRooms() {
    const mine = new Set(this.local().map((t) => t.room));
    return this.readyRooms().filter((url) => mine.has(url));
  }
  // Tell the household that a network library here changed (PLAN.md 2.2
  // Shared storage). Only location hashes leave this installation.
  async libraryChanged(locations) {
    const room = this.home() && this.rooms.get(this.home());
    if (room?.ready)
      await room.send(encode(this.node, 'library-change', { locations }), {
        hidden: true,
        priority: 'reply',
      });
  }
  // Shared NAS rescans stay in the household (PLAN.md 1.1).
  libraryChange(x, room) {
    if (x.node !== this.node && room === this.home())
      this.players.library?.peerChanged?.(x.locations);
  }
  // Broadcast this installation's presence to ready rooms.
  async publish() {
    const text = this.snapshot();
    await Promise.all(
      this.readyRooms().map((url) =>
        this.rooms.get(url).send(text, { hidden: true, key: 'presence' }),
      ),
    );
  }
  // This installation's household: its home instance as rooms name it.
  home() {
    const url = roomUrl(this.store.config().mrrUrl);
    return url ? this.rooms.identity(url) : null;
  }
  leader(room) {
    // One deterministic responder for non-targeted directory/list/errors,
    // chosen among the household's installations: another household that
    // watches this room never answers in it (PLAN.md 1.1).
    if (room !== this.home() || !this.local().some((t) => t.room === room)) return false;
    const nodes = [
      this.node,
      ...[...this.remote.values()]
        .filter((p) => this.clock() - p.seen <= TTL && p.theaters.some((t) => t.room === room))
        .map((p) => p.node),
    ];
    return nodes.sort()[0] === this.node;
  }
  // Parse viewer chat and act on it. Room-wide answers come from one leader;
  // a command for one theater runs only on the installation that owns it.
  handle(room, s, text, message = {}) {
    if (this.external.vote(room, { ...message, text })) return;
    const entries = this.entries(),
      local = entries.filter((t) => t.room === room);
    // Bridged chat users share a connection and differ by nickname.
    const key =
      message.socketId == null && message.nickname == null
        ? null
        : [room, message.socketId, message.nickname].join('\n');
    for (const [k, asked] of this.questions)
      if (this.clock() - asked.at > QUESTION) this.questions.delete(k);
    const asked = key && this.questions.get(key);
    const parsed =
      parse(text, (name, options) => resolveTheaters(name, room, entries, options)) ??
      (asked ? answer(asked, text, room, entries) : null);
    if (!parsed) return;
    this.questions.delete(key);
    this.diagnostics?.log({ room, from: message.nickname || null, text });
    const respond = (msg) => {
      this.diagnostics?.log({ room, reply: String(msg) });
      void s.send(msg);
    };
    const { cmd, q, targets } = parsed;
    const lead = this.leader(room);
    // Every installation records a question it would act on; only the leader asks it.
    const ask = (theaters) => {
      if (key) this.questions.set(key, { at: this.clock(), kind: 'theater', parsed });
      return lead && respond(this.which(parsed, theaters, entries, room));
    };
    if (parsed.usage) return lead && respond(usage(parsed.id, parsed.destination));
    if (targets?.ambiguous) return ask(targets);
    if (cmd === 'help') return lead && respond(this.help(q, room, entries));
    if (cmd === 'theaters') return lead && respond(this.list(q === 'all', room, entries));
    if (cmd === 'now' && (!targets || targets.length > 1))
      return lead && respond(this.nowPlaying(targets || local, entries, room));
    if (['find', 'streams', 'contribute'].includes(cmd))
      return lead && this.answer(cmd, q, respond, parsed.named);
    // Each installation updates itself, answering once for its theaters here.
    if (cmd === 'update') {
      const mine = (targets || local).filter((t) => t.node === this.node && t.room === room);
      if (mine.length && this.updates)
        void this.updates
          .command()
          .then((msg) => respond(mine.map((t) => t.name).join(' + ') + ': ' + msg));
      return;
    }
    if (!targets) {
      if (local.length === 1) return this.target(room, s, parsed, local[0], message, respond, key);
      // Several theaters and none named: ask which, but only about something playable.
      if (!local.length) return;
      if (['play', 'q'].includes(cmd) && q && !q.startsWith('folders ')) {
        try {
          selectRequest(q, this.players.library, this.store.config().playback);
        } catch (e) {
          if (e.code !== 'CLOSE') return;
          if (key)
            this.questions.set(key, { at: this.clock(), kind: 'close', parsed, choice: e.closest });
          return lead && respond(e.message + ' Play it?');
        }
      }
      return ask(local);
    }
    if (targets.length > 1) {
      if (!groupCommands.has(cmd) || (cmd === 'q' && !q)) return ask(targets);
      if (this.clock() - s.since < SETTLE) {
        if (lead) respond('Theater discovery is starting. Try again shortly.');
        return;
      }
      return this.groups.command(room, s, { cmd, q, targets }, message, respond);
    }
    return this.target(room, s, parsed, targets[0], message, respond, key);
  }

  target(room, s, parsed, t, message, respond, key) {
    const { cmd, q, mutates } = parsed;
    const route = { cmd, q, target: t };
    // Wait for membership to converge so two installations cannot both act.
    // The owner says so; the others may already be settled and stay silent.
    if (mutates && this.clock() - s.since < SETTLE) {
      if (t.node === this.node)
        respond(t.name + ': Theater discovery is starting. Try again shortly.');
      return;
    }
    // A command for a grouped screen controls its group.
    if (this.groups.targetCommand(room, s, route, message, respond)) return;
    if (t.node !== this.node) return;
    const player = this.players.items.get(t.id);
    if (!player) return;
    if (t.room !== room && mutates && !['open', 'turns'].includes(s.session?.mode))
      return respond('Requests to other rooms are unavailable in this room’s current mode.');
    const reply = (msg) => respond(player.config.name + ': ' + msg);
    const execute = () => {
      if (this.players.items.get(t.id) !== player)
        return reply('Theater configuration changed; try again.');
      if (player.sync && mutates)
        return reply(
          'This theater is in a synchronized group. Say shuffle on it to split it first.',
        );
      try {
        player.run(cmd, q, reply);
      } catch (e) {
        // A close title or several folders become a question this person can answer.
        const kind = { CLOSE: 'close', FOLDER: 'folder' }[e.code];
        if (kind && key)
          this.questions.set(key, {
            at: this.clock(),
            kind,
            parsed: { ...parsed, targets: [t], named: true },
            choice: e.closest,
            choices: e.choices,
            folder: e.folder,
          });
        // An unrecognized title is ordinary chat unless a theater was named.
        if (e.code !== 'NO_MATCH' || parsed.named)
          reply(e.message + (kind === 'close' ? ' Play it?' : ''));
      }
    };
    // Requests from another room need the destination room's consent.
    if (t.room !== room && mutates)
      return this.external.request(room, route, message, execute, respond);
    execute();
  }

  which(parsed, theaters, entries, room) {
    const local = entries.filter((t) => t.room === room);
    const names = theaters.slice(0, 5).map((t) => displayName(t, entries, room));
    if (groupCommands.has(parsed.cmd) && local.length > 1) names.push('all');
    return (
      'Which theater? ' +
      (names.length > 1 ? names.slice(0, -1).join(', ') + ' or ' + names.at(-1) : names[0]) +
      (theaters.length > 5 ? ' (more: theaters)' : '')
    );
  }

  help(topic, room, entries) {
    const local = entries.filter((t) => t.room === room);
    const title = catalogEntries(this.players.library)[0]?.name;
    const folder = title?.includes('/') ? title.split('/')[0] : undefined;
    return (
      help(topic, {
        theater: local[0] ? displayName(local[0], entries, room) : undefined,
        title: title ? displayTitle(title) : undefined,
        folder,
      }) + (local.length ? '' : '\nNo theaters in this room. Say theaters all to find others.')
    );
  }

  nowPlaying(theaters, entries, room) {
    if (!theaters.length) return 'No theaters in this room. Say theaters all to find others.';
    return (
      theaters
        .slice(0, 8)
        .map(
          (t) =>
            displayName(t, entries, room).slice(0, 100) +
            ': ' +
            (t.current
              ? displayTitle(t.current) + (t.state === 'playing' ? '' : ' (' + t.state + ')')
              : t.state) +
            (t.available ? '' : ' / unavailable'),
        )
        .join('\n') + (theaters.length > 8 ? '\nMore: theaters' : '')
    );
  }

  list(all, room, entries) {
    const shown = entries.filter((t) => all || t.room === room);
    if (!shown.length)
      return 'No theaters found' + (all ? '.' : ' here. Say theaters all to find others.');
    const groups = this.groups.active(room);
    return (
      shown
        .slice(0, 12)
        .map(
          (t) =>
            displayName(t, entries, room).slice(0, 130) +
            ': ' +
            (t.available ? t.state : 'unavailable'),
        )
        .join('\n') +
      (shown.length > 12 ? '\n' + (shown.length - 12) + ' more' : '') +
      (groups.length
        ? '\nIn sync here: ' +
          groups
            .map((g) => g.members.map((t) => t.name).join(' + '))
            .join(' · ')
            .slice(0, 350)
        : '') +
      '\nTry: play <title> on ' +
      displayName(shown[0], entries, room) +
      ' | help'
    );
  }

  // Questions about the shared library, answered from this installation's view.
  answer(cmd, q, respond, named) {
    const c = this.store.config(),
      library = this.players.library;
    if (cmd === 'contribute')
      return respond(
        c.contributions.publicUrl
          ? 'Contribute media: ' + c.contributions.publicUrl
          : 'Public contributions are not available here.',
      );
    if (cmd === 'streams')
      return respond(
        catalogEntries(library)
          .filter((x) => isStreamName(x.name))
          .map((x) => displayTitle(x.name))
          .join(' · ') || 'No streams in the library.',
      );
    const matches = searchCatalog(library, q);
    if (!matches.length) return named && respond('No matching media.');
    respond(
      (matches.close ? 'Not found. Closest:\n' : '') +
        matches
          .slice(0, 8)
          .map((x) => displayTitle(x.relative) + (isStreamName(x.relative) ? ' [stream]' : ''))
          .join('\n') +
        (matches.length > 8 ? '\n' + matches.length + ' matches; be more specific.' : ''),
    );
  }
  // Refresh room membership and advertise at a bounded cadence.
  tick() {
    if (this.closed) return;
    this.external.tick();
    this.groups.tick();
    if (this.busy) return;
    const now = this.clock();
    if (now - this.lastTick < 1000) return;
    this.lastTick = now;
    this.busy = true;
    this.refresh()
      .then(async () => {
        if (this.closed) return;
        if (this.clock() - this.lastPublish >= HEARTBEAT) {
          this.lastPublish = this.clock();
          await this.publish();
        }
      })
      .catch((e) => {
        this.error = e.message;
      })
      .finally(() => {
        this.busy = false;
      });
  }
  // Expose directory entries and room readiness for the operator.
  // Remote positions are as old as their last advertisement; advance playing
  // ones to now so every installation's status page shows the same moment.
  status() {
    const now = this.clock(),
      seen = new Map([...this.remote.values()].map((p) => [p.node, p.seen]));
    const advance = (t) =>
      !seen.has(t.node) || !/^playing/i.test(t.state) || t.position === null
        ? t
        : {
            ...t,
            position: Math.min(
              t.duration ?? Infinity,
              t.position + (now - seen.get(t.node)) / 1000,
            ),
          };
    return {
      node: this.node,
      installations: [
        { node: this.node, name: this.store.config().network.name, age: 0, cache: this.cache() },
        ...[...this.remote.values()].map((p) => ({
          node: p.node,
          name: p.name,
          age: now - p.seen,
          cache: p.cache,
        })),
      ],
      entries: this.entries().map(advance),
      externalRequests: this.external.status(),
      groups: this.groups.status(),
      error: this.nameConflict(),
      rooms: this.rooms
        .status()
        .rooms.filter((r) => this.wants(r.url))
        .map((r) => ({
          ...r,
          household: this.rooms.household(r.url),
          home: r.url === this.home(),
        })),
    };
  }
  // Installation names must be unique in the household (PLAN.md 1.1).
  nameConflict() {
    const home = roomUrl(this.store.config().mrrUrl),
      name = fold(this.store.config().network.name);
    if (!home) return null;
    const room = this.rooms.identity(home),
      now = this.clock();
    const same = [...this.remote.values()].find(
      (p) =>
        now - p.seen <= TTL && fold(p.name) === name && p.theaters.some((t) => t.room === room),
    );
    return same
      ? 'Another installation in this household is also named ' +
          same.name +
          '. Rename one in Settings.'
      : null;
  }
  // Disconnect the directory spectators.
  close() {
    this.closed = true;
    this.external.close();
    this.groups.close();
    for (const stop of this.unsubscribe) stop();
    this.rooms.want('directory', []);
  }
}
