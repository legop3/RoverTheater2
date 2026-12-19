// Turns chat text into media descriptors and later resolves those descriptors to playable sources. Searching is intentionally separate from downloading.

// Resolve user-facing names to immutable descriptors without downloading.
// The only trusted paths are indexed local files, configured streams, and CIDs.
import {createHash} from 'node:crypto';
import {sourceId,preferAttachedTitles} from './media-catalog.mjs';
import { searchTitles } from './search.mjs';
import { resolveGroupYoutube, youtubeVideoUrl } from './group-media.mjs';
export { rankName } from './search.mjs';
// One search across all available media sources. Stable source priority is
// only a tiebreaker; an exact title must beat a fuzzy match in another source.
export function searchMedia(q, library, c, options) {
  const candidates = [
    ...library.local().map((x) => ({ kind: 'local', relative: x.relative, path: x.path, cid:x.cid || null, size:x.size })),
    ...library
      .shared()
      .map((x) => ({ kind: 'shared', relative: x.name, cid: x.cid, size: x.size })),
    ...(library.remoteOriginals?.() || []).map((x) => ({
      kind: 'original',
      relative: x.name,
      id: x.id,
      node: x.node,
      size: x.size,
      cid:x.cid || null,
    })),
    ...(library.streams?.() || c.streams).map((x) => ({
      kind: 'stream',
      relative: x.name,
      path: x.url,
      usable: x.usable !== false,
      ...(x.local === false ? { peerStream: true } : {}),
    })),
  ];
  const seen = new Set();
  return searchTitles(preferAttachedTitles(candidates), q, (x) => x.relative, options).filter((item) => {
    const key = item.cid ? 'cid:'+item.cid+'\n'+item.relative : item.id ? 'source:'+item.node+'/'+item.id : 'path:'+item.path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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
    throw Error(
      'No library match for ' + q + (c.youtube ? '. Use !youtube to search YouTube.' : '.'),
    );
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
// Accept seconds or a conventional MM:SS / HH:MM:SS position.
export function parseSeekTime(value) {
  if (typeof value !== 'string' || !/^\d{1,6}(?::\d{2}){0,2}$/.test(value.trim()))
    throw Error('Enter a playback position in seconds or MM:SS');
  const parts = value.trim().split(':').map(Number);
  if (parts.slice(1).some((n) => n >= 60)) throw Error('Invalid playback position');
  const seconds = parts.reduce((sum, n) => sum * 60 + n, 0);
  if (seconds > 604800) throw Error('Playback position is too large');
  return seconds;
}

// Single command registry drives help and routing; mutating commands are distinguished for room-mode enforcement.
export const COMMANDS = {
  find: { usage: 'find <title>', description: 'Search the shared library' },
  play: { usage: 'play <title or URL>', description: 'Play now', mutates: true },
  q: { usage: 'queue [title or URL]', description: 'View queue or add media', mutates: true },
  youtube: { usage: 'youtube <search>', description: 'Search YouTube and play', mutates: true },
  pause: { usage: 'pause', description: 'Pause current media', mutates: true },
  resume: { usage: 'resume', description: 'Resume current media', mutates: true },
  skip: { usage: 'skip', description: 'Skip current media', mutates: true },
  seek: { usage: 'seek <MM:SS>', description: 'Jump to a playback position', mutates: true },
  shuffle: { usage: 'shuffle', description: 'Return to independent autoplay', mutates: true },
  now: { usage: 'now', description: 'Current playback' },
  info: { usage: 'info', description: 'Theater status' },
  streams: { usage: 'streams', description: 'List streams' },
  contribute: { usage: 'contribute', description: 'Upload media' },
  help: { usage: 'help', description: 'Show commands' },
};
// A queue listing is read-only even though adding a queue item changes playback.
export const changesPlayback = (cmd, q) => COMMANDS[cmd]?.mutates === true && (cmd !== 'q' || !!q);
// Generate help from canonical command usage and descriptions.
export function commandHelp(prefix = '!') {
  return Object.values(COMMANDS)
    .map((x) => prefix + x.usage + ': ' + x.description)
    .join('\n');
}
// Normalize historical aliases into canonical command IDs without changing the user's query text.
export function parseCommand(text, prefix) {
  const [token, ...rest] = text.trim().split(/\s+/);
  if (!token.startsWith(prefix)) return null;
  const raw = token.slice(prefix.length).toLowerCase(),
    cmd =
      {
        p: 'play',
        tfind: 'play',
        queue: 'q',
        search: 'find',
        yt: 'youtube',
        ls: 'streams',
        s: 'skip',
        tskip: 'skip',
        tsk: 'skip',
        h: 'help',
      }[raw] || raw;
  return { cmd, q: rest.join(' ') };
}
