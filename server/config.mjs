import { modeSelection } from './access-modes.mjs';
// Defines the persisted configuration schema, migration defaults and validation. Every saved configuration passes through this module, so the UI is not the security boundary.

import { proposedPath } from './submission-manifest.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { validateShare } from './nas.mjs';
import { validateRemote } from './remote-storage.mjs';
import { assertLibraryRoot, supportsLibraryWrites } from './library-paths.mjs';
import { assertConfiguredStorageBoundaries } from './storage-boundaries.mjs';
import { mountPath } from './library/tree.mjs';
const defaultStreams = JSON.parse(
  readFileSync(new URL('./default-streams.json', import.meta.url), 'utf8'),
);
// Playback capabilities and stream trust are independent of storage networking.
export const defaultPlayback = () => ({
  youtube: true,
  directUrls: false,
  prefetch: true,
  shareStreams: true,
  trustPeerStreams: false,
  streams: structuredClone(defaultStreams),
});
// Public upload limits are configurable; the upload server still reserves physical disk space.
export const defaultContributions = () => ({
  enabled: false,
  publicUrl: '',
  publicDownloads: false,
  maxFileMB: 512,
  limitFileSize: true,
  destinationRoot: '',
  destinations: [''],
  allowFolders: true,
  limitBatchSize: true,
  maxBatchMB: 5000,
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
  mrrUrl: '',
  prefix: '!',
  requirePrefix: false,
  screenName: '',
  screen: 0,
  fullscreen: true,
  audioDevice: '',
  volume: 100,
});
// Defaults for the shared storage installation, upload cap, target copies and first repository.
export const defaultNetwork = () => ({
  enabled: false,
  name: 'RoverTheater',
  uploadKbps: 2000,
  replicas: 2,
  relay: true,
  autoMapping: true,
  publicHost: '',
  shareOriginals: true,
});
export const defaultStorage = () => [
  { id: 'default', slot: 0, path: '/data/storage', enabled: true, maxBytes: 45e9, minFreeBytes: 1e9 },
];
// All managed media shares a location budget.
export const defaultConfig = () => ({
  storage: defaultStorage(),
  playback: defaultPlayback(),
  contributions: defaultContributions(),
  replays: { enabled: false, destinationRoot: '' },
  network: defaultNetwork(),
  roots: [{ id: randomUUID(), path: '/media', mount: '', enabled: true, writable: false }],
  theaters: [newTheater()],
  scanSeconds: 60,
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
// Return a normalized copy, applying missing-field defaults for existing installations.
export function validateConfig(c) {
  if (
    !c ||
    !Array.isArray(c.roots) ||
    !Array.isArray(c.theaters) ||
    c.roots.length > 64 ||
    c.theaters.length > 32
  )
    throw Error('Invalid configuration');
  // Allow only mounted local roots under /media or validated native SMB sources.
  const roots = c.roots.map((r) => {
    const visibility = r.publicCatalog === undefined ? {} : { publicCatalog: bool(r.publicCatalog) };
    const writable = bool(r.writable ?? false);
    const mount = mountPath(r.mount);
    if (writable && !supportsLibraryWrites(r)) throw Error('This library does not support safe writes');
    if (r.type === 'remote') {
      const remote = validateRemote(r.remote || {});
      if (remote.protocol === 's3' && !remote.bucket) throw Error('Select an S3 bucket');
      if (remote.protocol === 'nfs' && !remote.export) throw Error('Select an NFS export');
      return { ...visibility, id: id(r.id), type: 'remote', remote, mount, writable, enabled: bool(r.enabled),
        shareOriginals: bool(r.shareOriginals ?? (remote.protocol!=='host')) };
    }
    if (r.type === 'smb') {
      const smb = validateShare(r.smb || {});
      if (!smb.share) throw Error('Select an SMB share');
      return {
        ...visibility,
        id: id(r.id),
        type: 'smb',
        smb,
        mount,
        writable,
        enabled: bool(r.enabled),
        shareOriginals: bool(r.shareOriginals ?? true),
      };
    }
    if (r.type && r.type !== 'local') throw Error('Unsupported media source type');
    const p = str(r.path, 'storage path', 1000);
    if (!path.isAbsolute(p) || !within('/media', path.resolve(p)))
      throw Error('Mount storage under /media');
    return {
      ...visibility,
      id: id(r.id),
      path: path.resolve(p),
      mount,
      writable,
      enabled: bool(r.enabled),
      ...(r.shareOriginals === undefined ? {} : { shareOriginals: bool(r.shareOriginals) }),
    };
  });
  for (const root of roots) assertLibraryRoot(root);
  // Validate individual player identity, display preferences.
  const theaters = c.theaters.map((t) => {
    const mrrUrl = str(t.mrrUrl, 'MRR URL', 1000);
    if (mrrUrl) {
      const u = new URL(mrrUrl);
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password)
        throw Error('MRR URL must be HTTP(S) without credentials');
    }
    const name = str(t.name, 'name', 80),
      prefix = str(t.prefix, 'prefix', 40);
    if (!name || !prefix || /\s/.test(prefix))
      throw Error('Name and whitespace-free command prefix required');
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
      mrrUrl,
      prefix,
      requirePrefix: bool(t.requirePrefix ?? false),
      screenName: str(t.screenName, 'output name'),
      screen: num(t.screen, 0, 32),
      fullscreen: bool(t.fullscreen),
      audioDevice: str(t.audioDevice, 'audio device'),
      volume: num(t.volume, 0, 100),
    };
  });
  for (const a of [roots, theaters])
    if (new Set(a.map((x) => x.id)).size !== a.length) throw Error('Duplicate IDs');
  // Prefix collisions are resolved by the theater directory, not rejected.
  // Same names and prefixes are allowed; each theater has a stable address.
  const n = c.network ?? defaultNetwork();
  const publicHost = str(n.publicHost, 'public host', 253);
  if (publicHost && !/^[a-zA-Z0-9.-]+$/.test(publicHost))
    throw Error('Public address must be a hostname or IPv4 address');
  const locations = c.storage ?? defaultStorage();
  if (!Array.isArray(locations) || !locations.length || locations.length > 8)
    throw Error('Configure 1–8 writable storage locations');
  const storage = locations.map((s) => {
    const common = { id:id(s.id), slot:num(s.slot,0,7), enabled:bool(s.enabled),
      maxBytes:num(s.maxBytes,1e6,Number.MAX_SAFE_INTEGER), minFreeBytes:num(s.minFreeBytes,0,Number.MAX_SAFE_INTEGER) };
    if (s.type === 'remote') {
      const remote=validateRemote(s.remote||{});
      if ((remote.protocol==='s3'&&!remote.bucket)||(remote.protocol==='smb'&&!remote.share)||(remote.protocol==='nfs'&&!remote.export)) throw Error('Select a share, export or bucket');
      return {...common,type:'remote',remote};
    }
    if(s.type&&s.type!=='local')throw Error('Unsupported writable location');
    const p = path.resolve(str(s.path, 'replica path', 1000));
    if (p !== '/data/storage' && (!within('/media', p) || p === '/media'))
      throw Error('Replica locations must be /data/storage or separate mounts below /media');
    return {...common,path:p};
  });
  for (const key of ['id', 'slot'])
    if (new Set(storage.map((s) => s[key])).size !== storage.length)
      throw Error('Duplicate storage ' + key);
  if (!storage.some((s) => s.enabled)) throw Error('Enable at least one writable location');
  assertConfiguredStorageBoundaries(roots,storage);
  const network = {
    enabled: bool(n.enabled),
    name: str(n.name, 'installation name', 80),
    uploadKbps: num(n.uploadKbps, 64, 1000000),
    replicas: num(n.replicas, 1, 8),
    relay: bool(n.relay),
    autoMapping: bool(n.autoMapping ?? true),
    publicHost,
    shareOriginals: bool(n.shareOriginals),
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
  if (!Array.isArray(p.streams) || p.streams.length > 200) throw Error('Invalid stream aliases');
  const streams = p.streams.map((s) => {
    const name = str(s.name, 'stream name', 100),
      url = webUrl(s.url);
    if (!name || !url) throw Error('Stream name and URL required');
    return { name, url };
  });
  if (new Set(streams.map((s) => s.name.toLowerCase())).size !== streams.length)
    throw Error('Duplicate stream names');
  const playback = {
    youtube: bool(p.youtube),
    directUrls: bool(p.directUrls),
    prefetch: bool(p.prefetch),
    shareStreams: bool(p.shareStreams ?? true),
    trustPeerStreams: bool(p.trustPeerStreams ?? false),
    streams,
  };
  const destinations = u.destinations ?? [''];
  if (!Array.isArray(destinations) || !destinations.length || destinations.length > 128)
    throw Error('Select between 1 and 128 contribution destinations');
  const folders = destinations.map(folder => folder === '' ? '' : proposedPath(folder));
  if (new Set(folders.map(folder => folder.toLowerCase())).size !== folders.length)
    throw Error('Duplicate contribution destination');
  const contributions = {
    enabled: bool(u.enabled),
    destinations: folders,
    allowFolders: bool(u.allowFolders ?? true),
    limitBatchSize: bool(u.limitBatchSize ?? true),
    maxBatchMB: num(u.maxBatchMB ?? 5000, 1, 1000000),
    publicUrl: webUrl(u.publicUrl),
    publicDownloads: bool(u.publicDownloads ?? false),
    maxFileMB: num(u.maxFileMB, 1, 20000),
    limitFileSize: bool(u.limitFileSize ?? true),
    destinationRoot: u.destinationRoot ? id(u.destinationRoot) : '',
  };
  const destination=roots.find(r=>r.id===contributions.destinationRoot);
  if(destination&&!supportsLibraryWrites(destination))
    throw Error('Selected media folder does not support safe contribution publication');
  if (destination && !destination.writable) throw Error('Select a writable contribution library');
  // Preserve a removed/disabled destination selection: approval must
  // fail rather than silently store the upload in a different location.
  if (contributions.publicUrl) {
    const url = new URL(contributions.publicUrl);
    if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash)
      throw Error('Public contribution URL must be an HTTPS origin (no path, query or fragment)');
  }
  const replays = {
    enabled: bool(c.replays?.enabled ?? false),
    destinationRoot: c.replays?.destinationRoot ? id(c.replays.destinationRoot) : '',
  };
  const captureRoot = roots.find(r => r.id === replays.destinationRoot);
  if (replays.enabled && (!captureRoot?.writable || !captureRoot.enabled ||
      !supportsLibraryWrites(captureRoot)))
    throw Error('Enable writes on a supported library for replay capture');
  return {
    storage,
    playback,
    contributions,
    replays,
    network,
    roots,
    theaters,
    scanSeconds: num(c.scanSeconds, 10, 3600),
  };
}
