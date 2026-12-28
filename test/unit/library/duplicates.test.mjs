import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Library } from '../../../server/library/library.mjs';
import { scanRoot } from '../../../server/library/scan-root.mjs';
import { Duplicates } from '../../../server/library/duplicates.mjs';

// Stands in for Kubo: same bytes, same identity.
const identified = [];
const identify = async (file) => {
  identified.push(path.basename(file));
  return createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
};

async function fixture(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'rt2-duplicates-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = { id: 'one', path: dir, enabled: true };
  const library = new Library({ revision: 1, config: () => ({ roots: [root] }) });
  library.network = { identify };
  for (const [name, bytes] of Object.entries(files)) await writeFile(path.join(dir, name), bytes);
  const scanned = await scanRoot(root, dir);
  library.rows = scanned.rows.map((row) => ({ ...row, root_id: root.id }));
  library.waiting.set(
    root.id,
    scanned.pending.map((row) => ({
      ...row,
      root_id: root.id,
      name: row.relative.replace('.rt2-pending', ''),
    })),
  );
  library.contributions = { pending: () => [...library.waiting.values()].flat() };
  return { dir, library, duplicates: new Duplicates(library) };
}

test('files with the same CID are duplicates; without one, only files of a shared size are identified', async (t) => {
  identified.length = 0;
  const { dir, library, duplicates } = await fixture(t, {
    'a.mp4': 'same',
    'b.mp4': 'same',
    'c.mp4': 'diff',
    'd.mp4': 'longer',
  });
  // With the network on, a CID comes from adding the file to Kubo.
  library.rows.find((x) => x.relative === 'c.mp4').cid = 'kubo-c';
  assert.equal(duplicates.matches().size, 0);
  assert.equal(duplicates.checking, 2);
  await duplicates.running;
  assert.deepEqual(identified.sort(), ['a.mp4', 'b.mp4']);
  assert.deepEqual(
    [...duplicates.matches().keys()].sort(),
    ['a.mp4', 'b.mp4'].map((n) => path.join(dir, n)),
  );
  assert.equal(duplicates.checking, 0);
  await duplicates.close();
});

test('review matches waiting uploads by bytes and drops warnings once one is gone', async (t) => {
  const { library, duplicates } = await fixture(t, {
    'a.wav': 'same',
    'b.wav.rt2-pending': 'same',
    'c.wav.rt2-pending': 'diff',
  });
  const items = library.contributions.pending();
  assert.deepEqual(duplicates.reviewed(items), items);
  await duplicates.running;
  assert.deepEqual(
    duplicates.reviewed(items).map((x) => x.duplicate),
    ['a.wav', undefined],
  );
  library.rows = [];
  assert.deepEqual(duplicates.reviewed(items), items);
  await duplicates.close();
});
