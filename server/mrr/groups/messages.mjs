// Members' reports over hidden chat: receiving them and publishing this one's.

import { encode } from '../envelope.mjs';
import { memberKey, SILENT_MS, START_LEAD } from './shared.mjs';

export class GroupMessages {
  // A decoded group message (envelope.mjs) and the chat message that carried it.
  receive(room, socket, m, message) {
    for (const report of m.groups) {
      const g = this.groups.get(report.id);
      if (
        !g ||
        g.done ||
        g.room !== room ||
        report.members !== memberKey(g.members) ||
        !g.members.some((t) => t.node === m.node)
      )
        continue;
      const fromLeader = g.members[0].node === m.node;
      if (fromLeader && report.done === true) {
        this.finish(g, 'Synchronized playback ended: ' + (report.reason || 'finished'), false);
        continue;
      }
      // The leader moved on to the next queued title.
      if (fromLeader && report.round === g.round + 1 && g.round + 1 < g.playlist.length)
        this.advance(g);
      if (report.round !== g.round) continue;
      if (fromLeader && report.youtubeId && !g.youtubeId) {
        g.youtubeId = report.youtubeId;
        g.youtubeTitle = report.youtubeTitle;
        g.youtubeLive = report.youtubeLive === true;
      }
      const expected = new Set(g.members.filter((t) => t.node === m.node).map((t) => t.address));
      for (const p of report.players) {
        if (!expected.has(p.address)) continue;
        expected.delete(p.address);
        g.reports.set(p.address, {
          ...p,
          telemetry: p.telemetry || null,
          seekable: p.seekable ?? p.duration > 0,
          received: this.now(),
          sampleAt: message.ts,
        });
      }
      if (report.failed === true) {
        this.finish(
          g,
          'Synchronized playback cancelled: ' + (report.reason || 'a participant failed'),
        );
        continue;
      }
      if (fromLeader && report.startAt && !g.startAt && !g.started) {
        g.startAt = report.startAt;
        g.contentHash = report.contentHash;
        g.timeline = report.timeline !== false;
        this.schedule(g);
      }
    }
  }
  async publish(room, groups) {
    const s = this.directory.rooms.get(room);
    if (!s?.ready || this.sending.has(room)) return;
    this.sending.add(room);
    try {
      const records = [];
      const commits = [];
      const ordered = [...groups].sort((a, b) => Number(a.done) - Number(b.done));
      for (const g of ordered) {
        const leader = this.leader(g);
        let proposed = g.startAt,
          contentHash = g.contentHash,
          timeline = g.timeline;
        if (!g.done && leader && !g.started && !g.startAt) {
          const states = this.allReports(g);
          if (
            states.every(
              (p) =>
                p?.phase === 'ready' &&
                p.hash &&
                (p.received === undefined || this.now() - p.received <= SILENT_MS),
            )
          ) {
            if (new Set(states.map((p) => p.hash)).size !== 1) {
              this.finish(g, 'Synchronized playback cancelled: selected files are not identical.');
            } else {
              timeline = states[0].seekable;
              const roomNow = this.clock.time(room);
              if (roomNow !== null) {
                proposed = roomNow + START_LEAD;
                contentHash = states[0].hash;
                commits.push({
                  g,
                  proposed,
                  contentHash,
                  timeline,
                  round: g.round,
                  membership: memberKey(g.members),
                });
              }
            }
          }
        }
        // Only the leader's start, hash and video choice count.
        const leads = leader && !g.done;
        records.push({
          id: g.id,
          members: memberKey(g.members),
          round: g.round,
          players: g.done ? [] : this.localReports(g),
          failed: g.done && !leader,
          done: g.done && leader,
          reason: g.reason,
          startAt: leads ? proposed : null,
          contentHash: leads ? contentHash || null : null,
          youtubeId: leads ? g.youtubeId : null,
          youtubeTitle: leads ? g.youtubeTitle : null,
          youtubeLive: leads && g.youtubeLive,
          timeline,
        });
      }
      const ok = await s.send(encode(this.directory.node, 'group', { groups: records }), {
        hidden: true,
        priority: 'group',
        key: 'group',
      });
      // MRR accepted the proposal: schedule it here without waiting for the echo.
      if (ok)
        for (const { g, proposed, contentHash, timeline, round, membership } of commits) {
          if (!g.done && !g.startAt && g.round === round && memberKey(g.members) === membership) {
            g.startAt = proposed;
            g.contentHash = contentHash;
            g.timeline = timeline;
            this.schedule(g);
          }
        }
    } finally {
      this.sending.delete(room);
    }
  }
}
