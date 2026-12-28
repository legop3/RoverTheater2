import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { useMedia } from '../../fixtures/media-fixture.mjs';

test('changing roots while a scan is in flight drains it and indexes only the final selection', async (t) => {
  const media = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-generation-'));
  t.after(() => fs.rm(media, { recursive: true, force: true }));
  useMedia(media);
  await fs.writeFile(path.join(media, 'a.mp4'), 'a');
  const { Library } = await import('../../../server/library/library.mjs');
  const gate = Promise.withResolvers();
  const scans = [],
    indexed = [];
  let id = 'old';
  const store = {
    config: () => ({ roots: [{ id, enabled: true, path: media }] }),
    replaceRoot: (key) => indexed.push(key),
    files: (keys) => keys.map((root_id) => ({ root_id, relative: 'a.mp4' })),
  };
  // The scan waits for the mount helper; hold the first one there.
  const library = new Library(store, {
    mounts: {
      async ready(root) {
        scans.push(root.id);
        if (root.id === 'old') await gate.promise;
      },
    },
  });
  const pending = library.scan();
  for (id of ['intermediate', 'current']) {
    library.invalidate();
    assert.equal(library.scan(), pending);
  }
  assert.deepEqual(scans, ['old']);
  gate.resolve();
  await pending;
  assert.deepEqual(scans, ['old', 'current']);
  assert.deepEqual(indexed, ['current']);
  assert.deepEqual(library.local(), [{ root_id: 'current', relative: 'a.mp4', name: 'a.mp4' }]);
  assert.equal(library.pending, null);
});
