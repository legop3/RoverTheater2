// Autoplay: a uniformly random file from the whole merged catalog, never a
// stream file. Repeats are allowed. A source that just failed is skipped for a minute; explicit requests
// never consult this.
import { catalogEntries, descriptor, sourceKey } from '../library/catalog.mjs';
import { isStreamName } from '../storage/paths.mjs';

export const isAudioFile = (name) => /\.(mp3|flac|wav|ogg|opus|m4a|aac)$/i.test(name || '');

export function randomPick(library, { audio = true, failed = new Map(), random = Math.random } = {}) {
  const playable = [];
  for (const entry of catalogEntries(library)) {
    if (isStreamName(entry.name) || (!audio && isAudioFile(entry.name))) continue;
    const source = entry.sources.find((s) => !failed.has(sourceKey(s)));
    if (source) playable.push(source);
  }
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
    if (item && !item.row) this.failed.set(item.autoplaySource || sourceKey(item), Date.now() + 60000);
  }
}
