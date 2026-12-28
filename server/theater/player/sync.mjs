// A theater's part in synchronized group playback (mrr/groups).

import { displayTitle } from '../screen/text.mjs';
import { STREAMS, memberTelemetry } from '../view.mjs';
import { finite } from './mpv.mjs';

export class TheaterSync {
  // Group membership and the common start are in mrr/groups; the player loads
  // the file paused and runs the group's commands.
  joinSync(id, round, { title = '', queueTitles, progress, readiness, preparation } = {}) {
    this.leaveSync();
    this.cancelPrepare();
    this.stopSlate();
    this.stopCurrent('joined a group');
    this.sync = {
      started: Date.now(),
      id,
      round,
      phase: 'preparing',
      item: null,
      ownsFile: false,
      requestedTitle: title,
      queueTitles,
      progress,
      readiness,
      preparation,
      seen: new Set(),
    };
  }
  stageSync(item, hash) {
    if (this.sync?.phase !== 'preparing') return;
    this.sync.item = item;
    this.sync.hash = hash;
  }
  tickSync() {
    const g = this.sync;
    if (g.phase === 'preparing' && g.item && !this.current) {
      if (this.slate) return this.stopSlate();
      g.phase = 'opening';
      g.ownsFile = true;
      // Pause before opening. The coordinator releases all players together.
      if (!this.command(['set_property', 'pause', true])) {
        g.phase = 'failed';
        g.error = 'Could not pause player';
        return;
      }
      this.begin({ result: { item: g.item }, row: null });
      if (!this.current) g.phase = 'failed';
    } else if (
      ['opening', 'ready'].includes(g.phase) &&
      this.syncStatus().phase !== 'ready' &&
      Date.now() > this.openDeadline
    ) {
      g.phase = 'failed';
      g.error = 'Group media did not become ready before the playback deadline';
      this.stopCurrent('group not ready in time');
    }
    if (g.phase === 'preparing') {
      this.state = 'synchronized: preparing';
      this.showSlate();
    } else if (g.phase === 'ended' && !this.current) this.showSlate();
    else if (['opening', 'ready'].includes(g.phase)) this.drawOverlay();
    else if (g.phase === 'playing' && this.props['paused-for-cache']) this.drawOverlay();
    else if (g.phase === 'playing') this.clearOverlay();
  }
  syncStatus() {
    const g = this.sync;
    if (!g) return null;
    const { pause, seekable: canSeek, duration } = this.props;
    const cacheBuffering = this.props['paused-for-cache'] === true;
    // Ready means loaded and paused, with a seekable timeline or as live media.
    const seekable =
      g.item?.live !== true && canSeek === true && Number.isFinite(duration) && duration > 0;
    const live = STREAMS.includes(g.item?.kind) && (g.item?.live === true || canSeek === false);
    const ready = g.phase === 'ready' && pause === true && (seekable || live);
    const phase = g.phase === 'ready' && !ready ? 'opening' : g.phase;
    const stage =
      phase === 'preparing'
        ? g.progress?.()?.stage || 'Resolving media'
        : cacheBuffering
          ? 'Buffering stream'
          : phase === 'opening'
            ? 'Opening media'
            : phase === 'ready'
              ? 'Waiting for other theaters'
              : phase;
    return {
      phase,
      hash: g.hash || null,
      seekable,
      position: finite(this.props['time-pos']),
      paused: pause === true,
      duration: finite(duration),
      buffering: cacheBuffering,
      error: g.error || null,
      title: displayTitle(this.title(), 120) || null,
      telemetry: memberTelemetry(
        stage,
        phase === 'preparing' ? g.progress?.() : null,
        this.current ? this.props['demuxer-cache-state']?.['cache-duration'] : null,
      ),
    };
  }
  startSync(paused = false) {
    if (this.syncStatus()?.phase !== 'ready' || !this.allowed() || this.headless) return false;
    if (!this.command(['set_property', 'pause', paused])) return false;
    this.sync.phase = 'playing';
    // A paused file may already have produced its first frame during readiness.
    this.sync.hasStarted = paused || this.props['time-pos'] > 0;
    this.clearOverlay();
    this.state = 'playing';
    return true;
  }
  syncPause(paused) {
    return (
      this.sync?.phase === 'playing' &&
      this.allowed() &&
      this.command(['set_property', 'pause', paused])
    );
  }
  syncSeek(position) {
    return (
      this.sync?.phase === 'playing' &&
      this.allowed() &&
      position >= 0 &&
      position < (this.props.duration ?? 0) &&
      this.command(['seek', position, 'absolute+exact'])
    );
  }
  leaveSync() {
    if (!this.sync) return;
    const ownsFile = this.sync.ownsFile;
    this.sync = null;
    this.clearOverlay();
    this.stopSlate();
    if (ownsFile) this.stopCurrent('left the group');
  }
}
