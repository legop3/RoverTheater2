// Self-update (PLAN 1.4 Setup item 3). The updater service is Watchtower
// (PLAN 2.1): its check compares this stack's images with the registry, and
// its update recreates the containers whose image changed. There is no
// rollback: an older version cannot open a database a newer one changed.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

export const defaultUpdates = () => ({ daily: true, hour: 4 });
// Watchtower updates itself as well; its entry is not this theater's version.
const theirs = (c) => c.image.startsWith('nickfedor/watchtower');

export class Updates {
  constructor(
    store,
    {
      url = 'http://updater:8080',
      dir = '/run/rt-update',
      clock = Date.now,
      busy = () => false,
      sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
      request = fetch,
    } = {},
  ) {
    Object.assign(this, {
      store,
      url,
      clock,
      busy,
      sleep,
      request,
      running: null,
      waiting: false,
      lastDay: null,
      tried: 0,
    });
    this.last = { state: null, checked: null, error: null, running: null, present: false };
    // Watchtower reads the token at its start, after the theater's (compose.yaml).
    const file = dir + '/token';
    try {
      this.token = fs.readFileSync(file, 'utf8').trim();
    } catch {
      this.token = randomBytes(24).toString('hex');
      // Without the shared folder there is no updater to ask.
      try {
        fs.writeFileSync(file, this.token, { mode: 0o600 });
      } catch {}
    }
  }
  async call(path, timeout) {
    let res;
    try {
      res = await this.request(this.url + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + this.token },
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      this.last.present = false;
      throw Error(
        e.name === 'TimeoutError'
          ? 'The updater did not answer'
          : 'Self-update is not set up: add the updater service from compose.yaml.',
      );
    }
    this.last.present = true;
    if (!res.ok) throw Error('The updater answered ' + res.status);
    return res.json();
  }
  status() {
    return { ...this.last, waiting: this.waiting, ...this.store.config().updates };
  }
  // Whether this stack's image changed in the registry.
  check() {
    return (this.running ??= (async () => {
      try {
        const ours = (await this.call('/v1/check', 300000)).containers.filter((c) => !theirs(c));
        const failed = ours.find((c) => c.error),
          available = ours.some((c) => c.update_available);
        Object.assign(this.last, {
          checked: this.clock(),
          running: ours[0] ? { digest: ours[0].digest } : null,
          state: available ? 'available' : failed ? 'failed' : 'current',
          error: !available && failed ? failed.error : null,
        });
        return available;
      } catch (e) {
        Object.assign(this.last, { checked: this.clock(), state: 'failed', error: e.message });
        throw e;
      }
    })().finally(() => {
      this.running = null;
    }));
  }
  // Recreate the stack on the new image. This theater is stopped on the way,
  // so the answer arrives only when nothing of ours needed recreating.
  async apply() {
    this.last.state = 'updating';
    await this.sleep(3000);
    try {
      const { summary } = await this.call('/v1/update', 900000);
      Object.assign(
        this.last,
        summary.failed
          ? { state: 'failed', error: summary.failed + ' containers failed to update' }
          : { state: 'current' },
      );
    } catch (e) {
      Object.assign(this.last, { state: 'failed', error: e.message });
    }
  }
  // The chat command: update now if there is something new, otherwise nothing happens.
  async command() {
    if (this.running || this.last.state === 'updating') return 'An update is already running.';
    try {
      if (!(await this.check()))
        return this.last.state === 'failed'
          ? 'Update failed: ' + this.last.error
          : 'Already up to date.';
      void this.apply();
      return 'Updating now. Theaters restart in about a minute.';
    } catch (e) {
      return e.message;
    }
  }
  // A check after each start (so Home shows the version), then once a day at
  // the configured hour; an update found waits until no viewer request is playing.
  tick() {
    const { daily, hour } = this.store.config().updates,
      now = new Date(this.clock());
    // The updater starts only once this theater is healthy, so the check
    // after start may find none: ask every 10 s until it answers, within the
    // minute a status error stands before it is a problem.
    if (!this.last.present && !this.running && this.clock() - this.tried > 10000) {
      this.tried = this.clock();
      this.check().catch(() => {});
    }
    const day = now.toDateString();
    if (daily && now.getHours() === hour && this.lastDay !== day && !this.running) {
      this.lastDay = day;
      this.daily = this.check().then(
        (found) => {
          this.waiting = found;
        },
        () => {},
      );
    }
    if (this.waiting && !this.running && !this.busy()) {
      this.waiting = false;
      void this.apply();
    }
  }
}
