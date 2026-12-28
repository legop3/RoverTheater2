// Synchronized playback (PLAN.md 1.2): a viewer command naming several
// theaters makes a group in that room; its members report over hidden chat
// and start together at a time the leader proposes.

import { resolveGroupYoutube } from '../../theater/youtube.mjs';
import { folderPlaylist } from '../../library/catalog/folders.mjs';
import { RoomClock, memberKey, digest, SILENT_MS, REPORT_MS } from './shared.mjs';
import { mix } from '../../app/mix.mjs';
import { GroupCommands } from './commands.mjs';
import { GroupPreparation } from './prepare.mjs';
import { GroupPlayback } from './playback.mjs';
import { GroupMessages } from './messages.mjs';

export class RoomGroups {
  constructor(directory, { now = Date.now, resolveYoutube = resolveGroupYoutube } = {}) {
    this.directory = directory;
    this.now = now;
    this.resolveYoutube = resolveYoutube;
    this.clock = new RoomClock(now);
    this.groups = new Map();
    this.lastReport = new Map();
    this.sending = new Set();
    this.seen = new Map();
  }

  observeClock(room, message) {
    this.clock.observe(room, message);
  }

  player(t) {
    return t?.node === this.directory.node ? this.directory.players.items.get(t.id) : null;
  }

  owned(g) {
    return g.members.filter((t) => t.node === this.directory.node);
  }

  leader(g) {
    return g.members[0]?.node === this.directory.node;
  }

  say(g, text) {
    if (this.leader(g)) {
      const s = this.directory.rooms.get(g.room);
      if (s?.ready) void s.send(g.members.map((t) => t.name).join(', ') + ': ' + text);
    }
  }

  respond(room, respond, text) {
    if (this.directory.leader(room)) respond(text);
  }

  active(room) {
    return [...this.groups.values()].filter((g) => g.room === room && !g.done);
  }

  find(room, targets) {
    const key = memberKey(targets);
    return this.active(room).find((g) => memberKey(g.members) === key);
  }

  // Each installation resolves its own files; ordering them by a hash of the
  // chat event gives every member the same shuffle.
  playlist(cmd, q, eventKey) {
    if (cmd === 'youtube') return [{ cmd, q }];
    const items = folderPlaylist(q, this.directory.players.library, this.directory, () => 0);
    if (!items) return [{ cmd: 'play', q }];
    const ranked = items
      .map((item) => ({
        item,
        rank: digest(JSON.stringify([eventKey, item.relative, item.size])),
      }))
      .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
    const manifest = digest(JSON.stringify(ranked.map((x) => x.rank)));
    return ranked.map(({ item }) => ({ cmd: 'play', q: item.relative, item, manifest }));
  }

  detach(room, targets) {
    const removed = new Set(targets.map((t) => t.address));
    for (const g of this.active(room)) {
      if (!g.members.some((t) => removed.has(t.address))) continue;
      for (const t of this.owned(g)) if (removed.has(t.address)) this.player(t)?.leaveSync();
      g.members = g.members.filter((t) => !removed.has(t.address));
      g.reports.clear();
      g.created = this.now(); // allow the new membership's reports to converge
      if (!g.members.length) this.dispose(g);
      else if (!this.owned(g).length) {
        // Nothing to prepare here any more; the group stays for status.
        g.controller?.abort();
        g.prepared?.release?.();
        g.prepared = g.controller = null;
      }
    }
  }

  // Timers, the running preparation and the media it opened.
  stopWork(g) {
    clearTimeout(g.timer);
    clearTimeout(g.transportTimer);
    g.transportTimer = null;
    g.controller?.abort();
    g.controller = null;
    g.prepared?.release?.();
    g.prepared = null;
  }

  dispose(g) {
    this.stopWork(g);
    this.groups.delete(g.id);
  }

  tick() {
    const now = this.now();
    for (const [id, seen] of this.seen) if (now - seen > SILENT_MS * 4) this.seen.delete(id);
    const byRoom = new Map();
    for (const g of this.groups.values()) {
      this.tickGroup(g);
      if (g.done && now - g.doneAt > SILENT_MS) {
        this.dispose(g);
        continue;
      }
      if (!this.owned(g).length) continue;
      byRoom.set(g.room, [...(byRoom.get(g.room) || []), g]);
    }
    for (const [room, groups] of byRoom) {
      if (now - (this.lastReport.get(room) ?? -Infinity) < REPORT_MS) continue;
      this.lastReport.set(room, now);
      void this.publish(room, groups).catch(() => {});
    }
  }

  status() {
    return [...this.groups.values()]
      .filter((g) => !g.done)
      .map((g) => ({
        id: g.id,
        room: g.room,
        members: g.members.map((t) => ({ address: t.address, name: t.name })),
        title: g.playlist[g.round]?.q,
        queue: g.playlist.slice(g.round + 1).map((r) => r.q),
        paused: g.paused,
        timeline: g.timeline,
        state: g.started
          ? g.paused
            ? 'paused'
            : 'playing'
          : g.startAt
            ? 'starting together'
            : 'preparing',
        ready: this.allReports(g).filter((p) => ['ready', 'playing'].includes(p?.phase)).length,
      }));
  }

  close() {
    for (const g of [...this.groups.values()]) {
      this.finish(g, 'Coordinator stopped', false);
      this.dispose(g);
    }
  }
}
mix(RoomGroups, GroupCommands, GroupPreparation, GroupPlayback, GroupMessages);
