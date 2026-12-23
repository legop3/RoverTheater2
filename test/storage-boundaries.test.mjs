import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, validateConfig } from '../server/config.mjs';
import { assertConfiguredStorageBoundaries } from '../server/storage/boundaries.mjs';

const cache = (remote) => ({ remote, maxBytes: 1e9, minFreeBytes: 0 });
const library = (remote) => ({ id: 'library', remote, enabled: true });

test('config rejects nested local cache and attached libraries, not similar siblings', () => {
  const c = defaultConfig();
  c.roots = [{ id: 'lib', path: '/media/Films', enabled: true }];
  c.cache = { ...c.cache, path: '/media/Films/cache' };
  assert.throws(() => validateConfig(c), /must not overlap/);
  c.cache.path = '/media/Films-cache';
  assert.doesNotThrow(() => validateConfig(c));
});

test('SMB aliases across credentials and connection descriptor forms are the same namespace', () => {
  const c = defaultConfig(),
    smb = { host: 'NAS', share: 'Videos', folder: 'Films', user: 'viewer' };
  c.roots = [{ id: 'lib', remote: { protocol: 'smb', ...smb }, enabled: true }];
  c.cache = cache({
    protocol: 'smb',
    host: 'nas.',
    share: 'VIDEOS',
    folder: 'films/Cache',
    user: 'writer',
  });
  assert.throws(() => validateConfig(c), /must not overlap/);
  c.cache.remote.folder = 'Cache';
  assert.doesNotThrow(() => validateConfig(c));
});

test('NFS export-relative aliases, host mount choices and WebDAV endpoint-relative folders', () => {
  for (const [a, b] of [
    [
      { protocol: 'nfs', host: 'nas', export: '/srv/media', folder: 'films' },
      { protocol: 'nfs', host: 'NAS', export: '/srv/media/films', folder: 'cache' },
    ],
    [
      { protocol: 'host', folder: '/mnt/media', mount: '/' },
      { protocol: 'host', folder: '/mnt/media/cache', mount: '/mnt/media' },
    ],
    [
      { protocol: 'webdav', url: 'https://nas/dav/', folder: 'films' },
      { protocol: 'webdav', url: 'https://nas/dav/films/', folder: 'cache' },
    ],
  ]) {
    assert.throws(
      () => assertConfiguredStorageBoundaries([library(a)], cache(b)),
      /must not overlap/,
    );
    assert.throws(
      () => assertConfiguredStorageBoundaries([library(b)], cache(a)),
      /must not overlap/,
    );
  }
});

test('attached libraries cannot overlap, including nested roots and SMB aliases', () => {
  const c = defaultConfig();
  c.roots = [
    { id: 'public', path: '/media/Films', enabled: true },
    { id: 'private', path: '/media/Films/Private', enabled: false },
  ];
  assert.throws(() => validateConfig(c), /must not overlap/);
  c.roots[1].path = '/media/Films-private';
  assert.doesNotThrow(() => validateConfig(c));
  const smb = { host: 'NAS', share: 'Movies', folder: 'Live', user: 'viewer' };
  c.roots = [
    { id: 'public', remote: { protocol: 'smb', ...smb }, enabled: true },
    {
      id: 'private',
      remote: { protocol: 'smb', ...smb, host: 'nas.', folder: 'live', user: 'other' },
      enabled: true,
    },
  ];
  assert.throws(() => validateConfig(c), /must not overlap/);
});
