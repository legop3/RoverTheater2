// mpv's events: loading, playback, the end of a file and why it failed.

import { playbackMessage } from '../screen/text.mjs';
import { WINDOW, QUERIED } from './mpv.mjs';

export class TheaterEvents {
  // YouTube sometimes refuses a stream URL it has just issued (HTTP 403).
  // Every load asks yt-dlp for fresh URLs, so a stream that failed before it
  // loaded is opened again, up to five times.
  reopen(e) {
    const c = this.current;
    if (e.reason !== 'error' || this.stopping || c?.kind !== 'youtube' || c.loaded) return false;
    if (c.attempts >= 5) return false;
    c.attempts = (c.attempts || 1) + 1;
    return this.command(['loadfile', c.path, 'replace', -1, { 'lavfi-complex': '' }]);
  }
  // Why mpv could not play the current item. YouTube failures are usually an
  // outdated yt-dlp, so they say so and ask for an update check.
  failure(e) {
    const reason = e.file_error || e.error || e.reason || 'unknown';
    const item = this.sync?.item || this.current;
    if (item?.kind !== 'youtube' || !this.youtube) return 'Playback failed: ' + reason;
    void this.youtube.recheck();
    const version = this.youtube.version || '';
    return `YouTube playback failed (${reason}). yt-dlp ${version} may be out of date; checking for an update.`;
  }
  // mpv events, for the status screen and for real media.
  event(e) {
    if (e.event === 'property-change' && WINDOW.includes(e.name))
      this.window[e.name] = e.data ?? null;
    if (e.event === 'log-message') {
      if (['fatal', 'error', 'warn'].includes(e.level))
        this.stderr = (this.stderr + ' ' + (e.prefix || '') + ': ' + (e.text || '')).slice(-2000);
      return;
    }
    const s = this.slate;
    if (s) {
      if (e.event === 'file-loaded' && !s.stopping) {
        s.loaded = true;
        this.lastDraw = 0;
        this.drawSlate();
      }
      if (e.event === 'end-file') {
        this.clearOverlay();
        Object.assign(this, { slate: null, props: {}, state: 'idle' });
        if (!s.stopping) {
          this.slateFailed = true;
          this.statusScreenError = 'Status image ended unexpectedly; continuing playback';
        }
      }
      return;
    }
    if (e.event === 'property-change') this.props[e.name] = e.data;
    this.followPlay(e);
    if (e.event === 'file-loaded' && this.current) this.current.loaded = true;
    if (e.event === 'end-file' && this.reopen(e)) return;
    // Group playback owns the loaded file while preparing and playing. A previous
    // independently playing file may still be stopping, so distinguish it.
    const g = this.sync;
    if (g?.ownsFile && !this.stopping) {
      if (e.event === 'file-loaded' && g.phase === 'opening') {
        g.phase = 'ready';
        this.state = 'synchronized: ready';
        // Ask again: mpv sends no property-change for a value equal to the last file's.
        for (const [i, prop] of QUERIED.entries()) this.command(['get_property', prop], 9001 + i);
      }
      const asked = QUERIED[e.request_id - 9001];
      if (e.error === 'success' && asked) this.props[asked] = e.data;
      if (e.event === 'playback-restart') {
        if (g.phase === 'playing') g.hasStarted = true;
        this.state = g.phase === 'playing' ? 'playing' : 'synchronized: ready';
        return;
      }
      if (e.event === 'end-file') {
        g.phase = e.reason === 'eof' && g.phase === 'playing' ? 'ended' : 'failed';
        g.error = g.phase === 'failed' ? this.failure(e) : null;
      }
    }
    const c = this.current;
    // Remove a queued row only once actual playback begins, not when downloading or opening starts.
    if (e.event === 'playback-restart' && c && !this.stopping) {
      this.state = 'playing';
      this.clearOverlay();
      Object.assign(this, { error: null, slateFailed: false, statusScreenError: null });
      if (c.row) {
        this.dequeue(c.row);
        c.row = null;
        if (!c.folder) this.send(playbackMessage('playing', this.title()));
      }
    }
    if (e.event !== 'end-file') return;
    this.clearOverlay();
    if (c && e.reason === 'error') {
      this.autoplayer.defer(c);
      this.error = this.failure(e);
      this.retryAt = Date.now() + 3000;
      if (c.row) {
        this.dequeue(c.row);
        this.send(this.error);
      }
    }
    this.endPlay(c, e.reason, e.reason === 'error' ? this.error : null);
    c?.release?.();
    Object.assign(this, { current: null, props: {}, stopping: false, state: 'idle' });
  }
}
