// The configured theaters: one Theater each, kept running while unchanged.

import { mpvArgs } from './mpv.mjs';
import { Theater } from './theater.mjs';

// The configured theaters. Unchanged ones keep running.
export class Players {
  constructor(library, store, options) {
    Object.assign(this, { library, store, options, items: new Map() });
  }
  // Replace only players whose mpv startup options changed; other settings are
  // read live, so saving them does not stop playback. A replaced player's queue carries over.
  apply(config) {
    const ids = new Set(config.theaters.map((t) => t.id));
    for (const [id, t] of this.items)
      if (!ids.has(id)) {
        t.close();
        this.items.delete(id);
      }
    const args = (t) => JSON.stringify(mpvArgs(t));
    for (const c of config.theaters) {
      const old = this.items.get(c.id);
      if (old && args(old.config) === args(c)) {
        old.config = c;
        continue;
      }
      old?.close();
      const player = new Theater(c, this.library, this.store, this.options);
      if (old) player.queue = old.queue;
      player.discovery = () => this.discovery;
      this.items.set(c.id, player);
    }
    const urls = config.mrrUrl && config.theaters.length ? [config.mrrUrl] : [];
    this.options.rooms?.want('theaters', urls);
  }
  tick() {
    for (const p of this.items.values())
      try {
        p.tick();
      } catch (e) {
        p.error = e.message;
      }
  }
  status() {
    return [...this.items.values()].map((p) => p.status());
  }
  // Every theater's plays of the last three hours and those still going, newest first.
  plays() {
    const since = Date.now() - 3 * 3600e3;
    return [...this.items.values()]
      .flatMap((p) => p.plays)
      .filter((x) => !x.ended || x.ended.at > since)
      .sort((a, b) => b.opened - a.opened);
  }
  close() {
    for (const p of this.items.values()) p.close();
  }
}
