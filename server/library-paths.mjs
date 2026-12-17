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
