// Contribution announcements for MRR chat. Events are collected and sent at
// most once a minute, one line per contributor and folder, so a batch of
// files is one message rather than one per file.
import { mediaStem } from '../storage/paths.mjs';

const WINDOW = 60000;
const NAMES = 3;
const LINES = 4;

const folderName = (folder) => folder || 'the library';
const titles = (names) =>
  names.slice(0, NAMES).map(mediaStem).join(', ') +
  (names.length > NAMES ? ' +' + (names.length - NAMES) + ' more' : '');

// The lines for one window of events: [{kind: 'arrived'|'approved', who, folder, name}].
export function announcementLines(events) {
  const groups = new Map();
  for (const e of events) {
    const key = JSON.stringify([e.kind, e.kind === 'arrived' ? e.who || '' : '', e.folder]);
    if (!groups.has(key)) groups.set(key, { ...e, names: [] });
    groups.get(key).names.push(e.name);
  }
  const lines = [...groups.values()].map((g) =>
    g.kind === 'arrived'
      ? (g.who || 'Someone') + ' contributed to ' + folderName(g.folder) + ': ' + titles(g.names)
      : 'Approved in ' + folderName(g.folder) + ': ' + titles(g.names),
  );
  return lines.length > LINES
    ? [...lines.slice(0, LINES - 1), lines.length - LINES + 1 + ' more contribution updates']
    : lines;
}

export class Announcements {
  constructor(send, { clock = Date.now, schedule = setTimeout, cancel = clearTimeout } = {}) {
    Object.assign(this, {
      send,
      clock,
      schedule,
      cancel,
      events: [],
      last: -Infinity,
      timer: null,
    });
  }
  arrived(who, folder, name) {
    this.add({ kind: 'arrived', who, folder, name });
  }
  approved(folder, name) {
    this.add({ kind: 'approved', folder, name });
  }
  add(event) {
    this.events.push(event);
    if (this.timer) return;
    // Wait for the rest of a batch, and keep a minute between messages.
    const wait = Math.max(10000, this.last + WINDOW - this.clock());
    this.timer = this.schedule(() => this.flush(), wait);
    this.timer.unref?.();
  }
  flush() {
    this.timer = null;
    const events = this.events.splice(0);
    if (!events.length) return;
    this.last = this.clock();
    const lines = announcementLines(events);
    void Promise.resolve(this.send(lines)).catch(() => {});
  }
  close() {
    if (this.timer) this.cancel(this.timer);
    this.timer = null;
  }
}
