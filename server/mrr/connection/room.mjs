// One spectator connection to an MRR instance, with its shared chat outbox.

import { immutableJSONPatch } from 'immutable-json-patch';

// Every installation speaks in chat as one bot (PLAN.md 1.4 Setup item 5).
export const NICKNAME = 'Theater';

// MRR accepts five chat sends per eight seconds per connection. Every consumer
// of a connection shares its outbox: sync timing first, then replies people
// read, then presence. A newer message with the same key replaces an unsent
// one, and a message unsent after 30 s is dropped.
const STALE = 30000;

const PRIORITY = { group: 0, reply: 1, presence: 2 };

// A room is named by its server's origin.
export function roomUrl(value) {
  try {
    const u = new URL(value);
    return ['http:', 'https:'].includes(u.protocol) ? u.origin : null;
  } catch {
    return null;
  }
}

export class Room {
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
        Object.assign(this, { ready: true, since: this.since || rooms.clock(), error: null });
        s.emit('session:resync');
        rooms.emit('ready', this);
      } catch (e) {
        if (token !== generation) return;
        this.error = 'MRR handshake: ' + e.message;
        // Without a session the socket is useless: start over.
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
    s.on('chat:message', (m) => rooms.emit('chat', this, m));
    s.on('replay:ready', (event) => {
      if (this.ready) rooms.emit('replay', this, event);
    });
  }

  get id() {
    return this.socket.id;
  }
  // The server's name as other installations know it (see dedupe).
  get name() {
    return this.rooms.identity(this.url);
  }
  get connected() {
    return this.ready && this.socket.connected;
  }

  // Resolves true once MRR accepts the message, false if it fails, is dropped
  // or is replaced.
  send(text, { hidden = false, priority = hidden ? 'presence' : 'reply', key = null } = {}) {
    if (!this.connected) return Promise.resolve(false);
    return new Promise((resolve) => {
      if (key) {
        const old = this.outbox.findIndex((x) => x.key === key);
        if (old >= 0) this.outbox.splice(old, 1)[0].resolve(false);
      }
      this.outbox.push({
        text,
        hidden,
        key,
        resolve,
        rank: PRIORITY[priority] ?? PRIORITY.reply,
        at: Date.now(),
      });
      this.pump();
    });
  }

  drop(item) {
    this.outbox.splice(this.outbox.indexOf(item), 1);
    this.dropped++;
    this.error = 'MRR send limit: messages were dropped (five sends per eight seconds)';
    item.resolve(false);
  }

  // Send the most urgent message the limit allows. The limit is in real time,
  // whatever clock the rest of the program uses.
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
        // The last send's outcome: a refusal stands until a send goes through.
        this.error = e || r.error ? e?.message || r.error : null;
        item.resolve(!(e || r.error));
      });
    this.pump();
  }

  close() {
    clearTimeout(this.timer);
    for (const item of this.outbox.splice(0)) item.resolve(false);
    this.socket.disconnect();
  }
}
