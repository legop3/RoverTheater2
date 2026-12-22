import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Library, scanRoot } from '../server/library/scan.mjs';
import { duplicateFiles } from '../server/library/catalog.mjs';
import { PendingDuplicates } from '../server/library/duplicates.mjs';

// Stands in for Kubo: same bytes, same identity.
const identify = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

test('library files with the same CID are duplicates; files without one yet are not', () => {
  const rows = [{ path: '/a', cid: 'x' }, { path: '/b', cid: 'x' }, { path: '/c', cid: 'y' }, { path: '/d' }, { path: '/e' }];
  assert.deepEqual([...duplicateFiles(rows)], [['/a', 'x'], ['/b', 'x']]);
});

test('review matches waiting uploads by bytes and drops warnings once one is gone', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rt2-duplicates-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = { id: 'one', path: dir, enabled: true };
  const library = new Library({ revision: 1, config: () => ({ roots: [root] }) });
  library.network = { identify };
  for (const [name, bytes] of Object.entries({ 'a.wav': 'same', 'b.wav.rt2-pending': 'same', 'c.wav.rt2-pending': 'diff' }))
    await writeFile(path.join(dir, name), bytes);
  const scanned = await scanRoot(root, dir);
  library.rows = await Promise.all(scanned.rows.map(async (row) => ({ ...row, root_id: root.id, cid: await identify(row.path) })));
  library.waiting.set(root.id, scanned.pending.map((row) => ({ ...row, root_id: root.id, name: row.relative })));
  library.contributions = { pending: () => [...library.waiting.values()].flat() };
  const review = new PendingDuplicates(library);
  const items = library.contributions.pending();
  assert.deepEqual(review.reviewed(items), items);
  await review.running;
  assert.deepEqual(review.reviewed(items).map((x) => x.duplicate), ['a.wav', undefined]);
  library.rows = [];
  assert.deepEqual(review.reviewed(items), items);
  await review.close();
});
