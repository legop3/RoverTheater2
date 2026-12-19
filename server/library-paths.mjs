// Reserve application-owned directories at every level of an attached library.
// Case-insensitive matching also excludes aliases on case-insensitive shares.
export function reservedLibraryPath(value) {
  return typeof value === 'string' &&
    value.split(/[\\/]/).some(part => part.toLowerCase().startsWith('.rovertheater2-'));
}

export function assertLibraryPath(value) {
  if (reservedLibraryPath(value)) throw Error('Application storage is not an attached library');
  return value;
}

// Adapter listings and persisted source keys must identify exactly one item.
// Normalizing an ambiguous key could open a different file than was indexed.
export function assertLibraryItemPath(value) {
  if (typeof value !== 'string' || /[\\\x00-\x1f\x7f]/.test(value) ||
      value.split('/').some(part => !part || part === '.' || part === '..')) {
    throw Error('Invalid relative library path');
  }
  return assertLibraryPath(value);
}

// Validate configured root paths as well as paths returned by enumeration.
// A root selected directly inside staging must not bypass recursive filtering.
export function assertLibraryRoot(root) {
  if (root.path) assertLibraryPath(root.path);
  const remote = root.remote || root.smb;
  if (!remote) return;
  for (const part of [remote.folder, remote.share, remote.export, remote.bucket]) {
    assertLibraryPath(part);
  }
  if (remote.protocol === 'webdav') {
    assertLibraryPath(decodeURIComponent(new URL(remote.url).pathname));
  }
}

export function supportsLibraryWrites(root) {
  return !!root && (!root.type || root.type === 'local' ||
    root.type === 'smb' ||
    (root.type === 'remote' && ['host', 'nfs', 'smb'].includes(root.remote?.protocol)));
}
