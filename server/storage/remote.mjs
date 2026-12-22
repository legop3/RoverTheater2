// Storage adapters (PLAN.md 2.4). Each kind of storage is one module in
// adapters/ and this is the only file that lists them. Nothing else names a
// protocol: callers ask the adapter for its settings, abilities and access.
//
// An adapter declares:
//   protocol, name, fields [{key, label, secret?, wide?}], picker ('drives',
//   'container' or a connection form by default), discovery {services:
//   [DNS-SD types], wsDiscovery?}, abilities {write (publish without
//   replacing), rename, trash}
// and, for network storage, implements:
//   validate(input) -> remote        missing(remote) -> what to choose, or null
//   open(remote, name) -> remote     draft(service or {}) -> a complete
//   connection with the usual settings   fill?(remote, storage) -> remote
//   with what the opened folder tells (such as its owner)
//   boundary(remote) -> {space, folder}   label(remote)
//   location(remote) -> shared-storage identity, or null
//   storage(remote) -> {list, stat, about, mkdir, remove, read, write}:
//     list(relative, {recursive, only: 'files'|'dirs'})  entries {Path, Name, Size, ModTime, IsDir}
//     stat(relative)  one entry, plus Device and Inode where the backend has them
//     about()         {total, free}
//     read(relative, {offset, count, signal, expected})  a byte stream
//     write(relative, source, size, signal)              creates a new file
// When it can write, library hooks take the root: publication(root) ->
// (op, params, options), and optionally info, directory, createFolder,
// renameByMove and device. Writes into an operator's library use only the
// publication operations.
import { createHash } from 'node:crypto';
import local from './adapters/local.mjs';
import host from './adapters/host.mjs';
import smb from './adapters/smb.mjs';
import nfs from './adapters/nfs.mjs';
import webdav from './adapters/webdav.mjs';
import sftp from './adapters/sftp.mjs';
import ftp from './adapters/ftp.mjs';
import { assertLibraryPath } from './paths.mjs';

export const adapters = [local, host, smb, nfs, webdav, sftp, ftp];
const network = new Map(adapters.filter((a) => a !== local).map((a) => [a.protocol, a]));

export function adapter(protocol) {
  const found = network.get(protocol);
  if (!found) throw Error('Unsupported storage protocol');
  return found;
}
// A library root or cache location: a container path, or a remote.
export const rootAdapter = (root) => root?.path ? local : adapter(root?.remote?.protocol);

export const validateRemote = (input) => adapter(input?.protocol).validate(input);
// A remote that names everything it needs (a share, an export).
export function selectedRemote(input) {
  const remote = validateRemote(input), missing = adapter(remote.protocol).missing(remote);
  if (missing) throw Error(missing);
  return remote;
}
export function remoteStorage(input, options = {}) {
  const remote = validateRemote(input);
  return adapter(remote.protocol).storage(remote, options);
}
export const remoteLabel = (remote) => adapter(remote.protocol).label(remote);
export const storageLabel = (location) => location.path ? local.label(location) : remoteLabel(location.remote);
export function remoteIdentity(remote) {
  const { password, ...identity } = validateRemote(remote);
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16);
}
export const storageBoundary = (location) => {
  if (location.path) return local.boundary(location);
  if (!location.remote) throw Error('Missing storage directory');
  return adapter(location.remote.protocol).boundary(validateRemote(location.remote));
};
// Where shared network storage lives, as scheme://host/path; null for
// storage that is never the same as another installation's.
export const storageLocation = (remote) => adapter(remote.protocol).location(remote);
export const canWrite = (root) => !!root && (!!root.path || !!network.get(root.remote?.protocol)?.abilities.write);

// Validate configured root paths as well as paths returned by enumeration.
// A root selected directly inside staging must not bypass recursive filtering.
export function assertLibraryRoot(root) {
  assertLibraryPath(storageBoundary(root).folder);
}

// What the operator page needs to offer each kind of storage.
export const adapterList = () => adapters.map((a) => ({ protocol: a.protocol, name: a.name, fields: a.fields,
  picker: a.picker || 'connection', abilities: a.abilities, ...(a.draft ? { draft: a.draft({}) } : {}) }));
// What the LAN discovery helper browses for, and which kind each answer is.
export const discoveryServices = () => ({
  services: Object.fromEntries(adapters.flatMap((a) => a.discovery.services.map((type) => [type, a.protocol]))),
  wsDiscovery: adapters.filter((a) => a.discovery.wsDiscovery).map((a) => a.protocol),
});
// A discovered service as a draft connection for the picker.
export function discoveredRemote(service) {
  const a = network.get(service.protocol);
  return a?.draft ? a.draft(service) : null;
}
// The next connection when the picker opens a folder.
export const openRemote = (remote, name) => adapter(remote.protocol).open(validateRemote(remote), name);
