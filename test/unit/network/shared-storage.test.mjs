// Installations that attach the same network storage tell each other when it changes (PLAN.md 2.2 Shared storage).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { useMedia } from '../../fixtures/media-fixture.mjs';

const media = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-shared-storage-'));
process.on('exit', () => fs.rm(media, { recursive: true, force: true }));
useMedia(media);
const { Library } = await import('../../../server/library/library.mjs');
const { locationHashes, sameStorage } = await import('../../../server/library/scan-root.mjs');

const nfs = (folder, host = '192.168.0.100') => ({
  protocol: 'nfs',
  host,
  export: '/export/Xeon',
  folder,
});

test('locations match when one encloses the other, never across hosts, folders or host disks', () => {
  const shelf = locationHashes(nfs('OMVshare/HFS/rover_theater'));
  assert.ok(shelf.every((h) => /^[a-f0-9]{64}$/.test(h)));
  assert.ok(!shelf.some((h) => h.includes('192.168')), 'only hashes leave the installation');
  assert.equal(sameStorage(locationHashes(nfs('OMVshare/HFS/rover_theater')), shelf), true);
  assert.equal(
    sameStorage(locationHashes(nfs('OMVshare/HFS')), shelf),
    true,
    'an enclosing library',
  );
  assert.equal(
    sameStorage(locationHashes(nfs('OMVshare/HFS/rover_theater/Clips')), shelf),
    true,
    'an enclosed library',
  );
  assert.equal(sameStorage(locationHashes(nfs('OMVshare/Other')), shelf), false);
  assert.equal(
    sameStorage(locationHashes(nfs('OMVshare/HFS/rover_theater', '192.168.0.101')), shelf),
    false,
  );
  assert.equal(
    sameStorage(
      locationHashes({
        protocol: 'smb',
        host: '192.168.0.100',
        share: 'export',
        folder: 'Xeon/OMVshare/HFS/rover_theater',
      }),
      shelf,
    ),
    false,
  );
  assert.deepEqual(locationHashes({ protocol: 'host', folder: '/srv/media', mount: '' }), []);
  assert.equal(sameStorage([], shelf), false);
});

test('a scan that changes a network library says so; a matching notice rescans', async () => {
  // The mount helper has mounted the NFS library at its folder.
  const folder = path.join(media, 'mounts', 'nas');
  await fs.mkdir(path.join(folder, 'Clips'), { recursive: true });
  await fs.writeFile(path.join(folder, 'a.mp4'), 'a');
  const roots = [
    { id: 'nas', enabled: true, remote: nfs('OMVshare/HFS/rover_theater'), path: folder },
  ];
  const store = { config: () => ({ roots }), replaceRoot() {}, files: () => [] };
  const library = new Library(store, { mounts: { async ready() {} } });
  const sent = [];
  library.onChange = (hashes) => sent.push(hashes);
  await library.scan();
  assert.deepEqual(sent, [], 'the first scan after start has nothing to compare');
  await library.scan();
  assert.deepEqual(sent, [], 'nothing changed');
  await fs.writeFile(path.join(folder, 'Clips', 'DO NOT PLAY.wav'), 'bb');
  await library.scan();
  assert.deepEqual(sent, [locationHashes(roots[0].remote)]);

  assert.equal(library.dirty, false);
  library.peerChanged(locationHashes(nfs('OMVshare/Other')));
  assert.equal(library.dirty, false);
  library.peerChanged(locationHashes(nfs('OMVshare/HFS/rover_theater')));
  assert.equal(library.dirty, true);
  await library.scan();
  assert.equal(library.dirty, false, 'a scan clears the request');
});
