// Turns chat text into media descriptors and later resolves those descriptors to playable sources. Searching is intentionally separate from downloading.

// Resolve user-facing names to immutable descriptors without downloading.
// The only trusted paths are indexed local files, configured streams, and CIDs.
import {createHash} from 'node:crypto';
import {sourceId} from './media-catalog.mjs';
import { searchCatalog } from './library/catalog.mjs';
import { resolveGroupYoutube, youtubeVideoUrl } from './group-media.mjs';
// One search across every library source and configured stream. An exact title
// beats a fuzzy match from any source.
export function searchMedia(q, library, c, options) {
  return searchCatalog(library, library.streams?.() || c.streams, q, options);
}
// Resolve explicit YouTube/HTTP requests under current trust settings, or choose the best library result.
export function selectRequest(q, library, c, { youtube = false } = {}) {
  q = q.trim();
  if (!q || q.length > 1500) throw Error('Enter a media name or URL');
  if (youtube) {
    if (!c.youtube) throw Error('YouTube is disabled');
    // Explicit YouTube commands also accept a YouTube link. Do not let
    // this command turn arbitrary URLs into unrestricted viewer sources.
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(q)) {
      const u = new URL(q);
      if (u.username || u.password || !['http:', 'https:'].includes(u.protocol) ||
          !['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(u.hostname))
        throw Error('Enter a YouTube video URL or search');
      return { kind: 'youtube', relative: q, path: u.href };
    }
    return { kind: 'youtube', relative: q, path: 'ytdl://ytsearch1:' + q };
  }
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(q)) {
    const u = new URL(q);
    if (u.username || u.password || !['http:', 'https:'].includes(u.protocol))
      throw Error('Only HTTP(S) URLs without credentials are accepted');
    if (
      c.youtube &&
      ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(u.hostname)
    )
      return { kind: 'youtube', relative: q, path: u.href };
    if (!c.directUrls)
      throw Error('Unrestricted viewer URLs are disabled; use a configured stream alias');
    return { kind: 'url', relative: q, path: u.href };
  }
  const selector = /\s+\[([a-f0-9]{12})\]$/i.exec(q);
  const title = selector ? q.slice(0,selector.index) : q;
  let matches = searchMedia(title, library, c, { bestOnly: true });
  // Short choices distinguish two originals with identical public names.
  // Local filesystem paths and private stream URLs never appear in chat.
  const local = new Map();
  function choice(item) {
    let key = item.cid;
    if (!key && item.kind === 'local') {
      if (!local.size) for (const row of library.local()) local.set(row.path,row);
      key = sourceId(library.network?.id,local.get(item.path));
    }
    return createHash('sha256').update(key || item.id || item.path).digest('hex').slice(0,12);
  }
  if (selector) {
    matches = matches.filter(item=>choice(item)===selector[1].toLowerCase());
    if (!matches.length) throw Error('That title selection is no longer available. Search again.');
  }
  const item = matches[0];
  if (matches.some((other) => other !== item && (!item.cid || other.cid !== item.cid))) {
    const names = new Set(matches.map(x=>x.relative));
    const choices = matches.slice(0,5).map(x => names.size === matches.length
      ? x.relative : x.relative + ' [' + choice(x) + ']');
    throw Error('Which title? ' + choices.join(' | '));
  }
  if (!item)
    throw Object.assign(Error('No library match for ' + q + (c.youtube ? '. Try: youtube ' + q : '.')), { code: 'NO_MATCH' });
  if (item.usable === false) throw Error('Stream needs operator approval');
  return item;
}
export function queuedRequest(row) {
  try {
    return JSON.parse(row.descriptor);
  } catch {
    return null;
  }
}
// Check cancellation and source availability, then download or resolve the appropriate cache/gateway path.
export async function prepareRequest(item, library, signal, options = {}) {
  const resolved=await resolveRequest(item,library,signal,options);
  if (signal?.aborted) {
    resolved.release?.();
    signal.throwIfAborted();
  }
  if (resolved.release || !['local','shared','original'].includes(item.kind) || !library.storage) return resolved;
  return {...resolved,release:library.storage.acquireLease(resolved.path)};
}
async function resolveRequest(item, library, signal, { resolveYoutube = resolveGroupYoutube, progress = () => {}, intent='playback' } = {}) {
  signal?.throwIfAborted();
  if (item.kind === 'youtube') {
    progress({ stage: item.path.startsWith('ytdl://') ? 'Searching YouTube' : 'Resolving YouTube video' });
    const video = await resolveYoutube(item.path, signal);
    signal?.throwIfAborted();
    return { ...item, path: youtubeVideoUrl(video.id), videoId: video.id, resolvedTitle: video.title || null, live: video.live === true };
  }
  if (item.kind === 'local') {
    progress({ stage: 'Checking local media' });
    const row = library.local().find((x) => x.path === item.path);
    if (!row) throw Error('Local source is offline');
    if (row.path.startsWith('nas:'))
      return { ...item, path: await library.nas.ensure(row, signal, progress, intent), sourcePath: item.path };
    return item;
  }
  // Both known CIDs and provisional peer sources acquire verified managed
  // media through the same storage scheduler; no separate playback cache.
  if (item.kind === 'shared') {
    const local=await library.network.ensure(item.cid,signal,progress,intent,true);
    return {...item,release:local.release,path:local.path,cid:local.cid||item.cid};
  }
  if (item.kind === 'original') {
    const local=await library.sharedLibrary.ensure(item,signal,progress,intent,true);
    return {...item,release:local.release,path:local.path,cid:local.cid,sourcePath:'peer:'+item.node+'/'+item.id};
  }
  if (
    item.kind === 'stream' &&
    item.peerStream &&
    !library.streams?.().some((s) => s.url === item.path && s.usable)
  )
    throw Error('Shared stream is no longer approved or available');
  if (['url', 'stream'].includes(item.kind)) { progress({ stage: 'Resolving stream' }); return item; }
  throw Error('Unknown playback source');
}
