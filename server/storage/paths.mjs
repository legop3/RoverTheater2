// Files the library indexes: audio, video and .m3u stream files.
const MEDIA = new Set('mp4 mkv webm avi mov m4v mpg mpeg ts flv wmv ogv mp3 flac wav ogg opus m4a aac m3u'.split(' '));
export const isMediaName = (name) => MEDIA.has(String(name).split('.').at(-1).toLowerCase()) && String(name).includes('.');
export const isStreamName = (name) => /\.m3u$/i.test(name || '');
export const mediaStem = (name) => isMediaName(name) ? String(name).replace(/\.[^.]+$/, '') : String(name);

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
  const remote = root.remote;
  if (!remote) return;
  for (const part of [remote.folder, remote.share, remote.export, remote.bucket]) {
    assertLibraryPath(part);
  }
  if (remote.protocol === 'webdav') {
    assertLibraryPath(decodeURIComponent(new URL(remote.url).pathname));
  }
}

export function supportsLibraryWrites(root) {
  return !!root && (!!root.path || ['host', 'nfs', 'smb'].includes(root.remote?.protocol));
}
