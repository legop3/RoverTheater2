// Choosing what plays next and preparing it, with the next title prefetched.

import { isAudioFile } from '../autoplay.mjs';
import { AUDIO_VISUALIZER } from '../screen/slate.mjs';
import { stageFor } from '../view.mjs';
import { prepareRequest } from './prepare.mjs';

export class TheaterQueue {
  // Stop waiting for preparation and prefetch; shared transfers go on for others.
  cancelPrepare() {
    this.preparing?.controller.abort();
    this.preparing?.result?.item?.release?.();
    this.preparing = null;
    this.dropPrefetch();
  }
  dropPrefetch() {
    this.prefetch?.controller.abort();
    this.prefetch?.result?.item?.release?.();
    this.prefetch = null;
  }
  // Prioritize the queue over random autoplay. Audio exclusion applies only to automatic choices.
  choose() {
    const row = this.nextRequest();
    if (row) return { item: row.item, row };
    if (!this.canAutoplay()) return null;
    const item = this.autoplayer.pick(this.library, this.config.autoplayAudio === true);
    return item && { item, row: null, autoplay: true };
  }
  // Start preparing; tick checks on it.
  prepare(candidate) {
    const controller = new AbortController();
    const job = { ...candidate, controller, done: false, started: Date.now() };
    job.seen = new Set();
    const progress = (value) => {
      job.progress = value;
      job.seen.add(stageFor(value.stage));
    };
    progress({ stage: 'Resolving media' });
    job.promise = prepareRequest(job.item, this.library, controller.signal, { progress })
      .then(
        (item) => ({ item }),
        (error) => ({ error }),
      )
      .then((result) => {
        if (controller.signal.aborted) result.item?.release?.();
        job.done = true;
        job.result = result;
        return result;
      });
    return job;
  }
  // A prefetch is used only while it is still for the next item.
  prefetchFits(row) {
    const p = this.prefetch;
    return !!p && !p.result?.error && (p.row?.id || null) === (row?.id || null);
  }
  // Prepare the next title while this one plays. Only library files are
  // fetched ahead; links resolve when they start, so their URLs are fresh.
  updatePrefetch() {
    if (!this.current || this.state !== 'playing' || this.prefetchFits(this.nextRequest())) return;
    this.dropPrefetch();
    const next = this.choose();
    if (next)
      this.prefetch =
        next.item.kind === 'entry'
          ? this.prepare(next)
          : { ...next, deferred: true, controller: new AbortController() };
  }
  // Load what preparation resolved, or report why it failed.
  begin(job) {
    const { item, error } = job.result;
    this.preparing = null;
    if (error) {
      if (job.controller.signal.aborted) return;
      this.recordPlay(job, job.item).ended = {
        at: Date.now(),
        reason: 'not prepared',
        error: error.message,
      };
      if (!job.row) this.autoplayer.defer(job.item);
      this.error = error.message;
      this.retryAt = Date.now() + 5000;
      this.state = 'media unavailable';
      if (job.row) {
        this.dequeue(job.row);
        this.send('Could not prepare ' + job.item.relative + ': ' + error.message);
      }
      return;
    }
    this.current = {
      ...item,
      row: job.row,
      autoplay: job.autoplay || null,
      seen: job.seen || this.sync?.seen || new Set(),
      play: this.recordPlay(job, item),
    };
    Object.assign(this, { stderr: '', props: {}, state: 'opening', lastDraw: 0 });
    this.drawOverlay();
    this.openDeadline = Date.now() + 60000;
    const options =
      isAudioFile(item.relative) && item.kind === 'entry'
        ? AUDIO_VISUALIZER
        : { 'lavfi-complex': '', 'glsl-shaders': '' };
    if (this.command(['loadfile', item.path, 'replace', -1, options])) return;
    this.endPlay(this.current, 'player unavailable');
    this.current.release?.();
    this.current = null;
    this.retryAt = Date.now() + 3000;
    this.proc?.kill();
  }
}
