// What a theater shows and reports: the status screen over mpv, the view
// for the status pages, and its status.

import { roomMode } from '../modes.mjs';
import { SLATE_PATH, SLATE_OPTIONS, slateOverlay, clearSlate } from '../screen/slate.mjs';
import { displayTitle } from '../screen/text.mjs';
import { theaterView, STREAMS, stageFor } from '../view.mjs';
import { finite } from './mpv.mjs';

export class TheaterPresentation {
  // The status screen: the bundled still with the overlay drawn on it once it
  // loaded. It is given up after 10 s or when the still ends by itself.
  showSlate() {
    if (this.slateFailed) return;
    if (!this.slate) {
      this.slate = { opened: Date.now() };
      this.props = {};
      this.command(['set_property', 'pause', false]);
      if (!this.command(['loadfile', SLATE_PATH, 'replace', -1, SLATE_OPTIONS])) {
        this.slate = null;
        this.slateFailed = true;
        this.statusScreenError = 'Could not open status screen';
        return;
      }
    }
    if (!this.slate.loaded && Date.now() - this.slate.opened > 10000) {
      this.slateFailed = true;
      this.statusScreenError = 'Status screen did not open';
      this.stopSlate();
    }
    this.drawSlate();
  }
  drawSlate() {
    if (this.slate?.loaded && !this.slate.stopping) this.drawOverlay();
  }
  // Redraw the overlay at most twice a second, over the still or opening media.
  drawOverlay() {
    const now = Date.now();
    if (now - this.lastDraw < 500) return;
    this.lastDraw = now;
    this.overlay = true;
    this.command(slateOverlay(this.view()));
  }
  // The transfer rate from the progress counter, measured over at least a second.
  rate(progress) {
    const at = Date.now(),
      bytes = progress?.bytes,
      m = this.meter;
    if (!Number.isFinite(bytes)) return (this.meter = null);
    if (!m || bytes < m.bytes) return (this.meter = { bytes, at, rate: null }).rate;
    if (at - m.at >= 1000)
      Object.assign(m, { rate: ((bytes - m.bytes) * 1000) / (at - m.at), bytes, at });
    return m.rate;
  }
  // What the screen and the status pages show (view.mjs).
  view() {
    return theaterView(this.screenSnapshot());
  }
  clearOverlay() {
    if (!this.overlay) return;
    this.overlay = false;
    this.lastDraw = 0;
    this.command(clearSlate());
  }
  // Clear the overlay and wait for the still's end-file event before opening the next video.
  stopSlate() {
    const s = this.slate;
    if (!s || s.stopping) return;
    s.stopping = true;
    s.stopDeadline = Date.now() + 5000;
    this.overlay = true;
    this.clearOverlay();
    if (!this.command(['stop'])) this.proc?.kill();
  }
  screenSnapshot() {
    const g = this.sync,
      job = this.preparing,
      c = this.current;
    const progress = g?.phase === 'preparing' ? g.progress?.() : job?.progress;
    let state;
    if (!this.playbackAllowed()) state = 'Waiting for MRR';
    else if (g?.phase === 'failed') state = 'Playback unavailable';
    else if (c && this.props['paused-for-cache']) state = 'Buffering stream';
    else if (g?.phase === 'ready')
      state =
        this.syncStatus().phase === 'ready'
          ? 'Waiting for other theaters'
          : 'Waiting for media to become ready';
    else if (g?.phase === 'ended') state = 'Waiting for other theaters to finish';
    else if (c && (this.state === 'opening' || g?.phase === 'opening'))
      state = STREAMS.includes(c.kind) ? 'Opening stream' : 'Opening media';
    else if (progress?.stage && (g?.phase === 'preparing' || !job?.done)) state = progress.stage;
    else if (job || g?.phase === 'preparing') state = 'Resolving media';
    else if (this.error && Date.now() < this.retryAt) state = 'Media unavailable';
    else if (c) state = this.presentationState();
    else state = this.canAutoplay() ? 'Waiting for media' : 'Awaiting requests';
    const cache = c && this.props['demuxer-cache-state'];
    const preparation = g?.preparation?.();
    const seen = g?.seen || c?.seen || job?.seen;
    if (stageFor(state)) seen?.add(stageFor(state));
    const source = (g?.item || preparation?.item || c || job?.item)?.kind || null;
    const playing = !!c && ['playing', 'paused'].includes(state);
    return {
      name: this.config.name,
      title: displayTitle(this.title()) || null,
      state: state[0].toUpperCase() + state.slice(1),
      playing,
      position: playing ? finite(this.props['time-pos']) : null,
      duration: playing ? finite(this.props.duration) : null,
      progress: progress || null,
      rate: STREAMS.includes(source) ? finite(cache?.['raw-input-rate']) : this.rate(progress),
      group: g?.readiness?.() || null,
      cacheSeconds: finite(cache?.['cache-duration']),
      cachePercent: c ? finite(this.props['cache-buffering-state']) : null,
      source,
      queue: this.queueTitles()
        .slice(job?.row || c?.row ? 1 : 0)
        .map((t) => displayTitle(t)),
      // The stages this request has been through, here and in its group.
      seen: new Set([...(preparation?.seen || []), ...(seen || [])]),
      error: state === 'Media unavailable' ? this.error : null,
    };
  }
  status() {
    const { window: w, config: c } = this;
    const actual = (Array.isArray(w['display-names']) ? w['display-names'] : []).filter(
      (x) => typeof x === 'string',
    );
    const hwdec = w['hwdec-current'];
    return {
      id: c.id,
      name: c.name,
      state: this.presentationState(),
      current:
        this.current || this.preparing || this.sync ? displayTitle(this.title()) || null : null,
      duration: this.slate ? null : (this.props.duration ?? null),
      position: this.slate ? null : (this.props['time-pos'] ?? null),
      view: this.view(),
      // Where the media playing now comes from.
      from: this.current?.from ?? null,
      statusScreenError: this.statusScreenError || null,
      prefetch: this.prefetch?.item.relative || null,
      queue: this.queueTitles().map((title) => displayTitle(title)),
      display: {
        requested: c.screenName || null,
        index: c.screen,
        actual,
        fullscreen: typeof w.fullscreen === 'boolean' ? w.fullscreen : null,
        mismatch: !!c.screenName && actual.length > 0 && !actual.includes(c.screenName),
      },
      // GPU decoding as mpv reports it for the current video; null with no video.
      decoding:
        this.current && w.vid
          ? /^[a-z0-9-]+$/.test(hwdec ?? '') && hwdec !== 'no'
            ? 'GPU (' + hwdec + ')'
            : 'CPU'
          : null,
      requestsAllowed: !this.headless && this.allowed(),
      autoplay: this.canAutoplay(),
      synchronization: this.sync
        ? { id: this.sync.id, round: this.sync.round, ...this.syncStatus() }
        : null,
      playerRunning: !!this.proc,
      preparing: this.preparing?.item.relative || null,
      diagnostics: this.stderr || null,
      mrr: { url: this.home, connected: this.ready, mode: roomMode(this.session) },
      error: this.error,
    };
  }
}
