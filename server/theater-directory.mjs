// Discover theater players across MRR rooms and route chat to one owner. This directory is separate from storage peer discovery and does not transport media.

import { createHash } from 'node:crypto';
import { Rooms, roomUrl } from './mrr/connection.mjs';
import { ExternalRequests } from './external-requests.mjs';
import { matchTheaters } from './theater-search.mjs';
import { RoomGroups } from './room-groups.mjs';
import { displayTitle } from './playback-display.mjs';
import { parse, help } from './chat/grammar.mjs';
import { searchMedia } from './requests.mjs';
import { catalogEntries } from './library/catalog.mjs';
const PROTOCOL = 'rt2-theaters/2',
  TTL = 90000,
  HEARTBEAT = 15000,
  SETTLE = 18000;
const idPattern = /^[a-zA-Z0-9_-]{1,80}$/;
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
// Validate bounded, untrusted hidden-chat advertisements before adding them to the directory.
export function parseAdvertisement(text) {
  if (typeof text !== 'string' || text.length > 32000) return null;
  let m;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    m?.p !== PROTOCOL ||
    typeof m.node !== 'string' ||
    !idPattern.test(m.node) ||
    typeof m.name !== 'string' ||
    m.name.length > 80 ||
    !Array.isArray(m.rooms) ||
    m.rooms.length > 64 ||
    !Array.isArray(m.theaters) ||
    m.theaters.length > 32
  )
    return null;
  if (m.rooms.some((u) => typeof u !== 'string' || roomUrl(u) !== u)) return null;
  const ids = new Set(),
    theaters = [];
  for (const t of m.theaters) {
    if (
      !t ||
      typeof t.id !== 'string' ||
      !idPattern.test(t.id) ||
      ids.has(t.id) ||
      typeof t.name !== 'string' ||
      !t.name.trim() ||
      t.name.length > 80 ||
      typeof t.room !== 'string' ||
      roomUrl(t.room) !== t.room ||
      typeof t.state !== 'string' ||
      t.state.length > 80 ||
      typeof t.ready !== 'boolean' ||
      typeof t.available !== 'boolean' ||
      (t.current !== null && (typeof t.current !== 'string' || t.current.length > 200))
    )
      return null;
    ids.add(t.id);
    theaters.push({
      id: t.id,
      name: t.name,
      room: t.room,
      state: t.state,
      ready: t.ready,
      available: t.available,
      current: t.current,
      handle: theaterHandle(m.node, t.id, t.name),
      address: theaterAddress(m.node, t.id),
      node: m.node,
      installation: m.name,
    });
  }
  return { node: m.node, name: m.name, rooms: [...new Set(m.rooms)], theaters };
}
const fold = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const groupCommands = new Set(['play', 'q', 'youtube', 'pause', 'resume', 'skip', 'seek', 'shuffle']);

// The shortest name that identifies a theater from this room.
export function displayName(t, entries, room) {
  const unique = entries.filter((x) => x.room === t.room && fold(x.name) === fold(t.name)).length === 1;
  return (unique ? t.name : t.handle) + (t.room !== room ? ' at ' + new URL(t.room).host : '');
}

// Resolve a theater name said in chat: "all", a list ("bravo and charlie"), a
// name or unique prefix here, or "cinema at host" / "host/cinema" elsewhere.
// Several matches for one name are marked ambiguous.
export function resolveTheaters(name, room, entries, { spelling = false } = {}) {
  const local = entries.filter((t) => t.room === room);
  const value = name.trim().replace(/^"(.*)"$/s, '$1');
  if (/^all( theaters)?$/.test(fold(value))) return local;
  // Handles and addresses are unique everywhere.
  const id = entries.filter((t) => t.address === fold(value) || t.handle === fold(value));
  if (id.length) return id;
  const at = /^(.+?)\s+at\s+([^\s/]+)$/i.exec(value);
  const slash = /^([^\s/]+\.[^\s/]+)\/(.+)$/.exec(value);
  if (at || slash) {
    const host = fold(at ? at[2] : slash[1]);
    const scope = entries.filter((t) => new URL(t.room).host === host);
    if (scope.length) return mark(matchTheaters(at ? at[1] : slash[2], scope, { spelling }));
  }
  const whole = matchTheaters(value, local, { spelling });
  if (whole.length) return mark(whole);
  const parts = value.split(/\s*,\s*|\s+and\s+/i).filter(Boolean);
  if (parts.length < 2) return [];
  const each = parts.map((part) => matchTheaters(part, local, { spelling }));
  return each.every((m) => m.length === 1) ? [...new Map(each.flat().map((t) => [t.address, t])).values()] : [];
}
function mark(found) {
  if (found.length > 1) found.ambiguous = true;
  return found;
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
      lastPublish: -Infinity,
      busy: false,
      closed: false,
    });
    this.external = new ExternalRequests(this, { clock });
    this.groups = new RoomGroups(this);
    this.players.discovery = { node, entries: () => this.entries() };
    this.unsubscribe = [
      rooms.on('ready', () => { this.lastPublish = -Infinity; }),
      rooms.on('chat', (room, m) => {
        if (!this.wants(room.url)) return;
        this.groups.observeClock(room.url, m);
        if (m.bot || m.hidden) {
          this.external.observe(room.url, m);
          if (this.groups.receive(room.url, room, m)) return;
          this.receive(m, room.url);
          return;
        }
        if (room.ready && typeof m.text === 'string') this.handle(room.url, room, m.text, m);
      }),
    ];
  }
  wants(url) {
    return !!this.rooms.wanted.get('directory')?.has(url);
  }
  // Advertise enabled players owned by this installation, including readiness and current state.
  local() {
    return [...this.players.items.values()]
      .filter((t) => t.config.enabled && roomUrl(t.config.mrrUrl))
      .map((t) => {
        const x = t.status(),
          id = t.config.id;
        return {
          id,
          name: t.config.name,
          room: roomUrl(t.config.mrrUrl),
          state: String(x.state).slice(0, 80),
          ready: !!t.ready,
          available: !t.headless && t.allowed(),
          current: x.current ? String(x.current).slice(0, 200) : null,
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
  // Accept only hidden bot advertisements matching the theater protocol.
  receive(m, room) {
    if (m?.hidden !== true || m?.bot !== true) return;
    const a = parseAdvertisement(m.text);
    if (!a || a.node === this.node || (!this.remote.has(a.node) && this.remote.size >= 256)) return;
    const sockets = this.remote.get(a.node)?.sockets || new Map();
    if (room && typeof m.socketId === 'string') sockets.set(room, m.socketId);
    this.remote.set(a.node, { ...a, sockets, seen: this.clock() });
  }
  // Return rooms whose spectator handshake has completed.
  readyRooms() {
    return this.rooms.ready().map((r) => r.url).filter((url) => this.wants(url));
  }
  // Serialize local entries, omitting derived values that receivers recompute.
  snapshot() {
    return {
      p: PROTOCOL,
      node: this.node,
      name: this.store.config().network.name,
      rooms: this.readyRooms(),
      theaters: this.local().map(
        ({ id, name, room, state, ready, available, current }) => ({
          id,
          name,
          room,
          state,
          ready,
          available,
          current,
        }),
      ),
    };
  }
  // Join the configured rooms and the public MRR instances. Never dial URLs
  // contained in remote advertisements.
  async refresh() {
    const configured = [...new Set(this.local().map((t) => t.room))];
    // Storage-only installations need not join every MRR instance for theaters.
    if (!configured.length) {
      if (this.readyRooms().length) await this.publish();
      this.rooms.want('directory', []);
      this.remote.clear();
      return;
    }
    this.rooms.want('directory', [...configured, ...(await this.rooms.directory())]);
  }
  // Broadcast the current local directory to ready rooms.
  async publish() {
    const text = JSON.stringify(this.snapshot());
    await Promise.all(this.readyRooms().map((url) => this.rooms.get(url).send(text, true)));
  }
  leader(room) {
    // One deterministic responder for non-targeted directory/list/errors.
    const nodes = [
      this.node,
      ...[...this.remote.values()]
        .filter((p) => this.clock() - p.seen <= TTL && p.rooms.includes(room))
        .map((p) => p.node),
    ];
    return nodes.sort()[0] === this.node;
  }
  // Parse viewer chat and act on it. Room-wide answers come from one leader;
  // a command for one theater runs only on the installation that owns it.
  handle(room, s, text, message = {}) {
    if (this.external.vote(room, { ...message, text })) return;
    const entries = this.entries(), local = entries.filter((t) => t.room === room);
    const parsed = parse(text, (name, options) => resolveTheaters(name, room, entries, options));
    if (!parsed) return;
    const respond = (msg) => void s.send(msg);
    const by = parsed.mutates && message.nickname ? ' (' + String(message.nickname).slice(0, 40) + ')' : '';
    const { cmd, q, targets } = parsed;
    const lead = this.leader(room);
    if (targets?.ambiguous) return lead && respond(this.which(parsed, targets, entries, room));
    if (cmd === 'help') return lead && respond(this.help(q, room, entries));
    if (cmd === 'theaters') return lead && respond(this.list(q === 'all', room, entries));
    if (cmd === 'now' && (!targets || targets.length > 1))
      return lead && respond(this.nowPlaying(targets || local, entries, room));
    if (['find', 'streams', 'contribute'].includes(cmd)) return lead && this.answer(cmd, q, respond, parsed.named);
    if (!targets) {
      if (local.length === 1) return this.target(room, s, parsed, local[0], message, respond, by);
      // Several theaters and none named: ask which, but only about a real title.
      if (!local.length || !lead) return;
      if (['play', 'q'].includes(cmd) && q && !q.startsWith('folders ') &&
          !searchMedia(q, this.players.library, this.store.config().playback, { bestOnly: true }).length) return;
      return respond(this.which(parsed, local, entries, room));
    }
    if (targets.length > 1) {
      if (!groupCommands.has(cmd) || (cmd === 'q' && !q)) return lead && respond(this.which(parsed, targets, entries, room));
      if (this.clock() - s.since < SETTLE) {
        if (lead) respond('Theater discovery is starting. Try again shortly.');
        return;
      }
      return this.groups.command(room, s, { cmd, q, targets }, message, (msg) => respond(msg + by));
    }
    return this.target(room, s, parsed, targets[0], message, respond, by);
  }

  target(room, s, parsed, t, message, respond, by) {
    const { cmd, q, mutates } = parsed;
    const route = { cmd, q, target: t };
    // Wait for membership to converge so two installations cannot both act.
    if (mutates && this.clock() - s.since < SETTLE) {
      if (this.leader(room)) respond('Theater discovery is starting. Try again shortly.');
      return;
    }
    // A command for a grouped screen controls its group.
    if (t.room === room && this.groups.targetCommand(room, s, route, message, (msg) => respond(msg + by))) return;
    if (t.node !== this.node) return;
    const player = this.players.items.get(t.id);
    if (!player || !player.config.enabled) return;
    if (t.room !== room && mutates && !['open', 'turns'].includes(s.session?.mode))
      return respond('Requests to other rooms are unavailable in this room’s current mode.');
    const reply = (msg) => respond(player.config.name + ': ' + msg + by);
    const execute = () => {
      if (this.players.items.get(t.id) !== player || !player.config.enabled) return reply('Theater configuration changed; try again.');
      if (player.sync && mutates) return reply('This theater is in a synchronized group. Say shuffle on it to split it first.');
      try {
        player.run(cmd, q, reply);
      } catch (e) {
        // An unrecognized title is ordinary chat unless a theater was named.
        if (e.code !== 'NO_MATCH' || parsed.named) reply(e.message);
      }
    };
    // Requests from another room need the destination room's consent.
    if (t.room !== room && mutates) return this.external.request(room, route, message, execute, respond);
    execute();
  }

  which(parsed, theaters, entries, room) {
    const say = (name) => (parsed.id === 'list' ? 'queue' : parsed.id === 'now' ? 'now playing' :
      parsed.id.replace('-', ' ')) + (parsed.q ? ' ' + parsed.q.replace(/^folders /, '') : '') + ' on ' + name;
    const local = entries.filter((t) => t.room === room);
    return ['Which theater?', ...theaters.slice(0, 5).map((t) => say(displayName(t, entries, room))),
      ...(groupCommands.has(parsed.cmd) && local.length > 1 ? [say('all') + ' (in sync)'] : []),
      ...(theaters.length > 5 ? ['More: theaters'] : [])].join('\n');
  }

  help(topic, room, entries) {
    const local = entries.filter((t) => t.room === room);
    const title = catalogEntries(this.players.library)[0]?.name;
    const folder = title?.includes('/') ? title.split('/')[0] : undefined;
    return help(topic, {
      theater: local[0] ? displayName(local[0], entries, room) : undefined,
      title: title ? displayTitle(title) : undefined, folder,
    }) + (local.length ? '' : '\nNo theaters in this room. Say theaters all to find others.');
  }

  nowPlaying(theaters, entries, room) {
    if (!theaters.length) return 'No theaters in this room. Say theaters all to find others.';
    return theaters.slice(0, 8).map((t) => displayName(t, entries, room).slice(0, 100) + ': ' +
      (t.current ? displayTitle(t.current) + (t.state === 'playing' ? '' : ' (' + t.state + ')') : t.state) +
      (t.available ? '' : ' / unavailable')).join('\n') + (theaters.length > 8 ? '\nMore: theaters' : '');
  }

  list(all, room, entries) {
    const shown = entries.filter((t) => all || t.room === room);
    if (!shown.length) return 'No theaters found' + (all ? '.' : ' here. Say theaters all to find others.');
    const groups = this.groups.active(room);
    return shown.slice(0, 12).map((t) => displayName(t, entries, room).slice(0, 130) + ': ' +
      (t.available ? t.state : 'unavailable')).join('\n') +
      (shown.length > 12 ? '\n' + (shown.length - 12) + ' more' : '') +
      (groups.length ? '\nIn sync here: ' + groups.map((g) => g.members.map((t) => t.name).join(' + ')).join(' · ').slice(0, 350) : '') +
      '\nTry: play <title> on ' + displayName(shown[0], entries, room) + ' | help';
  }

  // Questions about the shared library, answered from this installation's view.
  answer(cmd, q, respond, named) {
    const c = this.store.config(), library = this.players.library;
    if (cmd === 'contribute')
      return respond(c.contributions.publicUrl && c.folders.some((f) => f.contributions)
        ? 'Contribute media: ' + c.contributions.publicUrl : 'Public contributions are not available here.');
    if (cmd === 'streams')
      return respond((library.streams?.() || c.playback.streams)
        .map((x) => x.name + (x.usable === false ? ' (approval needed)' : '')).join(' · ') || 'No live streams.');
    const matches = searchMedia(q, library, c.playback);
    if (!matches.length) return named && respond('No matching media.');
    respond(matches.slice(0, 8).map((x) => displayTitle(x.relative) +
      (x.kind === 'stream' ? ' [stream]' : '') + (x.usable === false ? ' [approval needed]' : '')).join('\n') +
      (matches.length > 8 ? '\n' + matches.length + ' matches; be more specific.' : ''));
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
  status() {
    return {
      entries: this.entries(),
      externalRequests: this.external.status(),
      groups: this.groups.status(),
      error: this.rooms.fetchError,
      rooms: this.rooms.status().rooms.filter((r) => this.wants(r.url)),
    };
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
