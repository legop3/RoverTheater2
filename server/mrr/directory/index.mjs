// The theaters of every installation in the MRR rooms, and viewer chat routed
// to the one that owns the theater it names.

import { Rooms } from '../connection/rooms.mjs';
import { roomUrl } from '../connection/room.mjs';
import { ExternalRequests } from '../consent.mjs';
import { RoomGroups } from '../groups/index.mjs';
import { decode, encode, PRESENCE_TTL as TTL } from '../envelope.mjs';
import { HEARTBEAT, fold } from './names.mjs';
import { mix } from '../../app/mix.mjs';
import { DirectoryPresence } from './presence.mjs';
import { DirectoryRouting } from './routing.mjs';
import { DirectoryReplies } from './replies.mjs';

export class TheaterDirectory {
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
      // The installation supplies its cache summary and storage peer.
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
  // Tell the household that a network library here changed (PLAN.md 2.2).
  async libraryChanged(locations) {
    const room = this.home() && this.rooms.get(this.home());
    if (room?.ready)
      await room.send(encode(this.node, 'library-change', { locations }), {
        hidden: true,
        priority: 'reply',
      });
  }
  libraryChange(x, room) {
    if (x.node !== this.node && room === this.home())
      this.players.library?.peerChanged?.(x.locations);
  }
  // This installation's household: its home instance as rooms name it.
  home() {
    const url = roomUrl(this.store.config().mrrUrl);
    return url ? this.rooms.identity(url) : null;
  }
  leader(room) {
    // The one installation of this household that answers room-wide
    // questions here (PLAN.md 1.1).
    if (room !== this.home() || !this.local().some((t) => t.room === room)) return false;
    const nodes = [
      this.node,
      ...[...this.remote.values()]
        .filter((p) => this.clock() - p.seen <= TTL && p.theaters.some((t) => t.room === room))
        .map((p) => p.node),
    ];
    return nodes.sort()[0] === this.node;
  }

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
  // Remote positions are as old as their presence; playing ones are advanced
  // to now so every status page shows the same moment.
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
        {
          node: this.node,
          name: this.store.config().network.name,
          household: this.home() && this.rooms.household(this.home()),
          age: 0,
          cache: this.cache(),
        },
        ...[...this.remote.values()].map((p) => ({
          node: p.node,
          name: p.name,
          household: p.home ? this.rooms.household(p.home) : null,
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
  close() {
    this.closed = true;
    this.external.close();
    this.groups.close();
    for (const stop of this.unsubscribe) stop();
    this.rooms.want('directory', []);
  }
}
mix(TheaterDirectory, DirectoryPresence, DirectoryRouting, DirectoryReplies);
