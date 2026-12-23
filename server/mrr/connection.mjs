// One spectator connection per MRR instance, shared by theaters, the theater
// directory, sync groups, consent votes, replay capture and storage discovery.
// Each consumer declares the instances it needs; the union stays connected.
// The home instance is this installation's household (PLAN.md 1.1); the other
// instances are the ones the home instance knows (its inter-instance session).
import { io } from 'socket.io-client';
import { immutableJSONPatch } from 'immutable-json-patch';

// Every installation speaks in chat as one bot (PLAN.md 1.4 Setup item 5).
export const NICKNAME = 'Theater';
// MRR accepts five chat sends per eight seconds per connection. Every consumer
// of a connection shares its outbox: sync timing first, then replies people
// read, then presence. A newer message with the same key replaces an unsent one.
const MAX_QUEUE = 32,
  STALE = 30000;
const PRIORITY = { group: 0, reply: 1, presence: 2 };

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
    Object.assign(this, {
      rooms,
      url,
      ready: false,
      since: 0,
      session: null,
      revision: null,
      error: null,
      outbox: [],
      sent: [],
      timer: null,
      dropped: 0,
    });
    const s = (this.socket = rooms.connect(url, {
      transports: ['websocket', 'polling'],
      timeout: 10000,
      query: { role: 'spectator' },
    }));
    let generation = 0;
    const ack = (event, data) =>
      new Promise((ok, no) =>
        s
          .timeout(8000)
          .emit(event, data, (e, r = {}) => (e || r.error ? no(e || Error(r.error)) : ok(r))),
      );
    s.on('connect', async () => {
      const token = ++generation;
      try {
        await ack('nickname:set', { nickname: NICKNAME });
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
          if (token === generation && !rooms.closed) {
            s.disconnect();
            s.connect();
          }
        }, 5000).unref?.();
      }
    });
    s.on('disconnect', () => {
      generation++;
      Object.assign(this, { ready: false, session: null, revision: null });
      for (const item of this.outbox.splice(0)) item.resolve(false);
    });
    s.on('connect_error', (e) => {
      this.error = 'MRR: ' + e.message;
    });
    s.on('session:sync', (session, revision) => {
      Object.assign(this, { session, revision });
      rooms.dedupe();
    });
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
    s.on('chat:message', (m) => {
      if (m && typeof m === 'object') rooms.emit('chat', this, m);
    });
    s.on('replay:ready', (event) => {
      if (this.ready) rooms.emit('replay', this, event);
    });
  }

  get id() {
    return this.socket.id;
  }
  // The server's name as other installations know it: its public directory URL when this is the same server.
  get name() {
    return this.rooms.identity(this.url);
  }
  get connected() {
    return this.ready && this.socket.connected;
  }

  // Queue bounded chat or a hidden coordination message. Resolves true once
  // MRR accepts it, false if it fails, is dropped or is replaced.
  send(text, { hidden = false, priority = hidden ? 'presence' : 'reply', key = null } = {}) {
    if (!this.connected) return Promise.resolve(false);
    return new Promise((resolve) => {
      if (key) {
        const old = this.outbox.findIndex((x) => x.key === key);
        if (old >= 0) this.outbox.splice(old, 1)[0].resolve(false);
      }
      this.outbox.push({
        text: String(text).slice(0, hidden ? 32000 : 2000),
        hidden,
        key,
        resolve,
        rank: PRIORITY[priority] ?? PRIORITY.reply,
        at: Date.now(),
      });
      if (this.outbox.length > MAX_QUEUE)
        this.drop(this.outbox.reduce((w, x) => (x.rank > w.rank ? x : w)));
      this.pump();
    });
  }

  drop(item) {
    this.outbox.splice(this.outbox.indexOf(item), 1);
    this.dropped++;
    this.error = 'MRR send limit: messages were dropped (five sends per eight seconds)';
    item.resolve(false);
  }

  // Send the most urgent message the limit allows; wait for the window otherwise.
  // MRR's limit is in real time, whatever clock the rest of the program uses.
  pump() {
    const now = Date.now();
    for (const item of this.outbox.filter((x) => now - x.at > STALE)) this.drop(item);
    if (this.timer || !this.outbox.length || !this.connected) return;
    const { count, window } = this.rooms.limit;
    this.sent = this.sent.filter((t) => now - t < window);
    if (this.sent.length >= count) {
      this.timer = setTimeout(
        () => {
          this.timer = null;
          this.pump();
        },
        this.sent[0] + window - now + 50,
      );
      return;
    }
    const item = this.outbox.reduce((best, x) => (x.rank < best.rank ? x : best));
    this.outbox.splice(this.outbox.indexOf(item), 1);
    this.sent.push(now);
    this.socket
      .timeout(8000)
      .emit('chat:send', { text: item.text, bot: true, hidden: item.hidden }, (e, r = {}) => {
        if (e || r.error) {
          this.error = e?.message || r.error;
          item.resolve(false);
        } else item.resolve(true);
      });
    this.pump();
  }

  close() {
    clearTimeout(this.timer);
    for (const item of this.outbox.splice(0)) item.resolve(false);
    this.socket.disconnect();
  }
}

export class Rooms {
  constructor({
    connect = io,
    clock = Date.now,
    home = () => '',
    limit = { count: 5, window: 8000 },
  } = {}) {
    Object.assign(this, {
      connect,
      clock,
      home,
      limit,
      rooms: new Map(),
      wanted: new Map(),
      listeners: new Map(),
      instances: [],
      closed: false,
      alias: new Map(),
    });
  }

  // One server can be reachable at two URLs, typically its LAN address (where
  // its theaters connect) and its public directory URL. A room whose user list
  // holds our own socket from another room is that same server: keep the
  // non-directory connection and route the other URL to it.
  dedupe() {
    const ready = [...this.rooms.values()].filter((r) => r.ready && r.session && r.id);
    for (const a of ready)
      for (const b of ready) {
        if (a === b || !a.session.users?.some((u) => u.socketId === b.id)) continue;
        const [keep, drop] =
          this.instances.includes(a.url) && !this.instances.includes(b.url) ? [b, a] : [a, b];
        this.alias.set(drop.url, keep.url);
        drop.close();
        this.rooms.delete(drop.url);
        return this.dedupe();
      }
  }

  // The URL a room is dialed at, and the name other installations use for it.
  address(url) {
    return this.alias.get(url) ?? url;
  }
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
      try {
        handler(...args);
      } catch {
        /* One consumer must not break the others. */
      }
    }
  }

  // Each consumer names the rooms it needs. Only these are ever dialed.
  want(owner, urls) {
    this.wanted.set(owner, new Set([...urls].map(roomUrl).filter(Boolean)));
    const union = new Set(
      [...this.wanted.values()].flatMap((set) => [...set].map((u) => this.address(u))).slice(0, 64),
    );
    for (const [url, room] of this.rooms)
      if (!union.has(url)) {
        room.close();
        this.rooms.delete(url);
      }
    if (this.closed) return;
    for (const url of union) if (!this.rooms.has(url)) this.rooms.set(url, new Room(this, url));
  }

  get(url) {
    return this.rooms.get(this.address(url));
  }
  ready() {
    return [...this.rooms.values()].filter((r) => r.ready);
  }

  // The other MRR instances the home instance knows, from its inter-instance
  // session data ({instances: [{url, instance: {publicUrl, name}}]}).
  others() {
    const home = roomUrl(this.home());
    const known = home ? this.get(home)?.session?.interInstances?.instances : null;
    this.instances = Array.isArray(known)
      ? [
          ...new Set(
            known
              .map((x) => roomUrl(x?.instance?.publicUrl || x?.url))
              .filter((url) => url && url !== home),
          ),
        ].slice(0, 32)
      : this.instances;
    return this.instances;
  }
  // A household's name is its MRR instance's name.
  household(url) {
    const home = roomUrl(this.home()),
      info = home && this.get(home)?.session?.interInstances;
    if (url === home) return info?.profile?.name || new URL(url).host;
    const other = info?.instances?.find?.((x) => roomUrl(x?.instance?.publicUrl || x?.url) === url);
    return other?.instance?.name || new URL(url).host;
  }

  status() {
    return {
      rooms: [...this.rooms.values()].map((r) => ({
        url: r.name,
        address: r.url,
        connected: r.ready,
        mode: r.session?.mode ?? null,
        error: r.error,
        queued: r.outbox.length,
        dropped: r.dropped,
      })),
    };
  }

  close() {
    this.closed = true;
    for (const room of this.rooms.values()) room.close();
    this.rooms.clear();
  }
}
