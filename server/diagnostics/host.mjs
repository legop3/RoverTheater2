// The machine and this installation's programs, for diagnostics.

import fs from 'node:fs';
import path from 'node:path';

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
