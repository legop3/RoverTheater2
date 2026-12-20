// One spectator connection per MRR room, shared by theaters, the theater
// directory, sync groups, consent votes, replay capture and storage discovery.
// Each consumer declares the rooms it needs; the union stays connected.
import { io } from 'socket.io-client';
import { immutableJSONPatch } from 'immutable-json-patch';

// The public list of MRR instances, used as the rendezvous for other installations.
export const DIRECTORY =
  'https://raw.githubusercontent.com/legop3/multi-roomba-rover-instance-directory/refs/heads/main/directory.json';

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

class Room {
  constructor(rooms, url) {
    Object.assign(this, { rooms, url, ready: false, since: 0, session: null, revision: null, error: null });
    const s = this.socket = rooms.connect(url, {
      transports: ['websocket', 'polling'], timeout: 10000, query: { role: 'spectator' },
    });
    let generation = 0;
    const ack = (event, data) => new Promise((ok, no) =>
      s.timeout(8000).emit(event, data, (e, r = {}) => (e || r.error ? no(e || Error(r.error)) : ok(r))));
    s.on('connect', async () => {
      const token = ++generation;
      try {
        await ack('nickname:set', { nickname: rooms.nickname() });
        await ack('session:setRole', { role: 'spectator' });
        if (token !== generation || !s.connected || rooms.closed) return;
        // Membership converges once per room; known peers survive a reconnect.
        Object.assign(this, { ready: true, since: this.since || rooms.clock(), error: null });
        s.emit('session:resync');
        rooms.emit('ready', this);
      } catch (e) {
        if (token !== generation) return;
        this.error = 'MRR handshake: ' + e.message;
        // A connected socket without a session is useless: start over.
        setTimeout(() => {
          if (token === generation && !rooms.closed) { s.disconnect(); s.connect(); }
        }, 5000).unref?.();
      }
    });
    s.on('disconnect', () => {
      generation++;
      Object.assign(this, { ready: false, session: null, revision: null });
    });
    s.on('connect_error', e => { this.error = 'MRR: ' + e.message; });
    s.on('session:sync', (session, revision) => { Object.assign(this, { session, revision }); rooms.dedupe(); });
    s.on('session:patch', ({ revision, operations }) => {
      if (this.session && revision === this.revision + 1) {
        try {
          this.session = immutableJSONPatch(this.session, operations);
          this.revision = revision;
          return;
        } catch {}
      }
      Object.assign(this, { session: null, revision: null });
      s.emit('session:resync');
    });
    s.on('chat:message', m => { if (m && typeof m === 'object') rooms.emit('chat', this, m); });
    s.on('replay:ready', event => { if (this.ready) rooms.emit('replay', this, event); });
  }

  get id() { return this.socket.id; }
  // The server's name as other installations know it: its public directory URL when this is the same server.
  get name() { return this.rooms.identity(this.url); }
  get connected() { return this.ready && this.socket.connected; }

  // Send bounded chat or a hidden coordination message. Resolves false on failure.
  send(text, hidden = false) {
    if (!this.connected) return Promise.resolve(false);
    return new Promise(resolve =>
      this.socket.timeout(8000).emit('chat:send', { text: String(text).slice(0, hidden ? 32000 : 2000), bot: true, hidden },
        (e, r = {}) => {
          if (e || r.error) { this.error = e?.message || r.error; resolve(false); } else resolve(true);
        }));
  }

  close() { this.socket.disconnect(); }
}

export class Rooms {
  constructor({ connect = io, fetcher = fetch, clock = Date.now, nickname = () => 'RoverTheater' } = {}) {
    Object.assign(this, { connect, fetcher, clock, nickname, rooms: new Map(), wanted: new Map(),
      listeners: new Map(), instances: [], lastFetch: -Infinity, fetchError: null, closed: false, alias: new Map() });
  }

  // One server can be reachable at two URLs, typically its LAN address (where
  // its theaters connect) and its public directory URL. A room whose user list
  // holds our own socket from another room is that same server: keep the
  // non-directory connection and route the other URL to it.
  dedupe() {
    const ready = [...this.rooms.values()].filter(r => r.ready && r.session && r.id);
    for (const a of ready) for (const b of ready) {
      if (a === b || !a.session.users?.some(u => u.socketId === b.id)) continue;
      const [keep, drop] = this.instances.includes(a.url) && !this.instances.includes(b.url) ? [b, a] : [a, b];
      this.alias.set(drop.url, keep.url);
      drop.close();
      this.rooms.delete(drop.url);
      return this.dedupe();
    }
  }

  // The URL a room is dialed at, and the name other installations use for it.
  address(url) { return this.alias.get(url) ?? url; }
  identity(url) {
    for (const [name, target] of this.alias) if (target === url) return name;
    return url;
  }

  // Subscribe to 'chat' (room, message), 'replay' (room, event) or 'ready' (room).
  on(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(handler);
    return () => this.listeners.get(event).delete(handler);
  }

  emit(event, ...args) {
    for (const handler of this.listeners.get(event) ?? []) {
      try { handler(...args); } catch { /* One consumer must not break the others. */ }
    }
  }

  // Each consumer names the rooms it needs. Only these are ever dialed.
  want(owner, urls) {
    this.wanted.set(owner, new Set([...urls].map(roomUrl).filter(Boolean)));
    const union = new Set([...this.wanted.values()].flatMap(set => [...set].map(u => this.address(u))).slice(0, 64));
    for (const [url, room] of this.rooms)
      if (!union.has(url)) { room.close(); this.rooms.delete(url); }
    if (this.closed) return;
    for (const url of union) if (!this.rooms.has(url)) this.rooms.set(url, new Room(this, url));
  }

  get(url) { return this.rooms.get(this.address(url)); }
  ready() { return [...this.rooms.values()].filter(r => r.ready); }

  // The MRR instance directory, refreshed at most every five minutes.
  async directory() {
    if (this.clock() - this.lastFetch > 300000) {
      this.lastFetch = this.clock();
      try {
        const r = await this.fetcher(DIRECTORY, { signal: AbortSignal.timeout(10000) });
        if (!r.ok) throw Error('Directory HTTP ' + r.status);
        const list = await r.json();
        if (!Array.isArray(list)) throw Error('Invalid directory');
        this.instances = list.map(x => roomUrl(x?.url)).filter(Boolean);
        this.fetchError = null;
      } catch (e) {
        this.fetchError = e.message;
      }
    }
    return this.instances;
  }

  status() {
    return { error: this.fetchError, rooms: [...this.rooms.values()].map(r =>
      ({ url: r.name, address: r.url, connected: r.ready, mode: r.session?.mode ?? null, error: r.error })) };
  }

  close() {
    this.closed = true;
    for (const room of this.rooms.values()) room.close();
    this.rooms.clear();
  }
}
