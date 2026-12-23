import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Diagnostics, errorFields, redact } from '../server/diagnostics.mjs';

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
