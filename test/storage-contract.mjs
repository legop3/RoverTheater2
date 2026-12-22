// The storage interface every adapter implements (server/storage/remote.mjs),
// checked against a real server. Runtime tests call it once per adapter.
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { adapter } from '../server/storage/remote.mjs';

const collect = async (stream) => { const chunks = []; for await (const c of stream) chunks.push(c); return Buffer.concat(chunks); };

// remote: a remote whose folder exists and may be written to. dir and file
// name where the check may write (the host worker writes only its own paths).
export async function storageContract(remote, { dir = 'rt2-contract-' + process.pid, file = 'object.bin' } = {}) {
  // The declared interface is checked by test/storage-adapters.test.mjs.
  const a = adapter(remote.protocol), storage = a.storage(a.validate(remote));
  const name = dir + '/' + file;
  const bytes = Buffer.from('rt2 storage contract '.repeat(400));
  const parts = dir.split('/');
  for (let i = 1; i <= parts.length; i++) await storage.mkdir(parts.slice(0, i).join('/'));
  try {
    await storage.write(name, Readable.from([bytes]), bytes.length, AbortSignal.timeout(30000));
    const st = await storage.stat(name);
    assert.equal(st.Size, bytes.length);
    assert.equal(st.IsDir, false);
    assert.ok(Number.isFinite(Date.parse(st.ModTime)), JSON.stringify(st));
    const listed = await storage.list(dir, { recursive: true, only: 'files' });
    assert.deepEqual(listed.map((x) => x.Path), [file]);
    assert.ok((await storage.list(parts.slice(0, -1).join('/'), { only: 'dirs' })).some((x) => x.Name === parts.at(-1) && x.IsDir));
    assert.deepEqual(await collect(await storage.read(name, { signal: AbortSignal.timeout(30000) })), bytes);
    assert.deepEqual(await collect(await storage.read(name, { offset: 100, count: 50, signal: AbortSignal.timeout(30000) })),
      bytes.subarray(100, 150));
    // Free space is optional: some servers do not report it.
    const about = await storage.about().catch(() => null);
    if (about) assert.equal(typeof about, 'object');
    await storage.remove(name);
    assert.deepEqual(await storage.list(dir, { recursive: true, only: 'files' }), []);
  } finally {
    await storage.remove(name).catch(() => {});
  }
  console.log('PASS storage contract: ' + a.label(a.validate(remote)));
}
