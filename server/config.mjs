import { modeSelection } from './theater/modes.mjs';
import { defaultUpdates } from './update.mjs';
// Defines the persisted configuration schema, migration defaults and validation. Every saved configuration passes through this module, so the UI is not the security boundary.

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { validateRemote } from './storage/remote.mjs';
import { assertLibraryRoot, supportsLibraryWrites } from './storage/paths.mjs';
import { assertConfiguredStorageBoundaries } from './storage/boundaries.mjs';
import { mountPath, validateFolders, contributionFolders, replayFolder, backingRoot } from './library/tree.mjs';
// Playback capabilities are independent of storage networking.
export const defaultPlayback = () => ({
  youtube: true,
  prefetch: true,
});
// Public upload limits are configurable; the upload server still reserves physical disk space.
export const defaultContributions = () => ({
  publicUrl: '',
  maxFileMB: 512,
  limitFileSize: true,
});
// Path-boundary comparison that does not mistake a similarly prefixed sibling for a child directory.
export const within = (base, p) => p === base || p.startsWith(base + '/');
// Generate a new stable theater identity; physical playback must be explicitly enabled.
export const newTheater = () => ({
  id: randomUUID(),
  name: 'Theater',
  enabled: false,
  autoplay: true,
  autoplayModes: modeSelection(),
  requestModes: modeSelection(),
  autoplayAudio: false,
  externalRequests: 'ask',
  screenName: '',
  screen: 0,
  fullscreen: true,
  audioDevice: '',
  volume: 100,
});
// Defaults for the shared storage installation, upload cap, target copies and first repository.
// The name is how other installations and the status page tell this one apart;
// the default is distinct so two fresh installations do not collide.
export const defaultNetwork = () => ({
  enabled: false,
  name: 'Installation ' + randomUUID().slice(0, 4).toUpperCase(),
  uploadKbps: 2000,
  replicas: 2,
  // Where installations on other LANs dial this one: host or host:port, the
  // router forwarding that port to 4001 here. Empty: LAN only.
  publicAddress: '',
});
// The one cache location (PLAN.md 1.4 Sharing item 2): a local path or a
// remote, with an allocation and a free-space reserve.
export const defaultCache = () => ({ path: '/data/storage', maxBytes: 45e9, minFreeBytes: 1e9 });
// The cache as the storage code uses it: one location with a fixed ID.
export const cacheLocation = (c) => ({ id: 'cache', enabled: true, ...c.cache });
// All managed media shares a location budget.
export const defaultConfig = () => ({
  cache: defaultCache(),
  playback: defaultPlayback(),
  contributions: defaultContributions(),
  network: defaultNetwork(),
  // The home MRR instance: this installation's household, where all its theaters are.
  mrrUrl: '',
  folders: [],
  roots: [{ id: randomUUID(), path: '/media', mount: '', enabled: true, writable: false }],
  theaters: [newTheater()],
  scanSeconds: 60,
  updates: defaultUpdates(),
});
// Normalize bounded string fields; reject non-string input.
function str(v, n, max = 500) {
  if (typeof v !== 'string' || v.length > max) throw Error('Invalid ' + n);
  return v.trim();
}
function bool(v) {
  if (typeof v !== 'boolean') throw Error('Expected boolean');
  return v;
}
// Require bounded integers, not coerced numbers or fractions.
function num(v, min, max) {
  if (!Number.isInteger(v) || v < min || v > max)
    throw Error('Expected integer ' + min + '–' + max);
  return v;
}
// Restrict persisted IDs to predictable characters before using them as identifiers.
function id(v) {
  if (typeof v !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(v)) throw Error('Invalid ID');
  return v;
}
// A configured remote names one share, export or bucket.
function selectedRemote(input) {
  const remote = validateRemote(input);
  if ((remote.protocol==='s3'&&!remote.bucket)||(remote.protocol==='smb'&&!remote.share)||(remote.protocol==='nfs'&&!remote.export))
    throw Error('Select a share, export or bucket');
  return remote;
}
// Return a normalized copy with defaults for missing fields.
export function validateConfig(c) {
  if (
    !c ||
    !Array.isArray(c.roots) ||
    !Array.isArray(c.theaters) ||
    c.roots.length > 64 ||
    c.theaters.length > 32
  )
    throw Error('Invalid configuration');
  // A library is a folder mounted under /media or a remote folder.
  const roots = c.roots.map((r) => {
    const writable = bool(r.writable ?? false);
    const mount = mountPath(r.mount);
    if (writable && !supportsLibraryWrites(r)) throw Error('This library does not support safe writes');
    if (r.remote) return { id: id(r.id), remote: selectedRemote(r.remote), mount, writable, enabled: bool(r.enabled) };
    const p = str(r.path, 'storage path', 1000);
    if (!path.isAbsolute(p) || !within('/media', path.resolve(p)))
      throw Error('Mount storage under /media');
    return { id: id(r.id), path: path.resolve(p), mount, writable, enabled: bool(r.enabled) };
  });
  for (const root of roots) assertLibraryRoot(root);
  // Validate individual player identity, display preferences.
  const mrrUrl = str(c.mrrUrl ?? '', 'MRR URL', 1000);
  if (mrrUrl) {
    const u = new URL(mrrUrl);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password)
      throw Error('MRR URL must be HTTP(S) without credentials');
  }
  const theaters = c.theaters.map((t) => {
    const name = str(t.name, 'name', 80);
    if (!name.trim()) throw Error('Name each theater');
    const externalRequests = t.externalRequests ?? 'ask';
    if (!['ask', 'allow', 'disabled'].includes(externalRequests))
      throw Error('Invalid external request policy');
    return {
      id: id(t.id),
      name,
      enabled: bool(t.enabled),
      autoplay: bool(t.autoplay),
      autoplayModes: modeSelection(t.autoplayModes),
      requestModes: modeSelection(t.requestModes),
      autoplayAudio: bool(t.autoplayAudio ?? false),
      externalRequests,
      screenName: str(t.screenName, 'output name'),
      screen: num(t.screen, 0, 32),
      fullscreen: bool(t.fullscreen),
      audioDevice: str(t.audioDevice, 'audio device'),
      volume: num(t.volume, 0, 100),
    };
  });
  for (const a of [roots, theaters])
    if (new Set(a.map((x) => x.id)).size !== a.length) throw Error('Duplicate IDs');
  // Same names are allowed; each theater has a stable address.
  const n = c.network ?? defaultNetwork();
  const publicAddress = str(n.publicAddress, 'public address', 260);
  const address = publicAddress.match(/^[a-zA-Z0-9.-]+(?::(\d{1,5}))?$/);
  if (publicAddress && (!address || address[1] && (+address[1] < 1 || +address[1] > 65535)))
    throw Error('Public address must be a hostname or IPv4 address, with an optional :port');
  const k = c.cache ?? defaultCache();
  if (!k || typeof k !== 'object' || Array.isArray(k)) throw Error('Invalid cache location');
  const limits = { maxBytes: num(k.maxBytes, 1e6, Number.MAX_SAFE_INTEGER),
    minFreeBytes: num(k.minFreeBytes, 0, Number.MAX_SAFE_INTEGER) };
  let cache;
  if (k.remote) cache = { remote: selectedRemote(k.remote), ...limits };
  else {
    const p = path.resolve(str(k.path, 'cache path', 1000));
    if (p !== '/data/storage' && (!within('/media', p) || p === '/media'))
      throw Error('The cache location must be /data/storage or a separate mount below /media');
    cache = { path: p, ...limits };
  }
  assertConfiguredStorageBoundaries(roots, cacheLocation({ cache }));
  const network = {
    enabled: bool(n.enabled),
    name: str(n.name, 'installation name', 80) || (() => { throw Error('Name this installation'); })(),
    uploadKbps: num(n.uploadKbps, 64, 1000000),
    replicas: num(n.replicas, 1, 8),
    publicAddress,
  };
  // Validate playback URLs, sharing/trust switches and public contribution limits.
  const p = c.playback ?? defaultPlayback(),
    u = c.contributions ?? defaultContributions();
  function webUrl(v, max = 2000) {
    const s = str(v, 'URL', max);
    if (!s) return '';
    const a = new URL(s);
    if (!['http:', 'https:'].includes(a.protocol) || a.username || a.password)
      throw Error('HTTP(S) URL without credentials required');
    return s;
  }
  const playback = {
    youtube: bool(p.youtube),
    prefetch: bool(p.prefetch),
  };
  const contributions = {
    publicUrl: webUrl(u.publicUrl),
    maxFileMB: num(u.maxFileMB, 1, 20000),
    limitFileSize: bool(u.limitFileSize ?? true),
  };
  if (contributions.publicUrl) {
    const url = new URL(contributions.publicUrl);
    if (url.pathname !== '/' || url.search || url.hash)
      throw Error('Public page URL must be an origin (no path, query or fragment)');
  }
  // Folders that receive new files need exactly one writable library behind them.
  const folders = validateFolders(c.folders);
  for (const folder of [...contributionFolders(folders).map((f) => f.path), replayFolder(folders)])
    if (folder !== null) backingRoot(roots, folder);
  return {
    cache,
    playback,
    contributions,
    network,
    mrrUrl,
    folders,
    roots,
    theaters,
    scanSeconds: num(c.scanSeconds, 10, 3600),
    updates: { daily: bool((c.updates ?? defaultUpdates()).daily), hour: num((c.updates ?? defaultUpdates()).hour, 0, 23) },
  };
}
