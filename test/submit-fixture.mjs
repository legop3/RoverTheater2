// Upload generated media the way the browser does.
import assert from 'node:assert/strict';

// One file as a PUT with its bytes as the body.
export async function put(endpoint, { folder = '', path, by }, bytes) {
  const response = await fetch(
    endpoint + '?' + new URLSearchParams({ folder, path, ...(by ? { by } : {}) }),
    { method: 'PUT', body: bytes },
  );
  const body = await response.json();
  if (response.status !== 201) throw Object.assign(Error(body.error), { status: response.status });
}

// origin is the server; the public endpoint is /files, the operator's /api/files.
export const submitFixture = (origin, path, bytes, folder = '', endpoint = '/files') =>
  put(origin + endpoint, { folder, path }, bytes);

export async function checkFolders(library, id) {
  const page = await library.directory(id, '', {});
  await library.createFolder(id, '', 'Café', page.version);
  await assert.rejects(library.createFolder(id, '', 'Stale', page.version), /changed/);
  const fresh = await library.directory(id, '', {});
  assert.ok(fresh.items.some((row) => row.name === 'Café' && row.directory));
  await assert.rejects(library.createFolder(id, '', 'CAFE\u0301', fresh.version), /already/);
  const nested = await library.directory(id, 'Café', {});
  await library.createFolder(id, 'Café', 'Nested', nested.version);
  assert.ok((await library.directory(id, 'Café', {})).items.some((row) => row.name === 'Nested'));
  console.log('PASS folder creation, stale listing and Unicode collision checks');
}

// Exercise the same journal and re-read verification as an operator move.
export async function checkTransfer(library, targetRoot, name, bytes, reverse = false) {
  const fs = await import('node:fs/promises');
  const { LibraryOperations } = await import('../server/jobs/kinds/library.mjs');
  const store = library.store;
  const previous = store.config();
  const dir = await fs.mkdtemp('/media/transfer-');
  const root = 'local-transfer';
  try {
    const config = store.config();
    config.roots.push({ id: root, path: dir, mount: 'Transfer', enabled: true });
    store.saveConfig(config);
    await fs.writeFile(dir + '/' + name, bytes);
    await library.scan();
    const operations = new LibraryOperations(library);
    const move = async (from, to, source, destination) =>
      operations.start({
        root: from,
        targetRoot: to,
        source,
        destination,
        action: 'move',
        version: (await library.directory(from, '', {})).version,
      });
    const forward = await move(root, targetRoot, name, name);
    await assert.rejects(fs.stat(dir + '/' + name), { code: 'ENOENT' });
    const verify = async () => {
      const row = library.rows.find((x) => x.root_id === targetRoot && x.relative === name);
      assert.ok(row, 'Published file was not indexed');
      assert.deepEqual(await fs.readFile(row.path), bytes);
    };
    await verify();
    await operations.resume(forward.id, true);
    assert.deepEqual(await fs.readFile(dir + '/' + name), bytes);
    if (reverse) {
      const back = await move(targetRoot, root, name, 'returned-' + name);
      assert.deepEqual(await fs.readFile(dir + '/returned-' + name), bytes);
      assert.ok(!library.rows.some((x) => x.root_id === targetRoot && x.relative === name));
      await operations.resume(back.id, true);
      await verify();
    }
    console.log('PASS verified transfer and source restoration', targetRoot, { reverse });
  } finally {
    store.saveConfig(previous);
    await fs.rm(dir, { recursive: true, force: true });
    await library.scan();
  }
}
