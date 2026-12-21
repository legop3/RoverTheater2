// Installations that attach the same network storage tell each other when it changes (PLAN.md 2.2 Shared storage).

import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, locationHashes, sameStorage } from '../server/library/scan.mjs';

const nfs = (folder, host = '192.168.0.100') => ({ protocol: 'nfs', host, export: '/export/Xeon', folder });

test('locations match when one encloses the other, never across hosts, folders or host disks', () => {
  const shelf = locationHashes(nfs('OMVshare/HFS/rover_theater'));
  assert.ok(shelf.every((h) => /^[a-f0-9]{64}$/.test(h)));
  assert.ok(!shelf.some((h) => h.includes('192.168')), 'only hashes leave the installation');
  assert.equal(sameStorage(locationHashes(nfs('OMVshare/HFS/rover_theater')), shelf), true);
  assert.equal(sameStorage(locationHashes(nfs('OMVshare/HFS')), shelf), true, 'an enclosing library');
  assert.equal(sameStorage(locationHashes(nfs('OMVshare/HFS/rover_theater/Clips')), shelf), true, 'an enclosed library');
  assert.equal(sameStorage(locationHashes(nfs('OMVshare/Other')), shelf), false);
  assert.equal(sameStorage(locationHashes(nfs('OMVshare/HFS/rover_theater', '192.168.0.101')), shelf), false);
  assert.equal(sameStorage(locationHashes({ protocol: 'smb', host: '192.168.0.100', share: 'export', folder: 'Xeon/OMVshare/HFS/rover_theater' }), shelf), false);
  assert.deepEqual(locationHashes({ protocol: 'host', folder: '/srv/media', mount: '' }), []);
  assert.equal(sameStorage([], shelf), false);
});

test('a scan that changes a network library says so; a matching notice rescans', async () => {
  let rows = [{ relative: 'a.mp4', path: 'nas:a', size: 1, mtime: 1 }];
  const roots = [{ id: 'nas', enabled: true, remote: nfs('OMVshare/HFS/rover_theater') }];
  const store = { config: () => ({ roots }), replaceRoot() {}, files: () => [] };
  const library = new Library(store, { nas: { async scan() { return { rows }; } } });
  const sent = [];
  library.onChange = (hashes) => sent.push(hashes);
  await library.scan();
  assert.deepEqual(sent, [], 'the first scan after start has nothing to compare');
  await library.scan();
  assert.deepEqual(sent, [], 'nothing changed');
  rows = [...rows, { relative: 'Clips/DO NOT PLAY.wav', path: 'nas:b', size: 2, mtime: 2 }];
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
