// Storage adapters (PLAN.md 2.4). Each kind of storage is one module in
// adapters/ and this is the only file that lists them. Nothing else names a
// protocol: callers ask the adapter for its settings and how to mount it.
//
// Every library and the cache location is a folder in the container: a
// container folder, or /media/mounts/<id>, where the mount helper mounts a
// remote location (server/mounts.py). An adapter declares:
//   protocol, name, fields [{key, label, secret?, wide?}], picker ('drives'
//   or a connection form by default), discovery {services:
//   [DNS-SD types], wsDiscovery?}, writable (publish without replacing)
// and, for a remote location, implements:
//   validate(input) -> remote        missing(remote) -> what to choose, or null
//   open(remote, name) -> remote     draft(service or {}) -> a complete
//   connection with the usual settings
//   boundary(remote) -> {space, folder}   label(remote)
//   location(remote) -> shared-storage identity, or null
//   list(remote)(relative) -> [{Name, IsDir}], folders for the picker
//   mount(remote) -> what the mount helper mounts
import host from './adapters/host.mjs';
import smb from './adapters/smb.mjs';
import nfs from './adapters/nfs.mjs';
import webdav from './adapters/webdav.mjs';
import sftp from './adapters/sftp.mjs';
import ftp from './adapters/ftp.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertLibraryPath, reservedLibraryPath } from './paths.mjs';

export const adapters = [host, smb, nfs, webdav, sftp, ftp];
const network = new Map(adapters.map((a) => [a.protocol, a]));

export function adapter(protocol) {
  const found = network.get(protocol);
  if (!found) throw Error('Unsupported storage protocol');
  return found;
}

export const validateRemote = (input) => adapter(input?.protocol).validate(input);
// A remote that names everything it needs (a share, an export).
export function selectedRemote(input) {
  const remote = validateRemote(input),
    missing = adapter(remote.protocol).missing(remote);
  if (missing) throw Error(missing);
  return remote;
}
// Folders for the picker, before anything is mounted.
export const remoteList = (input, relative, options) => {
  const remote = validateRemote(input);
  return adapter(remote.protocol).list(remote, options)(relative);
};
export const remoteLabel = (remote) => adapter(remote.protocol).label(remote);
export const storageLabel = (location) =>
  location.remote ? remoteLabel(location.remote) : location.path;
export const storageBoundary = (location) => {
  if (location.remote)
    return adapter(location.remote.protocol).boundary(validateRemote(location.remote));
  if (!location.path) throw Error('Missing storage directory');
  return { space: 'container', folder: path.posix.resolve(location.path) };
};
// Where shared network storage lives, as scheme://host/path; null for
// storage that is never the same as another installation's.
export const storageLocation = (remote) => adapter(remote.protocol).location(remote);
export const canWrite = (root) =>
  !!root && (root.remote ? !!network.get(root.remote.protocol)?.writable : !!root.path);

// Validate configured root paths as well as paths returned by enumeration.
export function assertLibraryRoot(root) {
  assertLibraryPath(storageBoundary(root).folder);
}

// What the operator page needs to offer each kind of storage.
export const adapterList = () =>
  adapters.map((a) => ({
    protocol: a.protocol,
    name: a.name,
    fields: a.fields,
    picker: a.picker || 'connection',
    writable: a.writable,
    ...(a.draft ? { draft: a.draft({}) } : {}),
  }));
// What the LAN discovery helper browses for, and which kind each answer is.
export const discoveryServices = () => ({
  services: Object.fromEntries(
    adapters.flatMap((a) => a.discovery.services.map((type) => [type, a.protocol])),
  ),
  wsDiscovery: adapters.filter((a) => a.discovery.wsDiscovery).map((a) => a.protocol),
});
// A discovered service as a draft connection for the picker.
export function discoveredRemote(service) {
  const a = network.get(service.protocol);
  return a?.draft ? a.draft(service) : null;
}
// The next connection when the picker opens a folder.
export const openRemote = (remote, name) =>
  adapter(remote.protocol).open(validateRemote(remote), name);

// The network storage picker: LAN discovery answers and folder listings,
// before anything is mounted.
// Read the LAN discovery sidecar's recent results rather than scanning the entire subnet.
export async function discover(file = '/run/rt-discovery/servers.json') {
  try {
    const d = JSON.parse(await fs.readFile(file, 'utf8'));
    if (Date.now() - d.updated > 120000)
      throw Error('LAN discovery service has not updated recently');
    // Each answer as a draft connection of the adapter that browses for it.
    const servers = d.servers
      .map((x) => ({ ...x, remote: discoveredRemote(x) }))
      .filter((x) => x.remote);
    return { ...d, servers };
  } catch (e) {
    return { servers: [], error: e.message };
  }
}
// Directories for the interactive storage picker, each with the connection
// that opens it, and what still has to be chosen here.
export async function browse(input, options) {
  const s = validateRemote(input);
  assertLibraryRoot({ remote: s });
  const rows = await remoteList(s, '', options);
  if (!Array.isArray(rows)) throw Error('Invalid storage listing');
  const items = rows
    .filter((x) => x.IsDir && typeof x.Name === 'string' && !reservedLibraryPath(x.Name))
    .map((x) => ({ name: x.Name, remote: openRemote(s, x.Name) }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 2000);
  return { remote: s, items, missing: adapter(s.protocol).missing(s) };
}
