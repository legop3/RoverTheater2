// Self-update from the theater's side (PLAN 1.4 Setup item 3). The updater
// sidecar does the work; this module asks it through /run/rt-update, runs the
// daily check and answers the update chat command.
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const DONE = new Set(['current', 'available', 'updating', 'updated', 'failed']);
export const defaultUpdates = () => ({ daily: true, hour: 4 });

export class Updates {
  constructor(store, { dir = '/run/rt-update', clock = Date.now, busy = () => false, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    Object.assign(this, { store, dir, clock, busy, sleep, running: null, waiting: false, lastDay: null });
  }
  async read() {
    try { return JSON.parse(await fs.readFile(this.dir + '/status.json', 'utf8')); } catch { return null; }
  }
  // The updater writes a heartbeat at least every 30 seconds.
  async status() {
    const s = await this.read();
    return { ...s, present: !!s && this.clock() - s.heartbeat < 90000, waiting: this.waiting, ...this.store.config().updates };
  }
  request(mode) {
    return this.running ??= (async () => {
      if (!(await this.status()).present) throw Error('Self-update is not set up: add the updater service from compose.yaml.');
      const id = randomUUID();
      await fs.writeFile(this.dir + '/request.json.tmp', JSON.stringify({ id, mode }));
      await fs.rename(this.dir + '/request.json.tmp', this.dir + '/request.json');
      for (const until = this.clock() + 15 * 60000; this.clock() < until; await this.sleep(1000)) {
        const s = await this.read();
        if (s?.request === id && DONE.has(s.state)) return s;
      }
      throw Error('The updater did not answer');
    })().finally(() => { this.running = null; });
  }
  // The chat command: update now if there is something new, otherwise nothing happens.
  async command() {
    if (this.running) return 'An update check is already running.';
    try {
      const s = await this.request('apply');
      if (s.state === 'current') return 'Already up to date.';
      if (s.state === 'updating') return 'Updating now. Theaters restart in about a minute.';
      return 'Update failed: ' + s.error;
    } catch (e) {
      return e.message;
    }
  }
  // Once a day at the configured hour: check, then apply when no viewer request is playing.
  tick() {
    const { daily, hour } = this.store.config().updates, now = new Date(this.clock());
    const day = now.toDateString();
    if (daily && now.getHours() === hour && this.lastDay !== day && !this.running) {
      this.lastDay = day;
      // Once a day across restarts too: an update restarts the theater within the hour.
      this.daily = this.read().then((s) => s?.checked && new Date(s.checked).toDateString() === day ? null
        : this.request('check').then((s) => { this.waiting = s.state === 'available'; })).catch(() => {});
    }
    if (this.waiting && !this.running && !this.busy()) {
      this.waiting = false;
      this.request('apply').catch(() => {});
    }
  }
}
