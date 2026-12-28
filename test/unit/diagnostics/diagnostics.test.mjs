import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { Diagnostics, errorFields, redact } from '../../../server/diagnostics/problems.mjs';
import { hostState, processes } from '../../../server/diagnostics/host.mjs';
import { withoutLocations } from '../../../server/diagnostics/locations.mjs';

test('every error field in a status snapshot is found under a readable path', () => {
  const status = {
    library: { roots: [{ id: 'nas', error: 'Command failed' }] },
    theaters: [{ name: 'Corner', error: null, mrr: { error: 'MRR: timeout' } }],
    theater: { statusScreenError: 'Could not open status screen' },
    errors: ['no audio'],
  };
  assert.deepEqual(errorFields(status), [
    ['library.roots[nas].error', 'Command failed'],
    ['theaters[Corner].mrr.error', 'MRR: timeout'],
    ['theater.statusScreenError', 'Could not open status screen'],
    ['errors', 'no audio'],
  ]);
});

test('problems are counted, a cleared error that returns counts again, and the log survives a restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rt2-diag-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = 1;
  const d = new Diagnostics({ file: join(dir, 'd.json'), clock: () => now });
  const failing = { library: { error: 'scan failed' } };
  d.observe({ library: { error: 'Mounting…' } });
  now = 30000;
  d.observe(failing);
  now = 90000 - 1;
  d.observe(failing);
  assert.equal(d.problems.length, 0, 'errors that have not stood for a minute are not problems');
  now = 90000;
  d.observe(failing);
  now = 150000;
  d.observe(failing);
  assert.deepEqual(
    d.problems.map((p) => [p.message, p.count]),
    [['scan failed', 1]],
    'a standing error is one problem',
  );
  d.observe({ library: { error: null } });
  now = 150001;
  d.observe(failing);
  now = 210001;
  d.observe(failing);
  assert.equal(d.problems[0].count, 2, 'a cleared error that returns counts again');
  const proc = new EventEmitter(),
    cons = { warn() {}, error() {} };
  d.capture(proc, cons);
  cons.error('mpv died');
  proc.emit(
    'warning',
    Object.assign(Error('SQLite is experimental'), { name: 'ExperimentalWarning' }),
  );
  proc.emit('uncaughtExceptionMonitor', Error('boom'), 'unhandledRejection');
  const restarted = new Diagnostics({ file: join(dir, 'd.json') });
  assert.deepEqual(
    restarted.problems.map((p) => p.area),
    ['library.error', 'console.error', 'crash.unhandledRejection'],
  );
});

test('credentials are removed from the configuration copy', () => {
  const c = {
    roots: [{ remote: { protocol: 'smb', user: 'guest', password: 'hunter2', host: 'nas' } }],
    network: { token: '', enabled: true },
  };
  assert.deepEqual(redact(c), {
    roots: [{ remote: { protocol: 'smb', user: 'guest', password: '[removed]', host: 'nas' } }],
    network: { token: '', enabled: true },
  });
});

test('library locations are left out of a shared document, wherever they appear', () => {
  const roots = [
    {
      id: 'nas',
      remote: {
        protocol: 'nfs',
        host: '192.168.0.100',
        export: '/export/Xeon',
        folder: 'OMVshare/x',
      },
    },
  ];
  const label = () => 'nfs://192.168.0.100/export/Xeon/OMVshare/x';
  const doc = {
    host: { load: [1] },
    status: { roots: [{ path: label() }] },
    problems: [{ message: 'mount 192.168.0.100:/export/Xeon failed', at: 5 }],
  };
  const out = withoutLocations(doc, roots, label);
  assert.doesNotMatch(JSON.stringify(out), /192\.168\.0\.100|Xeon|OMVshare/);
  assert.deepEqual(out.host, { load: [1] });
  assert.equal(out.problems[0].at, 5);
  assert.equal(out.status.roots[0].path, '[library location]');
});

test("the host's memory, swap, load and pressure are read from /proc", async (t) => {
  const proc = await mkdtemp(join(tmpdir(), 'rt2-proc-'));
  t.after(() => rm(proc, { recursive: true, force: true }));
  await mkdir(join(proc, 'pressure'));
  await writeFile(
    join(proc, 'meminfo'),
    'MemTotal:  8000 kB\nMemAvailable: 3000 kB\nShmem: 10 kB\nSwapTotal: 4000 kB\nSwapFree: 1000 kB\n',
  );
  await writeFile(join(proc, 'loadavg'), '1.5 2.0 2.5 1/200 300\n');
  await writeFile(join(proc, 'uptime'), '3600.5 100.0\n');
  await writeFile(join(proc, 'pressure', 'memory'), 'some avg10=1.00\n');
  assert.deepEqual(hostState(proc), {
    uptime: 3600,
    load: [1.5, 2, 2.5],
    memory: { total: 8192000, available: 3072000, shared: 10240 },
    swap: { total: 4096000, free: 1024000 },
    pressure: { cpu: null, memory: 'some avg10=1.00', io: null },
  });
});

test("this installation's programs report CPU since the last reading and memory", async () => {
  const proc = await mkdtemp(join(tmpdir(), 'rt2-proc-'));
  const stat = (name, ticks) =>
    '7 (' +
    name +
    ') S ' +
    Array(10).fill(0).join(' ') +
    ' ' +
    ticks +
    ' 0 ' +
    Array(8).fill(0).join(' ') +
    ' 100';
  const put = async (pid, name, ticks) => {
    await mkdir(join(proc, pid), { recursive: true });
    await writeFile(join(proc, pid, 'stat'), stat(name, ticks));
  };
  await put('7', 'mpv', 100);
  await put('8', 'bash', 5);
  assert.deepEqual(processes(proc, 1000), [{ pid: 7, name: 'mpv', cpu: null, rss: 409600 }]);
  await put('7', 'mpv', 150);
  assert.deepEqual(processes(proc, 2000), [{ pid: 7, name: 'mpv', cpu: 50, rss: 409600 }]);
  await rm(proc, { recursive: true });
});
