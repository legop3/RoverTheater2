// Diagnostics (PLAN 1.4 Setup item 4): a problem log and a chat log, so an
// installation can be debugged from another machine and nothing fails silently.
// Subsystems keep only their latest error in their status; watching the status
// snapshot records each one when it appears or changes, with a count of repeats.
import fs from 'node:fs';
import path from 'node:path';

const ERROR_FIELD =
  /^(error|errors|lastError|lastFailure|lastServeFailure|lastUploadError|storageFailure)$/;
const SECRET = /pass(word)?|secret|token|credential|private|apikey|^key$/i;

// Replace credential values anywhere in a configuration copy.
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      SECRET.test(k) && v !== '' && v != null && typeof v !== 'boolean' ? '[removed]' : redact(v),
    ]),
  );
}

// Every error field in a status snapshot, by a readable path: [path, text].
export function errorFields(value, at = '', out = [], depth = 0) {
  if (!value || typeof value !== 'object' || depth > 8) return out;
  if (Array.isArray(value)) {
    value
      .slice(0, 200)
      .forEach((v, i) => errorFields(v, at + '[' + (v?.name ?? v?.id ?? i) + ']', out, depth + 1));
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    const here = at ? at + '.' + k : k;
    if (ERROR_FIELD.test(k)) {
      const items = Array.isArray(v) ? v : [v];
      for (const x of items) {
        const text =
          typeof x === 'string'
            ? x
            : x && typeof x === 'object'
              ? (x.reason ?? x.message ?? JSON.stringify(x))
              : null;
        if (text) out.push([here, String(text)]);
      }
    } else errorFields(v, here, out, depth + 1);
  }
  return out;
}

export class Diagnostics {
  constructor({ file = null, clock = Date.now, limit = 500 } = {}) {
    Object.assign(this, { file, clock, limit, problems: [], chat: [], active: new Map() });
    if (file)
      try {
        this.problems = JSON.parse(fs.readFileSync(file, 'utf8')).problems.slice(-limit);
      } catch {}
  }
  record(area, message) {
    const now = this.clock(),
      text = String(message).slice(0, 2000);
    const i = this.problems.findIndex((p) => p.area === area && p.message === text);
    const entry =
      i >= 0 ? this.problems.splice(i, 1)[0] : { area, message: text, first: now, count: 0 };
    entry.last = now;
    entry.count++;
    this.dirty = true;
    this.problems.push(entry);
    if (this.problems.length > this.limit) this.problems.shift();
  }
  // Record status errors when they appear or change. A cleared error that
  // comes back counts as a repeat.
  observe(status) {
    const now = new Map();
    for (const [where, text] of errorFields(status)) {
      const key = where + '\n' + text;
      now.set(key, true);
      if (!this.active.has(key)) this.record(where, text);
    }
    this.active = now;
  }
  log(entry) {
    this.chat.push({ at: this.clock(), ...entry });
    if (this.chat.length > 200) this.chat.shift();
  }
  save() {
    if (!this.file || !this.dirty) return;
    this.dirty = false;
    try {
      fs.writeFileSync(this.file + '.tmp', JSON.stringify({ problems: this.problems }));
      fs.renameSync(this.file + '.tmp', this.file);
    } catch {}
  }
  // Warnings, errors and crashes from anywhere in the process. A crash is
  // saved before the process exits, so it is visible after the restart.
  capture(proc = process, cons = console) {
    for (const level of ['warn', 'error']) {
      const original = cons[level].bind(cons);
      cons[level] = (...args) => {
        this.record(
          'console.' + level,
          args
            .map((a) =>
              a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a),
            )
            .join(' '),
        );
        original(...args);
      };
    }
    proc.on('uncaughtExceptionMonitor', (e, origin) => {
      this.record('crash.' + origin, e?.stack || String(e));
      this.save();
    });
    proc.on('warning', (w) => this.record('process.warning', w.stack || String(w)));
  }
  recent(n = 5) {
    return { count: this.problems.length, latest: this.problems.slice(-n).reverse() };
  }
}

export const diagnosticsFile = (data) => path.join(data, 'diagnostics.json');
