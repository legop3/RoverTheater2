// Cache transfers running now. Requests for the same media share one
// transfer; it stops when its last requester gives up. Kubo writes them
// side by side, so there is no queue or priority.
export class Transfers {
  constructor() {
    Object.assign(this, { jobs: new Map(), history: [], sequence: 0, closed: false });
  }
  submit(key, work, { signal, progress = () => {}, media = null } = {}) {
    if (this.closed) return Promise.reject(Error('Shared storage is closed'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    let job = this.jobs.get(key);
    if (!job) {
      job = {
        key,
        id: this.sequence++,
        controller: new AbortController(),
        consumers: new Set(),
        media,
        progress: null,
        startedAt: Date.now(),
        bytes: 0,
      };
      this.jobs.set(key, job);
      const context = {
        signal: job.controller.signal,
        report(value) {
          job.progress = value;
          if (Number.isFinite(value.bytes)) job.bytes = Math.max(job.bytes, value.bytes);
          for (const c of job.consumers)
            try {
              c.progress(value);
            } catch {}
        },
      };
      job.done = Promise.resolve()
        .then(() => work(context))
        .then(
          (result) => this.finish(job, null, result),
          (error) => this.finish(job, error),
        );
    }
    return new Promise((resolve, reject) => {
      const consumer = { resolve, reject, progress };
      const abort = () => {
        if (!job.consumers.delete(consumer)) return;
        reject(signal.reason);
        if (!job.consumers.size) job.controller.abort(Error('No remaining media consumers'));
      };
      consumer.cleanup = () => signal?.removeEventListener('abort', abort);
      job.consumers.add(consumer);
      signal?.addEventListener('abort', abort, { once: true });
      if (job.progress)
        try {
          progress(job.progress);
        } catch {}
    });
  }
  finish(job, error, result) {
    const aborted = job.controller.signal.aborted,
      end = Date.now(),
      elapsed = end - job.startedAt;
    if (aborted) error = job.controller.signal.reason;
    this.history.unshift({
      id: job.id,
      name: job.media?.name,
      kind: job.media?.kind,
      startedAt: job.startedAt,
      endedAt: end,
      bytes: job.bytes,
      total: job.media?.size,
      elapsedMs: elapsed,
      kbps: elapsed > 0 ? Math.round((job.bytes * 8) / elapsed) : null,
      outcome: aborted ? 'cancelled' : error ? 'failed' : 'complete',
      // Why a cancelled transfer stopped: not a problem, as a failure is.
      ...(aborted ? { stopped: error?.message } : { error: error?.message }),
    });
    if (this.history.length > 32) this.history.pop();
    this.jobs.delete(job.key);
    for (const c of job.consumers) {
      c.cleanup();
      if (error) c.reject(error);
      else c.resolve(result);
    }
    job.consumers.clear();
  }
  // Stop matching transfers and wait until each has stopped writing.
  async cancelMatching(predicate, reason) {
    const jobs = [...this.jobs.values()].filter((j) => predicate(j.key));
    for (const job of jobs) job.controller.abort(reason);
    await Promise.all(jobs.map((job) => job.done));
  }
  status() {
    return [...this.jobs.values()].map((j) => ({
      id: j.id,
      name: j.media?.name || 'Media transfer',
      kind: j.media?.kind || null,
      state: j.controller.signal.aborted ? 'Stopping' : 'Transferring',
      consumers: j.consumers.size,
      startedAt: j.startedAt,
      total: j.progress?.total ?? j.media?.size ?? null,
      bytes: j.progress?.bytes ?? 0,
      stage: j.progress?.stage || 'Starting',
    }));
  }
  close() {
    this.closed = true;
    return this.cancelMatching(() => true, Error('Shared storage closed'));
  }
}
