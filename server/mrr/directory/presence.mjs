// Theaters in presence: this installation's, and every other installation's
// as it announces them.

import { roomUrl } from '../connection/room.mjs';
import { PRESENCE_TTL as TTL, encode } from '../envelope.mjs';
import { theaterHandle, theaterAddress } from './names.mjs';

export class DirectoryPresence {
  // This installation's theaters.
  local() {
    if (!roomUrl(this.store.config().mrrUrl)) return [];
    return [...this.players.items.values()].map((t) => {
      const x = t.status(),
        id = t.config.id;
      return {
        id,
        name: t.config.name,
        room: this.rooms.identity(roomUrl(this.store.config().mrrUrl)),
        state: x.state,
        ready: !!t.ready,
        available: !t.headless && t.allowed(),
        current: x.current || null,
        position: x.position ?? null,
        duration: x.duration ?? null,
        view: x.view,
        from: x.from,
        handle: theaterHandle(this.node, id, t.config.name),
        address: theaterAddress(this.node, id),
        node: this.node,
        installation: this.store.config().network.name,
      };
    });
  }
  // Local theaters and those of installations heard from recently.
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
    if (x.node === this.node) return;
    const theaters = x.theaters.map((t) => ({
      ...t,
      handle: theaterHandle(x.node, t.id, t.name),
      address: theaterAddress(x.node, t.id),
      node: x.node,
      installation: x.name,
    }));
    this.remote.set(x.node, { ...x, theaters, seen: this.clock() });
    // Another household is named by its instance (PLAN.md 1.4 Sharing item 1).
    if (x.storage)
      this.onStorage?.({
        ...x.storage,
        node: x.node,
        name: x.name,
        household: x.home && x.home !== this.home() ? this.rooms.household(x.home) : null,
      });
  }
  readyRooms() {
    return this.rooms
      .ready()
      .map((r) => r.name)
      .filter((url) => this.wants(url));
  }
  // Receivers recompute handles and addresses.
  snapshot() {
    return encode(this.node, 'presence', {
      name: this.store.config().network.name,
      home: this.home(),
      rooms: this.readyRooms(),
      cache: this.cache(),
      storage: this.storage(),
      theaters: this.local().map(
        ({ id, name, room, state, ready, available, current, position, duration, view, from }) => ({
          id,
          name,
          room,
          state,
          ready,
          available,
          current,
          position,
          duration,
          view,
          from,
        }),
      ),
    });
  }
  // Join the home instance and the instances it knows.
  async refresh() {
    this.rooms.want('directory', [this.rooms.home(), ...this.rooms.others()]);
  }
  async publish() {
    const text = this.snapshot();
    await Promise.all(
      this.readyRooms().map((url) =>
        this.rooms.get(url).send(text, { hidden: true, key: 'presence' }),
      ),
    );
  }
}
