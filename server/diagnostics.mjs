// Diagnostics (PLAN 1.4 Setup item 4): a problem log and a chat log, so an
// installation can be debugged from another machine and nothing fails silently.
// A subsystem reports a problem by putting it in its status under a key named
// error or errors, or ending in Error, and clears it by setting it to null. The
// log records each one when it appears or changes, with a count of repeats.
import fs from 'node:fs';
import path from 'node:path';

const ERROR_FIELD = /^errors?$|Error$/;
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

// Every error in a status snapshot, by a readable path: [path, text].
export function errorFields(value, at = '', out = []) {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    value.forEach((v, i) => errorFields(v, at + '[' + (v?.name ?? v?.id ?? i) + ']', out));
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    const here = at ? at + '.' + k : k;
    if (!ERROR_FIELD.test(k)) errorFields(v, here, out);
    else for (const text of [v].flat()) if (text) out.push([here, String(text)]);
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
  // Record a status error once it has stood for a minute, so the states a
  // restart passes through (mounting, starting the cache) are not problems.
  // A cleared error that comes back counts as a repeat.
  observe(status) {
    const now = new Map(),
      at = this.clock();
    for (const [where, text] of errorFields(status)) {
      const key = where + '\n' + text,
        seen = this.active.get(key) ?? { since: at, recorded: false };
      if (!seen.recorded && at - seen.since >= 60000) {
        this.record(where, text);
        seen.recorded = true;
      }
      now.set(key, seen);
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
    // node:sqlite is still marked experimental; that is not a problem here.
    proc.on('warning', (w) => {
      if (w.name !== 'ExperimentalWarning') this.record('process.warning', w.stack || String(w));
    });
  }
  recent(n = 5) {
    return { count: this.problems.length, latest: this.problems.slice(-n).reverse() };
  }
}

export const diagnosticsFile = (data) => path.join(data, 'diagnostics.json');

// The machine's memory, swap, load and pressure; a container reads the host's.
export function hostState(proc = '/proc') {
  const read = (name) => {
    try {
      return fs.readFileSync(path.join(proc, name), 'utf8');
    } catch {
      return null;
    }
  };
  const mem = Object.fromEntries(
    (read('meminfo') || '')
      .split('\n')
      .map((l) => l.match(/^(\w+):\s+(\d+) kB/))
      .filter(Boolean)
      .map(([, k, v]) => [k, Number(v) * 1024]),
  );
  const pressure = Object.fromEntries(
    ['cpu', 'memory', 'io'].map((k) => [k, read('pressure/' + k)?.trim() ?? null]),
  );
  return {
    uptime: Math.floor(Number((read('uptime') || '0').split(' ')[0])),
    load: (read('loadavg') || '').split(' ').slice(0, 3).map(Number),
    memory: { total: mem.MemTotal, available: mem.MemAvailable, shared: mem.Shmem },
    swap: { total: mem.SwapTotal, free: mem.SwapFree },
    pressure,
  };
}

// CPU and memory of this installation's programs: mpv, Kubo and Node. CPU is
// in percent of one core since the last reading.
const cpuTimes = new Map();
export function processes(proc = '/proc', at = Date.now()) {
  const out = [],
    seen = new Map();
  let pids = [];
  try {
    pids = fs.readdirSync(proc).filter((x) => /^\d+$/.test(x));
  } catch {}
  for (const pid of pids)
    try {
      const stat = fs.readFileSync(path.join(proc, pid, 'stat'), 'utf8');
      const name = stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'));
      if (!['mpv', 'ipfs', 'node'].includes(name)) continue;
      // The fields after the name, from the state (field 3) on.
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ticks = Number(f[11]) + Number(f[12]),
        last = cpuTimes.get(proc + pid);
      seen.set(proc + pid, { ticks, at });
      out.push({
        pid: Number(pid),
        name,
        cpu:
          last && at > last.at ? Math.round((ticks - last.ticks) / ((at - last.at) / 1000)) : null,
        rss: Number(f[21]) * 4096,
      });
    } catch {}
  for (const k of cpuTimes.keys()) if (k.startsWith(proc) && !seen.has(k)) cpuTimes.delete(k);
  for (const [k, v] of seen) cpuTimes.set(k, v);
  return out;
}

// A copy of a document without where the libraries are: each storage
// location's host, share, folder and label, in every text it appears in.
export function withoutLocations(doc, roots, label) {
  const secrets = roots
    .flatMap((r) => [
      ...Object.entries(r.remote || {})
        .filter(([k]) => k !== 'protocol')
        .map(([, v]) => v),
      r.mount,
      label(r),
    ])
    .filter((v) => typeof v === 'string' && v.length > 2)
    .sort((a, b) => b.length - a.length);
  const clean = (v) =>
    typeof v === 'string'
      ? secrets.reduce((t, s) => t.replaceAll(s, '[library location]'), v)
      : Array.isArray(v)
        ? v.map(clean)
        : v && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]))
          : v;
  return clean(doc);
}
