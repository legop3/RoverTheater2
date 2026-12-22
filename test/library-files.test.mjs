import { useMedia } from './media-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const media = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-files-'));
useMedia(media);
const { libraryOperation } = await import('../server/storage/files.mjs');
const { listMountedDirectory } = await import('../server/storage/local.mjs');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
test.after(() => fs.rm(media, { recursive: true, force: true }));

async function library(t) {
  const root = await fs.mkdtemp(path.join(media, 'library-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { identity } = await libraryOperation(root, 'pub-info');
  const stage = { identity, token: randomUUID() };
  const call = (op, params = {}, options) => libraryOperation(root, op, { ...stage, ...params }, options);
  return { root, stage, call };
}

test('an interrupted block is written again from the recorded offset', async (t) => {
  const { root, stage, call } = await library(t);
  stage.fileIdentity = (await call('pending-create')).identity;
  await call('pending-append', { offset: 0, total: 6 }, { bytes: Buffer.from('one') });
  await call('pending-append', { offset: 3, total: 6 }, { bytes: Buffer.from('two') });
  // Written, but the caller did not record it before stopping: sent again.
  await call('pending-append', { offset: 3, total: 6 }, { bytes: Buffer.from('two') });
  const file = path.join(root, '.rovertheater2-pending', stage.token);
  assert.equal(await fs.readFile(file, 'utf8'), 'onetwo');
  await assert.rejects(call('pending-append', { offset: 0, total: 6, fileIdentity: 'changed' }, { bytes: Buffer.from('bad') }),
    /identity changed/);
  assert.equal(await fs.readFile(file, 'utf8'), 'onetwo');
});

test('publishing never replaces a name, and a retry finds its own file', async (t) => {
  const { root, stage, call } = await library(t);
  stage.fileIdentity = (await call('pending-create')).identity;
  await call('pending-append', { offset: 0, total: 4 }, { bytes: Buffer.from('film') });
  await fs.mkdir(path.join(root, 'Films'));
  const parent = (await call('pending-folder', { folder: 'Films', createFrom: 1 })).identity;
  const publish = { folder: 'Films', name: 'Movie.mp4', parentIdentity: parent, size: 4, digest: sha256('film') };
  const final = path.join(root, 'Films', 'Movie.mp4');
  await fs.writeFile(final, 'original');
  await assert.rejects(call('pending-publish', publish), { code: 'EEXIST' });
  assert.equal(await fs.readFile(final, 'utf8'), 'original');
  await fs.rename(final, path.join(root, 'Films', 'Another.mp4'));
  await call('pending-publish', publish);
  await call('pending-publish', publish);
  await assert.rejects(call('pending-append', { offset: 0, total: 4 }, { bytes: Buffer.from('film') }), /cannot be modified/);
  await call('pending-clean');
  assert.equal(await fs.readFile(final, 'utf8'), 'film');
  assert.deepEqual(await fs.readdir(path.join(root, '.rovertheater2-pending')), []);
});

test('a rename needs the current listing and keeps a file that has the new name', async (t) => {
  const { root, call } = await library(t);
  const first = path.join(root, 'First.mp4');
  await fs.writeFile(first, 'first media');
  await fs.writeFile(path.join(root, 'Second.mp4'), 'second media');
  const version = async () => (await listMountedDirectory({ path: root }, '', {})).version;
  const stale = await version();
  await fs.mkdir(path.join(root, 'External change'));
  await assert.rejects(call('rename-library-file', { name: 'First.mp4', newName: 'Moved.mp4', version: stale }), /changed/);
  await assert.rejects(call('rename-library-file', { name: 'First.mp4', newName: 'second.mp4', version: await version() }),
    { code: 'EEXIST' });
  assert.equal(await fs.readFile(path.join(root, 'Second.mp4'), 'utf8'), 'second media');
  const { ino } = await fs.stat(first);
  await call('rename-library-file', { name: 'First.mp4', newName: 'Moved.mp4', version: await version() });
  assert.equal((await fs.stat(path.join(root, 'Moved.mp4'))).ino, ino);
  await assert.rejects(fs.stat(first), { code: 'ENOENT' });
});

test('a linked pending folder is refused', async (t) => {
  const { root, call } = await library(t);
  const other = path.join(root, 'Ordinary');
  await fs.mkdir(other);
  await fs.symlink(other, path.join(root, '.rovertheater2-pending'));
  await assert.rejects(call('pending-create'));
  assert.deepEqual(await fs.readdir(other), []);
});
