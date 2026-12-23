// The settings, their defaults, and the check every saved settings pass.
import { randomUUID } from 'node:crypto';
import { modeSelection } from './theater/modes.mjs';
import { defaultUpdates } from './update.mjs';
import path from 'node:path';
import { selectedRemote, assertLibraryRoot, canWrite } from './storage/remote.mjs';
import { assertConfiguredStorageBoundaries } from './storage/boundaries.mjs';
import { mountPath } from './library/tree.mjs';
import { MOUNTS } from './storage/mounts.mjs';
import { MEDIA } from './storage/local.mjs';
export const defaultPlayback = () => ({
  youtube: true,
  prefetch: true,
});
export const defaultContributions = () => ({
  publicUrl: '',
  maxFileMB: 512,
  limitFileSize: true,
});
// p is base or inside it.
export const within = (base, p) => p === base || p.startsWith(base + '/');
export const newTheater = () => ({
  id: randomUUID(),
  name: 'Theater',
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
// The name tells installations apart; the default differs between installations.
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
// remote mounted at /media/mounts/cache.
export const defaultCache = () => ({ path: '/data/storage', maxBytes: 45e9, minFreeBytes: 1e9 });
// The cache as the storage code uses it: one location with a fixed ID.
export const cacheLocation = (c) => ({ id: 'cache', enabled: true, ...c.cache });
export const defaultConfig = () => ({
  cache: defaultCache(),
  playback: defaultPlayback(),
  contributions: defaultContributions(),
  network: defaultNetwork(),
  // The home MRR instance: this installation's household, where all its theaters are.
  mrrUrl: '',
  roots: [],
  // The tree folder MRR replays are saved in (PLAN.md 1.6), or null: none.
  replayFolder: null,
  // A fresh installation is headless until a theater is added.
  theaters: [],
  scanSeconds: 60,
  updates: defaultUpdates(),
});
function str(v, n) {
  if (typeof v !== 'string') throw Error('Invalid ' + n);
  return v.trim();
}
function bool(v) {
  if (typeof v !== 'boolean') throw Error('Expected boolean');
  return v;
}
function num(v, min, max) {
  if (!Number.isInteger(v) || v < min || v > max)
    throw Error('Expected integer ' + min + '–' + max);
  return v;
}
// IDs name folders and database rows.
function id(v) {
  if (typeof v !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(v)) throw Error('Invalid ID');
  return v;
}
function webUrl(v, n) {
  const s = str(v, n);
  if (s && !['http:', 'https:'].includes(new URL(s).protocol))
    throw Error('The ' + n + ' must be HTTP(S)');
  return s;
}
// A normalized copy, with defaults for missing fields.
export function validateConfig(c) {
  if (!Array.isArray(c?.roots) || !Array.isArray(c.theaters)) throw Error('Invalid configuration');
  // A library is a remote folder or host folder that the mount helper mounts
  // at /media/mounts/<id>, its path here. A plain path under /media is a
  // folder in the container, which only tests and labs attach.
  const roots = c.roots.map((r) => {
    const mount = mountPath(r.mount);
    if (r.remote)
      return {
        id: id(r.id),
        remote: selectedRemote(r.remote),
        path: MOUNTS + '/' + id(r.id),
        mount,
        enabled: bool(r.enabled),
      };
    const p = str(r.path, 'storage path');
    if (
      !path.isAbsolute(p) ||
      !within(MEDIA, path.resolve(p)) ||
      within(MOUNTS, path.resolve(p)) ||
      within(path.resolve(p), MOUNTS)
    )
      throw Error('Mount storage under /media');
    return { id: id(r.id), path: path.resolve(p), mount, enabled: bool(r.enabled) };
  });
  // The cache's mount folder is /media/mounts/cache.
  if (roots.some((r) => r.id === 'cache')) throw Error('Invalid ID');
  for (const root of roots) assertLibraryRoot(root);
  const mrrUrl = webUrl(c.mrrUrl ?? '', 'MRR URL');
  const theaters = c.theaters.map((t) => {
    const name = str(t.name, 'name');
    if (!name.trim()) throw Error('Name each theater');
    const externalRequests = t.externalRequests ?? 'ask';
    if (!['ask', 'allow', 'disabled'].includes(externalRequests))
      throw Error('Invalid external request policy');
    return {
      id: id(t.id),
      name,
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
  const n = c.network ?? defaultNetwork();
  const publicAddress = str(n.publicAddress, 'public address');
  const address = publicAddress.match(/^[a-zA-Z0-9.-]+(?::(\d{1,5}))?$/);
  if (publicAddress && (!address || (address[1] && (+address[1] < 1 || +address[1] > 65535))))
    throw Error('Public address must be a hostname or IPv4 address, with an optional :port');
  const k = c.cache ?? defaultCache();
  const limits = {
    maxBytes: num(k.maxBytes, 1e6, Number.MAX_SAFE_INTEGER),
    minFreeBytes: num(k.minFreeBytes, 0, Number.MAX_SAFE_INTEGER),
  };
  let cache;
  if (k.remote) {
    cache = { remote: selectedRemote(k.remote), path: MOUNTS + '/cache', ...limits };
    if (!canWrite(cache))
      throw Error('The cache needs storage this theater can write: SMB, NFS or a folder');
  } else {
    const p = path.resolve(str(k.path, 'cache path'));
    if (p !== '/data/storage' && (!within(MEDIA, p) || within(p, MOUNTS) || within(MOUNTS, p)))
      throw Error('The cache location must be /data/storage or a separate mount below /media');
    cache = { path: p, ...limits };
  }
  assertConfiguredStorageBoundaries(roots, cacheLocation({ cache }));
  const network = {
    enabled: bool(n.enabled),
    name:
      str(n.name, 'installation name') ||
      (() => {
        throw Error('Name this installation');
      })(),
    uploadKbps: num(n.uploadKbps, 64, 1000000),
    replicas: num(n.replicas, 1, 8),
    publicAddress,
  };
  const p = c.playback ?? defaultPlayback(),
    u = c.contributions ?? defaultContributions();
  const playback = {
    youtube: bool(p.youtube),
    prefetch: bool(p.prefetch),
  };
  const contributions = {
    publicUrl: webUrl(u.publicUrl, 'public page URL'),
    maxFileMB: num(u.maxFileMB, 1, 20000),
    limitFileSize: bool(u.limitFileSize ?? true),
  };
  if (contributions.publicUrl) {
    const url = new URL(contributions.publicUrl);
    if (url.pathname !== '/' || url.search || url.hash)
      throw Error('Public page URL must be an origin (no path, query or fragment)');
  }
  return {
    cache,
    playback,
    contributions,
    network,
    mrrUrl,
    roots,
    replayFolder: c.replayFolder == null ? null : mountPath(c.replayFolder),
    theaters,
    scanSeconds: num(c.scanSeconds, 10, 3600),
    updates: {
      daily: bool((c.updates ?? defaultUpdates()).daily),
      hour: num((c.updates ?? defaultUpdates()).hour, 0, 23),
    },
  };
}
