// A group's playback: readiness, the common start, and moving to the next item.

import { playbackMessage } from '../../theater/screen/text.mjs';
import { modeAllows, ABSENT, SILENT_MS } from './shared.mjs';

export class GroupPlayback {
  advance(g) {
    if (g.done) return;
    if (g.round + 1 >= g.playlist.length) return this.finish(g, 'Synchronized queue finished.');
    g.round++;
    this.prepare(g);
  }
  // Members keep their own queues. The ended group stays a while so a member
  // that missed the first report still hears it ended.
  finish(g, reason, announce = true) {
    if (g.done) return;
    g.done = true;
    g.doneAt = this.now();
    g.reason = reason;
    this.stopWork(g);
    for (const t of this.owned(g)) {
      const p = this.player(t);
      if (p?.sync?.id === g.id) p.leaveSync();
    }
    if (announce) this.say(g, g.reason);
  }
  schedule(g) {
    clearTimeout(g.timer);
    const now = this.clock.time(g.room);
    if (now === null) return this.finish(g, 'Synchronized playback lost its room clock.');
    g.timer = setTimeout(
      () => {
        if (g.done || !modeAllows(this.directory.rooms.get(g.room))) return;
        const results = this.owned(g).map((t) => this.player(t)?.startSync(g.paused));
        if (!results.every(Boolean))
          return this.finish(g, 'Synchronized playback cancelled: a player was not ready.');
        g.started = true;
      },
      Math.max(0, g.startAt - now),
    );
    g.timer.unref?.();
  }
  localReports(g) {
    return this.owned(g).map((t) => {
      const { address } = t;
      if (g.voting && !g.done) return { address, phase: 'preparing', ...ABSENT };
      const p = this.player(t);
      const joined = p?.sync?.id === g.id && p.sync.round === g.round;
      if (joined && p.allowed() && !p.headless) return { address, ...p.syncStatus() };
      return { address, phase: 'failed', ...ABSENT };
    });
  }
  readiness(g) {
    const reports = this.allReports(g).map((p) =>
      p && (p.received === undefined || this.now() - p.received <= SILENT_MS) ? p : null,
    );
    const done = (p) => ['ready', 'playing', 'ended'].includes(p?.phase);
    return {
      ready: reports.filter(done).length,
      total: g.members.length,
      pending: g.members.filter((_, i) => !done(reports[i])).map((t) => t.name),
      members: g.members.map((t, i) => ({
        name: t.name,
        phase: reports[i]?.phase || 'unknown',
        telemetry: reports[i]?.telemetry || null,
      })),
    };
  }
  allReports(g) {
    const local = new Map(this.localReports(g).map((p) => [p.address, p]));
    return g.members.map((t) => local.get(t.address) || g.reports.get(t.address) || null);
  }
  tickGroup(g) {
    if (g.done) return;
    const now = this.now();
    if (!modeAllows(this.directory.rooms.get(g.room)))
      return this.finish(g, 'Synchronized playback cancelled: room unavailable.');
    if (g.failure) return this.finish(g, 'Synchronized playback cancelled: ' + g.failure);
    const reports = this.allReports(g);
    const failed = reports.find((p) => p?.phase === 'failed');
    if (failed) {
      const member = g.members.find((t) => t.address === failed.address);
      return this.finish(
        g,
        'Synchronized playback cancelled: ' +
          (member?.name || 'A theater') +
          ': ' +
          (failed.error || 'Playback failed'),
      );
    }
    if (
      now - g.created > SILENT_MS &&
      reports.some((p) => !p || (p.received !== undefined && now - p.received > SILENT_MS))
    )
      return this.finish(g, 'Synchronized playback cancelled: a participant stopped responding.');
    if (g.started && this.leader(g) && reports.every((p) => p?.phase === 'ended')) {
      this.advance(g);
      return;
    }
    if (!g.started) return;
    if (!g.announced && !g.playlist[g.round]?.manifest && this.leader(g)) {
      const player = this.player(g.members[0]);
      if (
        player?.syncStatus()?.phase === 'playing' &&
        (g.paused || player.sync?.hasStarted || player.props?.['time-pos'] > 0)
      ) {
        g.announced = true;
        this.say(
          g,
          playbackMessage(
            'playing',
            player.title() || g.prepared?.resolvedTitle || g.prepared?.relative,
          ),
        );
      }
    }
    if (!g.transportTimer)
      for (const t of this.owned(g)) {
        const p = this.player(t),
          x = p?.syncStatus();
        if (x?.phase === 'playing' && x.paused !== g.paused) p.syncPause(g.paused);
      }
    // Followers seek to the leader's reported position, advanced by the time
    // since MRR stamped the report.
    if (!g.timeline) return;
    const reference = reports[0];
    if (
      !reference ||
      reference.phase !== 'playing' ||
      reference.position === null ||
      reference.buffering ||
      now - g.lastCorrection < 3000
    )
      return;
    const roomNow = this.clock.time(g.room);
    const elapsed =
      reference.received === undefined || roomNow === null || reference.paused
        ? 0
        : Math.max(0, Math.min(5, (roomNow - reference.sampleAt) / 1000));
    const position = reference.position + elapsed;
    for (const t of this.owned(g)) {
      if (t.address === g.members[0].address) continue;
      const p = this.player(t),
        x = p?.syncStatus();
      if (
        x?.phase !== 'playing' ||
        x.position === null ||
        x.buffering ||
        x.paused !== reference.paused
      )
        continue;
      if (Math.abs(position - x.position) > 0.3) p.syncSeek(position);
    }
    g.lastCorrection = now;
  }
}
