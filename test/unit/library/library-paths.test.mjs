import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defaultConfig, validateConfig } from '../../../server/app/config.mjs';
import { scanRoot } from '../../../server/library/scan-root.mjs';
import { browse } from '../../../server/storage/remote.mjs';
import { reservedLibraryPath } from '../../../server/storage/paths.mjs';

test('reserved application directories are excluded at any depth', () => {
  for (const value of [
    '.rovertheater2-pending',
    'nested/.rovertheater2-pending/movie.mp4',
    'nested/.ROVERTHEATER2-cache/movie.mp4',
  ])
    assert.equal(reservedLibraryPath(value), true);
  for (const value of [
    'ordinary/movie.mp4',
    'not.rovertheater2-cache/movie.mp4',
    'The RoverTheater2/movie.mp4',
  ])
    assert.equal(reservedLibraryPath(value), false);
});

test('local scan excludes reserved trees and rejects direct root and symlink aliases', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-library-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const hidden = path.join(base, 'nested', '.ROVERTHEATER2-pending');
  await fs.mkdir(hidden, { recursive: true });
  await fs.writeFile(path.join(hidden, 'unapproved.mp4'), 'pending');
  await fs.writeFile(path.join(base, 'original.mp4'), 'original');
  await fs.symlink(hidden, path.join(base, 'alias'));
  assert.deepEqual(
    (await scanRoot({ path: base }, base)).rows.map((r) => r.relative),
    ['original.mp4'],
  );
  await assert.rejects(scanRoot({ path: hidden }, base), /Application storage/);
  await assert.rejects(scanRoot({ path: path.join(base, 'alias') }, base), /Application storage/);
  assert.equal(await fs.readFile(path.join(hidden, 'unapproved.mp4'), 'utf8'), 'pending');
  assert.equal(await fs.readFile(path.join(base, 'original.mp4'), 'utf8'), 'original');
});

test('root validation rejects direct attachment of reserved local or remote directories', () => {
  const config = defaultConfig();
  for (const root of [
    { id: 'r', enabled: true, path: '/media/.rovertheater2-cache/sub' },
    {
      id: 'r',
      enabled: true,
      remote: {
        protocol: 'smb',
        host: 'nas',
        share: 'media',
        folder: 'nested/.ROVERTHEATER2-pending',
      },
    },
    {
      id: 'r',
      enabled: true,
      remote: { protocol: 'nfs', host: 'nas', export: '/media/.rovertheater2-pending' },
    },
    {
      id: 'r',
      enabled: true,
      remote: { protocol: 'webdav', url: 'https://nas.example/%2Erovertheater2-pending/' },
    },
  ]) {
    assert.throws(() => validateConfig({ ...config, roots: [root] }), /Application storage/);
  }
});

test('the picker excludes reserved folders', async () => {
  const runner = async () => ({
    stdout: JSON.stringify([
      { IsDir: true, Name: 'Movies' },
      { IsDir: true, Name: '.ROVERTHEATER2-pending' },
    ]),
  });
  const remote = { protocol: 'smb', host: 'nas', share: 'media', folder: '' };
  assert.deepEqual(
    (await browse(remote, { runner })).items.map((x) => x.name),
    ['Movies'],
  );
  await assert.rejects(
    browse({ ...remote, folder: '.rovertheater2-pending' }, { runner }),
    /Application storage/,
  );
});
