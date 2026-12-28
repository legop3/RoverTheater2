import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Recorder } from '../../../server/diagnostics/recorder.mjs';

const DAY = 86400e3;
const lines = async (file) =>
  (await fs.readFile(file, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

test('the recorder writes what changed in each document, notes installations going offline, and keeps 30 days', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-rec-'));
  let t = Date.parse('2026-12-28T10:00:00Z'),
    docs = [];
  const asked = [];
  const rec = new Recorder(dir, {
    enabled: () => true,
    clock: () => t,
    documents: async (seen) => {
      asked.push(new Map(seen));
      return docs;
    },
  });
  // A day past the 30 kept, and a finished day still uncompressed.
  await fs.writeFile(path.join(dir, '2026-11-01.jsonl.gz'), 'old');
  await fs.writeFile(path.join(dir, '2026-12-27.jsonl'), '{"t":1}\n');
  const play = { id: 'a-1', title: 'A', ended: null };
  docs = [
    { name: 'Shelf', at: 1, host: { load: 1 }, plays: [play] },
    { name: 'Corner', at: 1, host: { load: 2 } },
  ];
  await rec.record();
  docs = [
    {
      name: 'Shelf',
      at: 2,
      host: { load: 1 },
      plays: [{ ...play, ended: { reason: 'finished' } }],
    },
    { name: 'Corner', unchanged: true },
  ];
  t += 60000;
  await rec.record();
  docs = [
    {
      name: 'Shelf',
      at: 3,
      host: { load: 1 },
      plays: [{ ...play, ended: { reason: 'finished' } }],
    },
  ];
  t += 60000;
  await rec.record();
  docs = [
    { name: 'Shelf', at: 4, host: { load: 1 } },
    { name: 'Corner', unchanged: true },
  ];
  t += 60000;
  await rec.record();
  const today = await lines(path.join(dir, '2026-12-28.jsonl'));
  assert.deepEqual(
    today.map(({ t: _, ...l }) => l),
    [
      { name: 'Shelf', at: 1, host: { load: 1 }, plays: [play] },
      { name: 'Corner', at: 1, host: { load: 2 } },
      { name: 'Shelf', at: 2, plays: [{ ...play, ended: { reason: 'finished' } }] },
      { name: 'Shelf', at: 3 },
      { name: 'Corner', offline: true },
      { name: 'Shelf', at: 4 },
      { name: 'Corner', online: true },
    ],
  );
  assert.deepEqual(
    (await rec.list()).map((f) => f.name),
    ['2026-12-27.jsonl.gz', '2026-12-28.jsonl'],
  );
  assert.equal(
    gunzipSync(await fs.readFile(path.join(dir, '2026-12-27.jsonl.gz'))).toString(),
    '{"t":1}\n',
  );
  // The next day starts with whole documents again.
  t += DAY;
  docs = [{ name: 'Shelf', at: 5, host: { load: 1 } }];
  await rec.record();
  assert.deepEqual(
    (await lines(path.join(dir, '2026-12-29.jsonl'))).map(({ t: _, ...l }) => l),
    [{ name: 'Shelf', at: 5, host: { load: 1 } }],
  );
  assert.equal((await rec.status()).days, 3);
  await fs.rm(dir, { recursive: true });
});

test('the recorder records nothing while it is off, and reports a failure', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-rec-'));
  let on = false;
  const rec = new Recorder(path.join(dir, 'r'), {
    enabled: () => on,
    documents: async () => {
      throw Error('no Kubo');
    },
  });
  rec.tick();
  assert.equal(rec.pending, undefined);
  on = true;
  rec.tick();
  await rec.pending;
  assert.equal(rec.error, 'Recording diagnostics: no Kubo');
  assert.equal((await rec.status()).error, 'Recording diagnostics: no Kubo');
  await fs.rm(dir, { recursive: true });
});
