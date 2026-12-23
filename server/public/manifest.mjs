import { assertLibraryItemPath } from '../storage/paths.mjs';

export function proposedPath(value) {
  const relative = assertLibraryItemPath(value).normalize('NFC');
  const parts = relative.split('/');
  if (
    Buffer.byteLength(relative) > 2000 ||
    parts.length > 64 ||
    parts.some(
      (part) =>
        Buffer.byteLength(part) > 255 ||
        part.startsWith('.') ||
        part.endsWith('.') ||
        part.trim() !== part ||
        /[<>:"|?*]/.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part),
    )
  )
    throw Error('Invalid proposed file or folder name');
  return relative;
}

export function contributionFilename(value) {
  const name = proposedPath(value);
  if (name.includes('/')) throw Error('Select a file');
  return name;
}

// The path of one file below its folder, checked against the folder's rules.
export function checkUpload({ folder, path, size }, limits) {
  const fold = (x) => x.normalize('NFC').toLowerCase();
  const destination = limits.destinations.find(
    (d) => !d.path || fold(d.path) === fold(folder) || fold(folder).startsWith(fold(d.path) + '/'),
  );
  if (!destination) throw Error('Select an available contribution destination');
  const relative = proposedPath(path);
  contributionFilename(relative.split('/').at(-1));
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    (limits.limitFileSize && size > limits.maxFileMB * 1e6)
  )
    throw Error('File exceeds the upload limit');
  return relative;
}
