// Runs inside the built image against the isolated real Samba fixture. Verifies native SMB enumeration and byte-for-byte cache retrieval without a kernel mount.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { Store } from '../server/store.mjs';
import { Nas } from '../server/nas.mjs';
import { Library } from '../server/library.mjs';
const dir = '/tmp/rt2-smb-runtime',
  store = new Store(dir),
  nas = new Nas(store, dir),
  library = new Library(store);
library.nas = nas;
try {
  const c = store.config(),
    smb = { host: 'nas-fixture', share: '', folder: '', user: 'guest', domain: '', password: '' };
  let shares;
  for (let i = 0; i < 20; i++) {
    try {
      shares = await nas.browse(smb);
      break;
    } catch (e) {
      if (i === 19) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  assert.ok(shares.some((x) => x.name === 'Media'));
  assert.ok((await nas.browse({ ...smb, share: 'Media' })).some((x) => x.name === 'Movies'));
  c.roots = [
    {
      id: 'nas',
      type: 'smb',
      enabled: true,
      smb: { ...smb, share: 'Media', folder: 'Movies' },
      shareOriginals: true,
    },
  ];
  store.saveConfig(c);
  await nas.init();
  await library.scan();
  assert.equal(library.rows.length, 1, JSON.stringify(library.status()));
  const item = library.rows[0];
  assert.equal(item.relative, 'test.mp4');
  const file = await nas.ensure(item);
  assert.equal(await fs.readFile(file, 'utf8'), 'test-media-bytes');
  assert.equal(await nas.ensure(item), file);
  console.log(
    'PASS: native SMB guest share discovery, browse, recursive index, bounded local cache and byte integrity',
  );
} finally {
  store.close();
  await fs.rm(dir, { recursive: true, force: true });
}
