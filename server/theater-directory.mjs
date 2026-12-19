// Discover theater players across MRR rooms and route chat to one owner. This directory is separate from storage peer discovery and does not transport media.

import { createHash } from 'node:crypto';
import { io } from 'socket.io-client';
import { immutableJSONPatch } from 'immutable-json-patch';
import { DIRECTORY } from './discovery.mjs';
import { ExternalRequests } from './external-requests.mjs';
import { matchTheaters } from './theater-search.mjs';
import { RoomGroups } from './room-groups.mjs';
import { displayTitle } from './playback-display.mjs';
import { parseCommand, COMMANDS, changesPlayback } from './requests.mjs';
const PROTOCOL = 'rt2-theaters/1',
  TTL = 90000,
  HEARTBEAT = 15000,
  SETTLE = 18000;
const idPattern = /^[a-zA-Z0-9_-]{1,80}$/;
const commands = new Set(Object.keys(COMMANDS));
const slug = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 30) || 'theater';
// Canonicalize room identity to its HTTP(S) origin and reject embedded credentials.
export function roomUrl(value) {
  try {
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}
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
      typeof t.prefix !== 'string' ||
      !t.prefix ||
      t.prefix.length > 40 ||
      /\s/.test(t.prefix) ||
      (t.requirePrefix !== undefined && typeof t.requirePrefix !== 'boolean') ||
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
      prefix: t.prefix,
      // Older peers do not understand bare commands. Do not include them in a bare group.
      requirePrefix: t.requirePrefix ?? true,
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
// Prefer a friendly selector when it uniquely identifies a theater across the known network.
// Stable full handles remain available when two installations use the same name.
export function theaterSelector(t, entries, room = null) {
  const name = slug(t.name);
  const unique = entries.filter((x) => x.room === t.room && slug(x.name) === name).length === 1;
  const selector = unique ? name : t.handle;
  if (room && t.room !== room) return new URL(t.room).host + '/' + selector;
  return room ? selector : entries.filter((x) => slug(x.name) === name).length === 1 ? name : t.handle;
}

// Normalize syntax separately from name matching. The matcher handles fragments and typos.
const norm = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const unquote = (s) => s.startsWith('"') && s.endsWith('"') && s.length >= 2 ? s.slice(1, -1) : s;
const groupCommands = new Set(['play', 'q', 'youtube', 'pause', 'resume', 'skip', 'seek', 'shuffle']);
const argumentCommands = new Set(['play', 'q', 'youtube', 'seek']);
const targeted = new Set([...groupCommands, 'youtube', 'now', 'info', 'streams', 'contribute']);
const allNames = new Set(['all', 'all theaters', 'every theater', 'both', 'both theaters']);
const verb = (cmd) => cmd === 'q' ? 'queue' : cmd;

function named(value, entries, options) {
  return matchTheaters(unquote(value.trim()), entries, options);
}

// Resolve the destination only within this room unless a hostname is supplied.
function naturalSelector(value, room, entries, cmd) {
  const local = entries.filter((t) => t.room === room);
  let name = value.trim(), scope = local, remote = false;
  const at = /^(.+?)\s+at\s+([^\s/]+)$/i.exec(name);
  const slash = /^([^\s/]+)\/(.+)$/.exec(name);
  if (at || slash) {
    const host = norm(at ? at[2] : slash[1]);
    if (entries.some((t) => new URL(t.room).host === host) ||
        /^(?:[a-z0-9-]+\.)+[a-z0-9-]+(?::\d+)?$/i.test(host)) {
      scope = entries.filter((t) => new URL(t.room).host === host);
      name = at ? at[1] : slash[2];
      remote = true;
    }
  }
  if (!remote && allNames.has(norm(name))) {
    if (!groupCommands.has(cmd)) return { error: 'Choose one theater for this command.' };
    if (!local.length) return { error: 'No theaters here. Try !theaters all.' };
    if (norm(name).startsWith('both') && local.length !== 2)
      return { error: 'There are ' + local.length + ' theaters here. Say all theaters or name the ones you want.' };
    return { targets: local };
  }
  // An actual full name containing "and" wins over interpreting it as a list.
  const exact = named(name, scope, { fuzzy: false });
  if (exact.length) return { found: exact };
  if (!remote && groupCommands.has(cmd) && /,|\s+and\s+/i.test(name)) {
    const parts = name.split(/\s*,\s*|\s+and\s+/i).filter(Boolean);
    const matches = parts.map((part) => named(part, local));
    if (parts.length > 1 && matches.every((m) => m.length === 1))
      return { targets: [...new Map(matches.flat().map((t) => [t.address, t])).values()] };
    if (matches.some((m) => m.length))
      return { error: 'Unknown or ambiguous group member. Use !theaters.' };
  }
  const found = named(name, scope);
  if (found.length) return { found };
  if (remote || /^\p{N}+$/u.test(norm(name)) || /^(?:theater|theatre|screen)\s+\S/i.test(norm(name)))
    return { error: 'No theater named ' + name.slice(0, 100) + '. Use !theaters.' };
  return null;
}

// Scan unquoted " on " separators from right to left. A suffix that is
// not a recognized destination normally remains part of the media title.
function naturalRoute(cmd, q, room, entries) {
  if (!targeted.has(cmd) || !q) return null;
  const splits = [];
  let quoted = false;
  for (let i = 0; i < q.length; i++) {
    if (q[i] === '"') quoted = !quoted;
    if (!quoted && q.slice(i, i + 4).toLowerCase() === ' on ') splits.push(i);
  }
  const candidates = splits.reverse().map((i) => ({ media: q.slice(0, i), name: q.slice(i + 4) }));
  if (/^on\s+/i.test(q)) candidates.push({ media: '', name: q.slice(3) });
  if (!argumentCommands.has(cmd)) candidates.push({ media: '', name: q });
  for (const { media, name } of candidates) {
    const selected = naturalSelector(name, room, entries, cmd);
    if (!selected) continue;
    if (selected.error) return { kind: 'error', message: selected.error };
    const query = unquote(media.trim());
    if (selected.targets) return { kind: 'group', cmd, q: query, targets: selected.targets };
    if (selected.found.length === 1) return { kind: 'target', cmd, q: query, target: selected.found[0] };
    return { kind: 'error', message: choosePrompt(selected.found, entries, cmd, query, room) };
  }
  if (!argumentCommands.has(cmd)) return { kind: 'error', message: 'Unknown theater. Use !theaters.' };
  return null;
}

export function naturalName(t, entries, room) {
  const unique = entries.filter((x) => x.room === t.room && norm(x.name) === norm(t.name)).length === 1;
  const name = unique && !allNames.has(norm(t.name)) ? t.name : t.handle;
  return name + (t.room !== room ? ' at ' + new URL(t.room).host : '');
}

function example(cmd, q, name = '', prefix = '!') {
  const media = /\son\s/i.test(q) ? '"' + q + '"' : q;
  return prefix + verb(cmd) + (media ? ' ' + media : '') + (name ? ' on ' + name : '');
}

// Use the shortest syntax that the selected players actually accept.
// Bare transport verbs need a destination. Read-only requests use full phrases.
function preferredExample(cmd, q, name, targets) {
  const acceptsBare = targets.length > 0 &&
    targets.every((t) => t.requirePrefix !== true);
  const phrase = {find:'find title',now:'now playing',streams:'show streams',info:'theater info',
    contribute:'how to contribute',q:'show queue'}[cmd];
  if (acceptsBare && phrase && (cmd !== 'q' || !q))
    return phrase + (q ? ' '+q : '') + (name ? ' on '+name : '');
  const media = ['play', 'q', 'youtube'].includes(cmd) && !!q;
  const transport = ['skip', 'pause', 'resume', 'seek', 'shuffle'].includes(cmd) && !!name;
  return example(cmd, q, name, acceptsBare && (media || transport) ? '' : '!');
}

function choosePrompt(targets, entries, cmd, q, room) {
  const lines = targets.slice(0, 5).map((t) =>
    preferredExample(cmd, q.slice(0, 100), naturalName(t, entries, room), [t]));
  const local = entries.filter((t) => t.room === room);
  const together = targets.length > 1 && targets.length === local.length &&
    targets.every((t) => t.room === room) && groupCommands.has(cmd)
    ? '\nTogether: ' + preferredExample(cmd, q.slice(0, 100), 'all theaters', local) : '';
  return 'Which theater?\n' + lines.join('\n') + together +
    (targets.length > 5 ? '\nMore: !theaters' : '');
}

// Teach by example. Names and prefixes come from current room membership,
// not a hardcoded screen number or a global installation preference.
export function theaterHelp(topic, room, entries, groups = []) {
  const local = entries.filter((t) => t.room === room);
  const first = local[0];
  const second = local[1] || first;
  const name = first ? naturalName(first, entries, room) : 'theater name';
  const secondName = second ? naturalName(second, entries, room) : name;
  const target = local.length > 1 ? name : '';
  const one = first ? [first] : [];
  const play = preferredExample('play', 'movie', target, one);
  const queue = preferredExample('q', 'movie', local.length > 1 ? secondName : '', second ? [second] : []);
  const all = (cmd, q = '') => preferredExample(cmd, q, 'all theaters', local);
  const key = topic.trim().toLowerCase();
  const heading = 'RoverTheater';
  const bare = local.length && local.every(t=>!t.requirePrefix);
  const help = bare ? 'theater help' : '!help';
  const more = ['playback','groups','remote'].map(topic=>help+' '+topic).join(' | ');

  if (key === 'playback') return [
    heading + ': playback',
    play,
    queue,
    preferredExample('q', '', target, one) + ' (view queue)',
    ...['skip', 'pause', 'resume'].map((cmd) => preferredExample(cmd, '', name, one)),
    preferredExample('seek', '1:23', name, one),
    preferredExample('youtube', 'search', target, one),
    bare ? 'show streams | how to contribute' : '!streams | !contribute',
  ].join('\n');

  if (key === 'groups') return [
    heading + ': groups',
    all('play', 'movie') + ' (play together)',
    all('youtube', 'search'),
    ...(local.length > 1 ? [
      preferredExample('play', 'movie', name + ' and ' + secondName, [first, second])
    ] : []),
    all('q', 'movie') + ' | ' + all('skip'),
    all('pause') + ' | ' + all('resume'),
    all('seek', '1:23'),
    all('shuffle') + ' (independent autoplay)',
    preferredExample('play', 'movie', name, one) + ' (split one screen)',
    ...(groups.length ? ['Queue and transport commands on a grouped screen control its group.'] : []),
  ].join('\n');

  if (key === 'remote') {
    const remote = entries.find((t) => t.room !== room);
    return [heading + ': other instances', bare ? 'show theaters all' : '!theaters all',
      preferredExample('play', 'movie', remote ? naturalName(remote, entries, room) : 'Cinema at rover.example', remote ? [remote] : []),
      'The destination may ask its viewers first.',
      'Vote with yes ID or no ID.'].join('\n');
  }

  const cmd = parseCommand('!' + key, '!')?.cmd;
  if (key && Object.hasOwn(COMMANDS, cmd) && cmd !== 'help') {
    const args = { play: 'movie', q: 'movie', seek: '1:23', youtube: 'search', find: 'movie' };
    const destination = ['skip', 'pause', 'resume', 'seek', 'shuffle'].includes(cmd)
      ? name : targeted.has(cmd) ? target : '';
    return [heading + ': ' + verb(cmd), COMMANDS[cmd].description,
      preferredExample(cmd, args[cmd] || '', destination, one),
      ...(cmd === 'q' ? [preferredExample('q', '', target, one) + ' (view queue)'] : []),
      ...(groupCommands.has(cmd) ? ['See '+help+' groups for synchronized playback.'] : [])].join('\n');
  }

  if (!local.length) return [heading, 'No theaters here.', '!theaters all: find other theaters', more].join('\n');
  return [
    heading,
    play,
    ...(local.length > 1 ? [all('play', 'movie')] : []),
    queue,
    bare ? 'find title movie | now playing | show theaters' : '!find movie | !now | !theaters',
    more,
  ].join('\n');
}

// Resolve directory commands, explicit @addresses and local shorthand; reject ambiguous matches instead of broadcasting.
function routePrefixed(text, room, entries) {
  if (typeof text !== 'string' || text.length > 2000) return null;
  const [token, ...rest] = text.trim().split(/\s+/);
  if (!token) return null;
  if (['!theaters', '!list'].includes(token.toLowerCase())) {
    const all = rest[0]?.toLowerCase() === 'all';
    return {
      kind: 'list',
      all,
      page: Math.max(1, Math.min(1000, parseInt(rest[all ? 1 : 0], 10) || 1)),
    };
  }
  // The standard commands work regardless of any legacy custom prefix.
  const explicit = parseCommand(text, '!');
  if (token.toLowerCase() === '!theaterhelp' || token.toLowerCase() === '!theater' ||
      explicit?.cmd === 'help') return { kind: 'help', topic: rest.join(' ') };
  if (explicit?.cmd === 'now' && !explicit.q) return { kind: 'now' };
  if (explicit && commands.has(explicit.cmd) && rest[0]?.startsWith('@')) {
    const selector = rest.shift().slice(1).toLowerCase();
    if (selector === 'all' || selector.includes(',')) {
      const local = entries.filter((t) => t.room === room);
      const selected = selector === 'all' ? local : selector.split(',').flatMap((name) => {
        const candidates = named(name, local);
        return candidates.length === 1 ? candidates : [];
      });
      if (!selected.length || (selector !== 'all' && selected.length !== selector.split(',').length))
        return { kind: 'error', message: 'Unknown or ambiguous local group member. Use !theaters.' };
      return { kind: 'group', targets: [...new Map(selected.map((t) => [t.address, t])).values()], cmd: explicit.cmd, q: rest.join(' ') };
    }
    let scope = entries, name = selector;
    if (selector.includes('/')) {
      const [host, theater, ...extra] = selector.split('/');
      if (!host || !theater || extra.length) return { kind: 'error', message: 'Use @room-host/theater-name.' };
      scope = entries.filter((t) => new URL(t.room).host === host);
      name = theater;
    }
    // Preserve legacy cross-room exact addresses, but do not fuzzy-search
    // another room unless it was explicitly qualified.
    const exact = named(name, scope, { fuzzy: false });
    const local = scope.filter((t) => t.room === room);
    const here = exact.filter((t) => t.room === room);
    const found = scope !== entries ? named(name, scope) :
      here.length ? here : exact.length ? exact : named(name, local);
    return found.length === 1
      ? { kind: 'target', target: found[0], cmd: explicit.cmd, q: rest.join(' ') }
      : {
          kind: 'error',
          message: found.length
            ? choosePrompt(found, entries, explicit.cmd, rest.join(' '), room)
            : 'No online theater matches @' + selector + '. Use !theaters all.',
        };
  }
  if (explicit && commands.has(explicit.cmd)) {
    const natural = naturalRoute(explicit.cmd, explicit.q, room, entries);
    if (natural) return natural;
    explicit.q = unquote(explicit.q);
  }
  const local = entries.filter((t) => t.room === room);
  const matches = local.flatMap((t) => {
    const p = parseCommand(text, t.prefix);
    return p && commands.has(p.cmd) ? [{ target: t, ...p, q: unquote(p.q) }] : [];
  });
  if (matches.length === 1) return { kind: 'target', ...matches[0], shorthand: true };
  if (matches.length > 1) {
    // These commands operate on the installation's shared library/settings,
    // not the individual player, so one local owner can answer directly.
    const first = matches[0];
    if (['find', 'streams', 'contribute'].includes(first.cmd) &&
        matches.every((m) => m.target.node === first.target.node && m.cmd === first.cmd))
      return { kind: 'target', ...first, shorthand: true };
    return {
      kind: 'error',
      message: choosePrompt(matches.map((m) => m.target), entries, first.cmd, first.q, room),
    };
  }
  // !play without a target works on a single theater even with a custom prefix.
  if (explicit && commands.has(explicit.cmd)) {
    if (local.length === 1)
      return { kind: 'target', target: local[0], ...explicit, shorthand: true };
    if (local.length > 1)
      return { kind: 'error', message: choosePrompt(local, entries, explicit.cmd, explicit.q, room) };
  }
  return null;
}
// Bare commands are deliberately a small subset of the ordinary command
// language, not a second playback API. Generic chat words and aliases always
// require a prefix. A transport verb without a destination is also too vague.
const bareMedia = new Set(['play', 'queue', 'youtube']);
const bareTransport = new Set(['skip', 'pause', 'resume', 'seek', 'shuffle']);

export function routeChat(text, room, entries) {
  if (typeof text !== 'string' || text.length > 2000) return null;
  // Existing explicit syntax (including configured legacy prefixes) wins.
  const explicit = routePrefixed(text, room, entries);
  if (explicit) return explicit;

  const [token, ...rest] = text.trim().split(/\s+/);
  const raw = token.toLowerCase();
  // Require a complete theater-specific phrase for generic conversation words.
  const phrase = text.trim().match(/^(theater help|show theaters|now playing|show queue|show streams|theater info|find title|how to contribute)(?:\s+(.+))?$/i);
  if (phrase) {
    const verbs = {'theater help':'help','show theaters':'theaters','now playing':'now',
      'show queue':'queue','show streams':'streams','theater info':'info',
      'find title':'find','how to contribute':'contribute'};
    const cmd = verbs[phrase[1].toLowerCase()], arg = phrase[2] || '';
    if (cmd === 'find' && !arg) return null;
    if (cmd === 'theaters' && arg && !/^(all|(?:all )?\d+)$/i.test(arg)) return null;
    if (!['find','help','theaters'].includes(cmd) && arg && !/^on .+/i.test(arg)) return null;
    const route = routePrefixed('!' + cmd + ' ' + arg,room,entries);
    const targets = route?.targets || (route?.target ? [route.target] : entries.filter(t=>t.room===room));
    return targets.length && targets.every(t=>!t.requirePrefix) ? route : null;
  }
  if (!rest.length || (!bareMedia.has(raw) && !bareTransport.has(raw))) return null;
  const q = rest.join(' ');
  const cmd = raw === 'queue' ? 'q' : raw;
  const local = entries.filter((t) => t.room === room);
  const natural = naturalRoute(cmd, q, room, entries);

  // For transport commands, only a recognized destination counts as intent.
  // "pause for a minute" and similar ordinary conversation are ignored.
  if (bareTransport.has(raw) && (!natural || natural.kind === 'error')) return null;
  // Queue inspection always needs an explicit prefix, even with a target.
  if (cmd === 'q' && natural && !natural.q && natural.kind !== 'error') return null;
  if (natural?.kind === 'target')
    return natural.target.requirePrefix === true ? null : natural;
  if (natural?.kind === 'group') {
    // Never reinterpret "all" or a named group as just the permissive subset.
    // All participants must accept the prefix-free form.
    return natural.targets.some((t) => t.requirePrefix === true) ? null : natural;
  }
  // For untargeted requests and ambiguity feedback, use the local room's
  // entire membership. Mixed strict/permissive rooms require a prefix here.
  if (!local.length || local.some((t) => t.requirePrefix === true)) return null;
  if (natural) return natural;
  if (!bareMedia.has(raw)) return null;
  return routePrefixed('!' + text.trim(), room, entries);
}

export class TheaterDirectory {
  // Keep transient directory state and room connections; inject transport and clock for integration tests.
  constructor(node, players, store, { connect = io, fetcher = fetch, clock = Date.now, replays } = {}) {
    Object.assign(this, {
      node,
      players,
      store,
      connect,
      fetcher,
      replays,
      clock,
      sockets: new Map(),
      remote: new Map(),
      directory: [],
      lastFetch: -Infinity,
      lastPublish: -Infinity,
      busy: false,
      closed: false,
      error: null,
    });
    this.external = new ExternalRequests(this, { clock });
    this.groups = new RoomGroups(this);
    this.players.discovery = { node, entries: () => this.entries() };
    this.players.remoteTitles = (player) => this.entries()
      .filter((t) => t.node !== this.node && t.room === roomUrl(player.config.mrrUrl))
      .map((t) => t.current).filter(Boolean);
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
          prefix: t.config.prefix,
          requirePrefix: t.config.requirePrefix ?? false,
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
    return [...this.sockets].filter(([, s]) => s.rtReady).map(([url]) => url);
  }
  // Serialize local entries, omitting derived values that receivers recompute.
  snapshot() {
    return {
      p: PROTOCOL,
      node: this.node,
      name: this.store.config().network.name,
      rooms: this.readyRooms(),
      theaters: this.local().map(
        ({ id, name, prefix, requirePrefix, room, state, ready, available, current }) => ({
          id,
          name,
          prefix,
          requirePrefix,
          room,
          state,
          ready,
          available,
          current,
        }),
      ),
    };
  }
  // Connect only to explicitly configured rooms and the existing MRR directory.
  async refresh() {
    const configured = [...new Set(this.local().map((t) => t.room))];
    // Storage-only installations need not connect another spectator to every
    // MRR instance; theater discovery does not depend on shared storage.
    if (!configured.length) {
      if (this.sockets.size) {
        await this.publish();
        for (const s of this.sockets.values()) s.disconnect();
        this.sockets.clear();
      }
      this.remote.clear();
      return;
    }
    if (this.clock() - this.lastFetch > 300000) {
      this.lastFetch = this.clock();
      try {
        const r = await this.fetcher(DIRECTORY, { signal: AbortSignal.timeout(10000) });
        if (!r.ok) throw Error('Directory HTTP ' + r.status);
        const x = await r.json();
        if (!Array.isArray(x)) throw Error('Invalid directory');
        this.directory = x.map((v) => roomUrl(v.url)).filter(Boolean);
        this.error = null;
      } catch (e) {
        this.error = e.message;
      }
    }
    // Only configured rooms and the existing MRR directory are dialed.
    // Never connect to arbitrary URLs contained in remote advertisements.
    const wanted = new Set([...configured, ...this.directory].slice(0, 64));
    for (const [url, s] of this.sockets)
      if (!wanted.has(url)) {
        s.disconnect();
        this.sockets.delete(url);
      }
    for (const url of wanted) if (!this.sockets.has(url)) this.open(url);
  }
  // Create a spectator connection with session revision tracking and resynchronization.
  open(url) {
    const s = this.connect(url, {
      transports: ['websocket', 'polling'],
      timeout: 10000,
      query: { role: 'spectator' },
    });
    this.sockets.set(url, s);
    s.rtReady = false;
    let gen = 0;
    const ack = (event, data) =>
      new Promise((ok, no) =>
        s
          .timeout(8000)
          .emit(event, data, (e, r = {}) => (e || r.error ? no(e || Error(r.error)) : ok(r))),
      );
    s.on('connect', async () => {
      const token = ++gen;
      try {
        await ack('nickname:set', { nickname: 'RoverTheater directory' });
        await ack('session:setRole', { role: 'spectator' });
        if (token !== gen || !s.connected || this.closed) return;
        s.rtReady = true;
        s.rtSince = this.clock();
        s.rtError = null;
        this.lastPublish = -Infinity;
        s.emit('session:resync');
      } catch (e) {
        s.rtError = e.message;
      }
    });
    s.on('disconnect', () => {
      gen++;
      s.rtReady = false;
      s.rtSession = null;
      s.rtRevision = null;
    });
    s.on('connect_error', (e) => {
      s.rtError = e.message;
    });
    s.on('session:sync', (session, revision) => {
      s.rtSession = session;
      s.rtRevision = revision;
    });
    s.on('session:patch', ({ revision, operations }) => {
      if (s.rtSession && revision === s.rtRevision + 1) {
        try {
          s.rtSession = immutableJSONPatch(s.rtSession, operations);
          s.rtRevision = revision;
          return;
        } catch {}
      }
      s.rtSession = null;
      s.rtRevision = null;
      s.emit('session:resync');
    });
    s.on('replay:ready', event => {
      if (s.rtReady && this.sockets.get(url) === s && !this.closed)
        this.replays?.receive(url, event);
    });
    s.on('chat:message', (m) => {
      this.groups.observeClock(url, m);
      if (m?.bot || m?.hidden) {
        this.external.observe(url, m);
        if (this.groups.receive(url, s, m)) return;
        this.receive(m, url);
        return;
      }
      if (s.rtReady && typeof m?.text === 'string') this.handle(url, s, m.text, m);
    });
  }
  // Send bounded chat feedback or hidden announcements through the chosen room.
  send(s, text, hidden = false) {
    if (!s.rtReady || !s.connected) return Promise.resolve(false);
    return new Promise((resolve) =>
      s.timeout(8000).emit('chat:send', { text, bot: true, hidden }, (e, r = {}) => {
        if (e || r.error) {
          s.rtError = e?.message || r.error;
          resolve(false);
        } else resolve(true);
      }),
    );
  }
  // Broadcast the current local directory to ready rooms.
  async publish() {
    const text = JSON.stringify(this.snapshot());
    await Promise.all(
      [...this.sockets.values()].filter((s) => s.rtReady).map((s) => this.send(s, text, true)),
    );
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
  // Resolve target and authorization; only the owning installation executes the command.
  handle(room, s, text, message = {}) {
    if (this.external.vote(room, { ...message, text })) return;
    const entries = this.entries(),
      route = routeChat(text, room, entries);
    if (!route) return;
    const respond = (msg) => void this.send(s, String(msg).slice(0, 2000));
    if (route.kind === 'group') {
      if (this.clock() - s.rtSince < SETTLE) {
        if (this.leader(room)) respond('Theater discovery is starting. Try the group command again shortly.');
        return;
      }
      return this.groups.command(room, s, route, message, respond);
    }
    if (['list', 'help', 'error', 'now'].includes(route.kind)) {
      if (!this.leader(room)) return;
      if (route.kind === 'error') return respond(route.message);
      if (route.kind === 'help') return respond(theaterHelp(route.topic || '', room, entries, this.groups.active(room)));
      if (route.kind === 'now') {
        const local = entries.filter((t) => t.room === room);
        if (!local.length) return respond('No theaters in this room. Try !theaters all.');
        return respond(local.slice(0, 8).map((t) =>
          naturalName(t, entries, room).slice(0, 100) + ': ' +
          (t.current ? displayTitle(t.current) + (t.state === 'playing' ? '' : ' (' + t.state + ')') : t.state) + (t.available ? '' : ' / unavailable')
        ).join('\n') + (local.length > 8 ? '\nMore: !theaters' : ''));
      }
      const shown = entries.filter((t) => route.all || t.room === room);
      if (!shown.length)
        return respond(
          'No enabled theaters found' + (route.all ? '.' : ' here. Try !theaters all.'),
        );
      // Bound chat output; the UI holds the full directory.
      const pages = Math.ceil(shown.length / 6),
        page = Math.min(route.page, pages);
      const lines = shown
        .slice((page - 1) * 6, page * 6)
        .map(
          (t) =>
            naturalName(t, entries, room).slice(0, 130) + ': ' +
            (t.available ? t.state : 'unavailable'),
        );
      return respond(
        lines.join('\n') +
          (this.groups.active(room).length ? '\nSynchronized groups here: ' + this.groups.active(room).map((g) => g.members.map((t) => t.name).join(' + ')).join(' · ').slice(0, 350) : '') +
          '\nTry: ' + preferredExample('play', 'movie', naturalName(shown[(page - 1) * 6], entries, room), [shown[(page - 1) * 6]]) + ' | !help' +
          (pages > 1
            ? '\nPage ' +
              page +
              '/' +
              pages +
              ' / !theaters ' +
              (route.all ? 'all ' : '') +
              Math.min(page + 1, pages)
            : ''),
      );
    }
    // Wait briefly for initial membership convergence before accepting a
    // legacy shorthand or friendly name. Full addresses always route to
    // exactly one installation/theater, independent of prefix collisions.
    const full = text.trim().split(/\s+/)[1];
    const explicitAddress = full?.startsWith('@') ? full.slice(1).toLowerCase() : null;
    const precise = explicitAddress === route.target.handle || explicitAddress === route.target.address;
    if (!precise && changesPlayback(route.cmd, route.q) && this.clock() - s.rtSince < SETTLE) {
      if (this.leader(room))
        respond(
          'Theater discovery is starting. Try again shortly, or use !' +
            (route.cmd === 'q' ? 'queue' : route.cmd) + ' @' + route.target.handle +
            (route.q ? ' ' + route.q.slice(0, 100) : '') + '.',
        );
      return;
    }
    // Local group members share transport and queue commands. A targeted play
    // or shuffle deliberately returns that screen to independent operation.
    if (route.target.room === room && this.groups.targetCommand(room, s, route, message, respond)) return;
    if (route.target.node !== this.node) return;
    const t = this.players.items.get(route.target.id);
    if (!t || !t.config.enabled) return;
    if (
      route.target.room !== room &&
      changesPlayback(route.cmd, route.q) &&
      !['open', 'turns'].includes(s.rtSession?.mode)
    )
      return respond(
        'Cross-instance playback requests are unavailable in this room’s current mode.',
      );
    const execute = () => {
      try {
        const player = this.players.items.get(route.target.id);
        if (player !== t || !t.config.enabled) return respond('Theater configuration changed; try again.');
        if (t.sync && changesPlayback(route.cmd, route.q))
          return respond('This theater is synchronized. Ask local viewers to split it first.');
        t.handleChat(t.config.prefix + route.cmd + (route.q ? ' ' + route.q : ''), (msg) =>
          respond(msg.startsWith(t.config.name + ':') ? msg : t.config.name + ': ' + msg),
        );
      } catch (e) {
        respond(t.config.name + ': ' + e.message);
      }
    };
    // Cross-room mutations must be accepted by the destination owner first.
    // Local commands and cross-room read-only requests need no vote.
    if (route.target.room !== room && changesPlayback(route.cmd, route.q)) {
      if (t.sync) return respond('This theater is in a local synchronized group. Ask local viewers to split it first.');
      return this.external.request(room, route, message, execute, respond);
    }
    execute();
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
      error: this.error,
      rooms: [...this.sockets].map(([url, s]) => ({
        url,
        connected: !!s.rtReady,
        error: s.rtError || null,
      })),
    };
  }
  // Disconnect the directory spectators.
  close() {
    this.closed = true;
    this.external.close();
    this.groups.close();
    for (const s of this.sockets.values()) s.disconnect();
    this.sockets.clear();
  }
}
