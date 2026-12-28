// One spectator connection per MRR instance, shared by theaters, the theater
// directory, sync groups, consent votes, replay capture and storage discovery.
// Each consumer declares the instances it needs; the union stays connected.
// The home instance is this installation's household (PLAN.md 1.1); the other
// instances are the ones the home instance knows (its inter-instance session).

import { io } from 'socket.io-client';
import { roomMode } from '../../theater/modes.mjs';
import { roomUrl, Room } from './room.mjs';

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

  // Each consumer names the rooms it needs; the union stays connected.
  want(owner, urls) {
    this.wanted.set(owner, new Set([...urls].map(roomUrl).filter(Boolean)));
    const union = new Set(
      [...this.wanted.values()].flatMap((set) => [...set].map((u) => this.address(u))),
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
    if (known)
      this.instances = [
        ...new Set(
          known
            .map((x) => roomUrl(x.instance?.publicUrl || x.url))
            .filter((url) => url && url !== home),
        ),
      ];
    return this.instances;
  }
  // A household's name is its MRR instance's name.
  household(url) {
    const home = roomUrl(this.home()),
      info = home && this.get(home)?.session?.interInstances;
    if (url === home) return info?.profile?.name || new URL(url).host;
    const other = info?.instances?.find((x) => roomUrl(x.instance?.publicUrl || x.url) === url);
    return other?.instance?.name || new URL(url).host;
  }

  status() {
    return {
      rooms: [...this.rooms.values()].map((r) => ({
        url: r.name,
        address: r.url,
        connected: r.ready,
        mode: roomMode(r.session),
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
