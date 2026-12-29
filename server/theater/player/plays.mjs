import { displayTitle } from '../screen/text.mjs';
import { finite } from './mpv.mjs';

// mpv's cache state as the network reads it: seconds buffered ahead, whether
// the cache holds as much as mpv keeps (150 MiB by default), and whether it
// reaches the end of the file.
const buffer = (c) => ({
  seconds: finite(c['cache-duration']) ?? 0,
  full: c['fw-bytes'] >= 120e6,
  eof: !!c.eof,
});

export class TheaterPlays {
  // One record per play, for diagnostics: how long it took to prepare and
  // to show its first frame, each stall with what the installation was
  // doing then, and how it ended. The last 30 are kept.
  recordPlay(job, item) {
    const at = Date.now(),
      requested = job.started ?? this.sync?.started ?? at;
    const play = {
      id: this.config.id + '-' + at,
      theater: this.config.name,
      title: displayTitle(item.resolvedTitle || item.relative || item.path || '', 120),
      kind: item.kind ?? null,
      from: item.from ?? null,
      cid: item.cid ?? null,
      autoplay: !!job.autoplay,
      group: !!this.sync,
      requested,
      prepareMs: at - requested,
      opened: at,
      firstFrameMs: null,
      size: null,
      duration: null,
      position: null,
      bitrate: null,
      drops: 0,
      stallCount: 0,
      stallMs: 0,
      // The first 20 stalls; snapshots of the first 10.
      stalls: [],
      ended: null,
    };
    this.plays.push(play);
    if (this.plays.length > 30) this.plays.shift();
    return play;
  }
  // Follow the current play through mpv's events. Waiting for data before the
  // first frame is part of the time to it; after it, a stall.
  followPlay(e) {
    const play = this.current?.play;
    if (!play || play.ended || this.slate) return;
    const at = Date.now(),
      v = e.data;
    if (e.event === 'playback-restart' && play.firstFrameMs == null) {
      play.firstFrameMs = at - play.opened;
      play.title = displayTitle(this.title(), 120) || play.title;
    }
    if (e.event !== 'property-change') return;
    if (e.name === 'demuxer-cache-state' && v) this.current.buffered?.(buffer(v));
    if (e.name === 'file-size' && v > 0) play.size = v;
    if (e.name === 'duration' && v > 0) play.duration = v;
    if (e.name === 'time-pos' && Number.isFinite(v)) play.position = v;
    if (e.name.endsWith('frame-drop-count') && Number.isFinite(v))
      play[e.name] = Math.max(play[e.name] ?? 0, v);
    if (e.name !== 'paused-for-cache' || play.firstFrameMs == null) return;
    if (v === true && !play.stallSince) {
      play.stallSince = at;
      play.stallCount++;
      if (play.stalls.length >= 20) return;
      const cache = this.props['demuxer-cache-state'];
      const stall = {
        at: at - play.opened,
        position: play.position,
        ms: null,
        cacheSeconds: finite(cache?.['cache-duration']),
        inputRate: finite(cache?.['raw-input-rate']),
      };
      play.stalls.push(stall);
      if (play.stalls.length <= 10)
        this.snapshot?.().then(
          (s) => (stall.snapshot = s),
          () => {},
        );
    } else if (v === false) this.closeStall(play, at);
  }
  closeStall(play, at) {
    if (!play.stallSince) return;
    const ms = at - play.stallSince,
      last = play.stalls.at(-1);
    play.stallMs += ms;
    if (last && last.ms == null) last.ms = ms;
    play.stallSince = null;
  }
  endPlay(c, reason, error) {
    const play = c?.play;
    if (!play || play.ended) return;
    const at = Date.now();
    this.closeStall(play, at);
    const ends = { eof: 'finished', error: 'failed', stop: c.stopCause || 'stopped' };
    Object.assign(play, {
      bitrate:
        play.size && play.duration ? Math.round((play.size * 8) / play.duration) : play.bitrate,
      drops: (play['frame-drop-count'] ?? 0) + (play['decoder-frame-drop-count'] ?? 0),
      ended: { at, reason: ends[reason] ?? reason, error: error || null },
    });
    delete play['frame-drop-count'];
    delete play['decoder-frame-drop-count'];
  }
}
