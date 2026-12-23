// Jobs for library changes, kept as rows so Activity can list, cancel, retry and
// restore them. A job has a kind and a JSON plan. Its kind's
// run(job, ctx) reads the plan to find where it left off, calls ctx.save() after
// each step it must not repeat, and returns or throws. The runner owns state,
// errors, retries, recovery after restart, and shutdown.
//
// States: queued (not started), running (started; resumed after a restart),
// failed (stopped with an error; retried automatically only if the kind has
// retryMs and the error is not marked retry: false), done, cancelled.
import { randomUUID } from 'node:crypto';

const ACTIVE = "('queued','running')";

export class Jobs {
  constructor(db) {
    this.db = db;
    this.kinds = new Map();
    this.active = new Map();
    this.stops = new Map();
    this.controller = new AbortController();
    db.exec(`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL, data TEXT NOT NULL, error TEXT,
      retry_at INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_kind_state ON jobs(kind,state)`);
  }

  // handler: { run(job, ctx), retryMs?, ready?() } ready gates automatic recovery.
  register(kind, handler) {
    this.kinds.set(kind, handler);
  }

  get(id) {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
    return row && { ...row, data: JSON.parse(row.data) };
  }

  // Creating an existing id returns the existing job unchanged.
  create(kind, data, { id = randomUUID(), scope = '' } = {}) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO jobs(id,kind,scope,state,data,created,updated)
      VALUES(?,?,?,'queued',?,?,?)`,
      )
      .run(id, kind, scope, JSON.stringify(data), now, now);
    return this.get(id);
  }

  save(job) {
    this.db
      .prepare('UPDATE jobs SET state=?,data=?,error=?,retry_at=?,updated=? WHERE id=?')
      .run(
        job.state,
        JSON.stringify(job.data),
        job.error ?? null,
        job.retry_at ?? 0,
        Date.now(),
        job.id,
      );
  }

  remove(id) {
    this.db.prepare('DELETE FROM jobs WHERE id=?').run(id);
  }

  // Run or resume a job now. change(job) may edit the plan first (a retry with
  // new input, a restore of a finished move). Concurrent calls share one run.
  run(id, change) {
    if (this.active.has(id))
      return change ? Promise.reject(Error('This job is already running')) : this.active.get(id);
    const job = this.get(id);
    if (!job) return Promise.reject(Error('Unknown job'));
    const handler = this.kinds.get(job.kind);
    if (!handler) return Promise.reject(Error('No handler for ' + job.kind));
    const stop = new AbortController(),
      signal = AbortSignal.any([this.controller.signal, stop.signal]);
    const task = (async () => {
      signal.throwIfAborted();
      change?.(job);
      Object.assign(job, { state: 'running', error: null, retry_at: 0 });
      this.save(job);
      try {
        const result = await handler.run(job, { signal, save: () => this.save(job) });
        if (job.state === 'running') job.state = 'done';
        this.save(job);
        return result;
      } catch (error) {
        // Shutdown leaves the job running so the next start resumes it.
        if (!this.controller.signal.aborted) {
          Object.assign(job, {
            state: 'failed',
            error: String(error.message).slice(0, 500),
            retry_at: handler.retryMs && error.retry !== false ? Date.now() + handler.retryMs : 0,
          });
          this.save(job);
        }
        throw error;
      }
    })().finally(() => {
      this.active.delete(id);
      this.stops.delete(id);
    });
    this.active.set(id, task);
    this.stops.set(id, stop);
    return task;
  }

  // Resume interrupted work and due retries, one job per kind at a time.
  recover(only) {
    const started = [];
    for (const [kind, handler] of this.kinds) {
      if ((only && kind !== only) || this.controller.signal.aborted) continue;
      if ([...this.active.keys()].some((id) => this.get(id)?.kind === kind)) continue;
      if (handler.ready && !handler.ready()) continue;
      const row = this.db
        .prepare(
          `SELECT id FROM jobs WHERE kind=? AND (state IN ${ACTIVE}
        OR (state='failed' AND retry_at>0 AND retry_at<=?)) ORDER BY retry_at,created LIMIT 1`,
        )
        .get(kind, Date.now());
      if (row) started.push(this.run(row.id).catch(() => {}));
    }
    return Promise.all(started);
  }

  // The Activity view: every job of a kind this version runs, unfinished first.
  // A kind's describe(job) returns { title, detail, bytes, size, actions }.
  activity(offset = 0, limit = 50) {
    const kinds = [...this.kinds.keys()];
    const rows = this.db
      .prepare(
        `SELECT * FROM jobs WHERE kind IN (${kinds.map(() => '?').join(',') || "''"})
      ORDER BY state IN ('done','cancelled'),updated DESC,rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...kinds, limit + 1, offset);
    return {
      more: rows.length > limit,
      items: rows.slice(0, limit).map((row) => {
        const job = { ...row, data: JSON.parse(row.data) };
        const view = this.kinds.get(job.kind)?.describe?.(job) ?? { actions: [] };
        return {
          id: job.id,
          kind: job.kind,
          state: job.state,
          error: job.error,
          updated: job.updated,
          retryAt: job.retry_at || null,
          running: this.active.has(job.id),
          ...view,
        };
      }),
    };
  }

  // Stop a running job; it fails with "Cancelled" and keeps its plan.
  stop(id) {
    this.stops.get(id)?.abort(Error('Cancelled'));
    return this.active.get(id)?.catch(() => {});
  }

  // Carry out an action the job's describe() offers. A kind without act() only
  // retries; cancel is the one action offered while the job runs.
  act(id, action, input = {}) {
    const job = this.get(id),
      handler = job && this.kinds.get(job.kind);
    if (!handler) throw Error('Unknown job');
    if (
      (this.active.has(id) && action !== 'cancel') ||
      !handler.describe?.(job).actions.includes(action)
    )
      throw Error('That action is not available now. Refresh.');
    return handler.act ? handler.act(job, action, input) : this.run(id);
  }

  close() {
    this.controller.abort(Error('Shutting down'));
    return Promise.allSettled([...this.active.values()]);
  }
}
