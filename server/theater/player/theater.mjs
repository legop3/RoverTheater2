// A Theater owns one long-lived mpv, its request queue and the preparation of
// what plays next. Its methods are grouped by job in the files beside this one.

import { spawn } from 'node:child_process';
import { roomUrl } from '../../mrr/connection/room.mjs';
import { permitsMode, roomMode, defaultModes } from '../modes.mjs';
import { Autoplay } from '../autoplay.mjs';
import { playbackState } from '../screen/text.mjs';
import { mix } from '../../app/mix.mjs';
import { TheaterProcess } from './mpv.mjs';
import { TheaterEvents } from './events.mjs';
import { TheaterChat } from './chat.mjs';
import { TheaterPresentation } from './presentation.mjs';
import { TheaterQueue } from './queue.mjs';
import { TheaterPlays } from './plays.mjs';
import { TheaterSync } from './sync.mjs';

let requestIds = 0;

export class Theater {
  constructor(
    config,
    library,
    store,
    { headless = false, spawnProcess = spawn, rooms, youtube, snapshot } = {},
  ) {
    Object.assign(this, { config, library, store, headless, spawnProcess, rooms, youtube });
    // What the installation was doing, taken when playback stalls.
    this.snapshot = snapshot;
    this.plays = [];
    Object.assign(this, { current: null, preparing: null, prefetch: null, sync: null });
    Object.assign(this, { slate: null, error: null, retryAt: 0, lastDraw: 0, stderr: '' });
    this.autoplayOverride = false;
    this.state = 'starting';
    this.props = {};
    this.window = {};
    this.queue = [];
    this.autoplayer = new Autoplay();
  }
  // A theater without a room plays freely; one with a room needs it connected and in an allowed mode.
  allowed(selection = this.config.requestModes) {
    return !this.home || (this.ready && permitsMode(selection, roomMode(this.session)));
  }
  canAutoplay() {
    return (
      (this.config.autoplay || this.autoplayOverride) &&
      this.allowed(this.config.autoplayModes ?? defaultModes)
    );
  }
  nextRequest() {
    return this.allowed() ? this.queue[0] : undefined;
  }
  // The request queue lives in memory and ends with the process (PLAN.md 2.3).
  // Immediate requests go first and replace earlier immediate ones; at most 200.
  enqueue(items, immediate) {
    if (!items.length) throw Error('Empty playlist');
    const kept = immediate ? this.queue.filter((r) => !r.immediate) : this.queue;
    if (kept.length + items.length > 200)
      throw Error('Queue is full. Up to ' + (200 - kept.length) + ' items fit.');
    const rows = items.map((item) => ({ id: ++requestIds, item, immediate }));
    this.queue = immediate ? [...rows, ...kept] : [...kept, ...rows];
  }
  dequeue(row) {
    this.queue = this.queue.filter((r) => r.id !== row.id);
  }
  playbackAllowed() {
    if (this.sync) return this.allowed();
    const active = this.current || this.preparing;
    if (active) return active.autoplay ? this.canAutoplay() : this.allowed();
    return this.allowed() || this.canAutoplay();
  }
  // The installation's home MRR instance, where every theater is.
  get home() {
    return roomUrl(this.store.config().mrrUrl);
  }
  get room() {
    return this.home ? this.rooms?.get(this.home) : undefined;
  }
  get ready() {
    return !!this.room?.ready;
  }
  get session() {
    return this.room?.session ?? null;
  }
  send(text) {
    void this.room?.send(this.config.name + ': ' + text);
  }
  queueTitles() {
    return this.sync?.queueTitles?.() ?? this.queue.map((row) => row.item.relative);
  }
  presentationState() {
    const { state, sync, props, current } = this;
    return playbackState({ state, sync, props, current });
  }
  // Prefer mpv's reported media title for links, otherwise the resolved library title.
  title() {
    if (this.props['media-title'] && ['youtube', 'url'].includes(this.current?.kind))
      return this.props['media-title'];
    const job = this.preparing,
      g = this.sync;
    return (
      this.current?.resolvedTitle ||
      this.current?.relative ||
      job?.result?.item?.resolvedTitle ||
      job?.item.relative ||
      g?.item?.resolvedTitle ||
      g?.item?.relative ||
      g?.requestedTitle ||
      null
    );
  }
  // Request stop and wait for mpv's end-file event; tick enforces a stop
  // deadline. The cause is what the play's record says ended it.
  stopCurrent(cause) {
    if (!this.current || this.stopping) return;
    this.current.stopCause ??= cause;
    if (this.current.row && this.allowed()) {
      this.dequeue(this.current.row);
      this.current.row = null;
    }
    this.stopping = true;
    this.stopDeadline = Date.now() + 5000;
    this.command(['stop']);
  }
  // Leaves a group and starts random autoplay, unless the room mode forbids
  // autoplay: then what plays now keeps playing.
  shuffle() {
    this.leaveSync();
    if (!this.allowed(this.config.autoplayModes ?? defaultModes)) return false;
    this.autoplayOverride = true;
    this.cancelPrepare();
    this.stopSlate();
    this.stopCurrent('shuffle');
    return true;
  }
  // Called every tick: room rules, stopping, startup, current media,
  // preparation, the status screen, then what plays next.
  tick() {
    if (this.closed) return;
    if (this.headless) {
      this.state = 'headless';
      return;
    }
    const now = Date.now();
    const stuck =
      (this.stopping && now > this.stopDeadline) ||
      (this.slate?.stopping && now > this.slate.stopDeadline);
    if (this.prefetch && !(this.prefetch.row ? this.allowed() : this.canAutoplay()))
      this.dropPrefetch();
    if (!this.playbackAllowed()) {
      if (this.sync)
        Object.assign(this.sync, { phase: 'failed', error: 'MRR mode or connection changed' });
      this.cancelPrepare();
      this.clearOverlay();
      this.stopSlate();
      this.stopCurrent('MRR mode or connection changed');
      if (stuck) this.proc?.kill();
      this.state = 'waiting for MRR';
      return;
    }
    if (this.stopping || this.slate?.stopping) {
      if (stuck) this.proc?.kill();
      return;
    }
    if (!this.proc) return this.start();
    if (this.sync) return this.tickSync();
    if (this.current) {
      if (this.state === 'opening' && now > this.openDeadline) {
        this.error = 'Playback open timed out';
        if (this.current.row) this.send(this.error);
        this.autoplayer.defer(this.current);
        this.stopCurrent('open timed out');
        return;
      }
      if (this.state === 'opening' || this.props['paused-for-cache']) this.drawOverlay();
      else this.clearOverlay();
      return this.updatePrefetch();
    }
    if (now < this.retryAt) return this.showSlate();
    if (!this.preparing) {
      if (this.prefetchFits(this.nextRequest())) {
        this.preparing = this.prefetch.deferred ? this.prepare(this.prefetch) : this.prefetch;
        this.prefetch = null;
      } else {
        this.dropPrefetch();
        const next = this.choose();
        if (next) this.preparing = this.prepare(next);
      }
    }
    const job = this.preparing;
    const waiting = this.canAutoplay() ? 'waiting for media' : 'idle';
    // Do not put a delay in front of a failed preparation.
    if (job?.done && job.result?.error) return this.slate ? this.stopSlate() : this.begin(job);
    if (!this.slateFailed && !job?.done) {
      this.state = job ? 'preparing' : waiting;
      return this.showSlate();
    }
    if (this.slate) return this.stopSlate();
    if (!job?.done) {
      this.state = job ? 'preparing' : waiting;
      return;
    }
    this.command(['set_property', 'pause', false]);
    this.begin(job);
  }
  close() {
    this.closed = true;
    this.cancelPrepare();
    this.proc?.kill('SIGTERM');
  }
}
mix(
  Theater,
  TheaterProcess,
  TheaterEvents,
  TheaterChat,
  TheaterPresentation,
  TheaterQueue,
  TheaterPlays,
  TheaterSync,
);
