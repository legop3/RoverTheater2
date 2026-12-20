import path from 'node:path';
import { assertLibraryItemPath } from '../storage/paths.mjs';

const extensions = new Set('mp4 mkv webm avi mov m4v mpg mpeg ts flv wmv ogv mp3 flac wav ogg opus m4a aac'.split(' '));

export function proposedPath(value) {
  const relative = assertLibraryItemPath(value).normalize('NFC');
  const parts = relative.split('/');
  if (Buffer.byteLength(relative) > 2000 || parts.length > 64 || parts.some(part =>
    Buffer.byteLength(part) > 255 || part.startsWith('.') || part.endsWith('.') ||
    part.trim() !== part || /[<>:"|?*]/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)))
    throw Error('Invalid proposed file or folder name');
  return relative;
}

export function contributionFilename(value) {
  const name = proposedPath(value);
  if (name.includes('/') || !extensions.has(path.extname(name).slice(1).toLowerCase()))
    throw Error('Select a supported audio or video file');
  return name;
}

export function submissionManifest(input, config) {
  if (!Array.isArray(input?.files) || !input.files.length || input.files.length > 1000)
    throw Error('A batch must contain between 1 and 1000 files');
  const destination = config.destinations.find(d => d.path === input?.destination);
  if (!destination) throw Error('Select an available contribution destination');
  const paths = new Map();
  let total = 0;
  const files = input.files.map(file => {
    const relative = proposedPath(file?.path);
    const parts = relative.split('/');
    contributionFilename(parts.at(-1));
    if (!destination.subfolders && parts.length > 1) throw Error('Folder proposals are disabled');
    let prefix = '';
    for (const [index, component] of parts.entries()) {
      prefix = prefix ? prefix + '/' + component : component;
      const key = prefix.toLowerCase();
      const folder = index < parts.length - 1;
      const previous = paths.get(key);
      if (previous && (!folder || !previous.folder || previous.path !== prefix))
        throw Error('Two proposed paths conflict');
      paths.set(key, { folder, path: prefix });
    }
    if (!Number.isSafeInteger(file.size) || file.size <= 0 ||
        (config.limitFileSize && file.size > config.maxFileMB * 1e6)) throw Error('Invalid file size');
    total += file.size;
    if (!Number.isSafeInteger(total) || (config.limitBatchSize && total > config.maxBatchMB * 1e6))
      throw Error('Batch exceeds the upload limit');
    return { path: relative, size: file.size };
  });
  return { destination: input.destination, files, total };
}
