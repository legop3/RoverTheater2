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
  await library.createFolder(id, '', 'Café');
  const page = await library.directory(id, '', {});
  assert.ok(page.items.some((row) => row.name === 'Café' && row.directory));
  await assert.rejects(library.createFolder(id, '', 'Café'), /already/);
  await library.createFolder(id, 'Café', 'Nested');
  assert.ok((await library.directory(id, 'Café', {})).items.some((row) => row.name === 'Nested'));
  console.log('PASS folder creation and name collision');
}

// A move between libraries, as the operator makes it.
export async function checkTransfer(library, targetRoot, name, bytes) {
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
      });
    await move(root, targetRoot, name, name);
    await assert.rejects(fs.stat(dir + '/' + name), { code: 'ENOENT' });
    const row = library.rows.find((x) => x.root_id === targetRoot && x.relative === name);
    assert.ok(row, 'Moved file was not indexed');
    assert.deepEqual(await fs.readFile(row.path), bytes);
    await move(targetRoot, root, name, 'returned-' + name);
    assert.deepEqual(await fs.readFile(dir + '/returned-' + name), bytes);
    assert.ok(!library.rows.some((x) => x.root_id === targetRoot && x.relative === name));
    console.log('PASS move between libraries and back', targetRoot);
  } finally {
    store.saveConfig(previous);
    await fs.rm(dir, { recursive: true, force: true });
    await library.scan();
  }
}
