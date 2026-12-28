// Autoplay: a uniformly random file from the whole merged catalog, never a
// stream file. Repeats are allowed. A title that just failed (every source
// tried) is skipped for a minute; explicit requests never consult this.
import { catalogEntries, descriptor, entryKey } from '../library/catalog/entries.mjs';
import { isStreamName } from '../storage/paths.mjs';

export const isAudioFile = (name) => /\.(mp3|flac|wav|ogg|opus|m4a|aac)$/i.test(name || '');

export function randomPick(
  library,
  { audio = true, failed = new Map(), random = Math.random } = {},
) {
  const playable = catalogEntries(library).filter(
    (entry) =>
      !isStreamName(entry.name) &&
      (audio || !isAudioFile(entry.name)) &&
      !failed.has(entryKey(entry)),
  );
  if (!playable.length) return null;
  return descriptor(playable[Math.floor(random() * playable.length)]);
}

export class Autoplay {
  failed = new Map();
  pick(library, audio) {
    const now = Date.now();
    for (const [key, until] of this.failed) if (until <= now) this.failed.delete(key);
    return randomPick(library, { audio, failed: this.failed });
  }
  // Only automatic choices are deferred, never a viewer's request.
  defer(item) {
    if (item && !item.row) this.failed.set(entryKey(item), Date.now() + 60000);
  }
}
