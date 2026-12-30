// Resolving a request to something mpv can open.

import fs from 'node:fs/promises';
import { isStreamName } from '../../storage/paths.mjs';
import { readStreamFile, STREAM_FILE_LIMIT } from '../../library/stream.mjs';
import { resolveGroupYoutube, youtubeVideoUrl } from '../youtube.mjs';
import { displayTitle } from '../screen/text.mjs';

// Resolve a request to something mpv can open: a library entry through
// library.open, a YouTube video, or a link. A stream file plays the link it names.
export async function prepareRequest(
  item,
  library,
  signal,
  { resolveYoutube = resolveGroupYoutube, progress = () => {} } = {},
) {
  signal?.throwIfAborted();
  if (item.kind === 'youtube') {
    const search = item.path.startsWith('ytdl://');
    progress({ stage: search ? 'Searching YouTube' : 'Resolving YouTube video' });
    const video = await resolveYoutube(item.path, signal);
    signal?.throwIfAborted();
    return {
      ...item,
      path: youtubeVideoUrl(video.id),
      videoId: video.id,
      resolvedTitle: video.title || null,
      live: video.live === true,
      from: 'YouTube',
    };
  }
  if (item.kind === 'url') {
    progress({ stage: 'Resolving stream' });
    return { ...item, from: 'Internet stream' };
  }
  if (item.kind !== 'entry') throw Error('Unknown playback source');
  const opened = await library.open(item, { signal, progress });
  const stream = isStreamName(item.relative);
  try {
    signal?.throwIfAborted();
    if (stream) {
      const url = readStreamFile(await streamFileBytes(opened.url, signal));
      return {
        ...item,
        kind: 'stream',
        path: url,
        resolvedTitle: displayTitle(item.relative),
        from: 'Internet stream',
      };
    }
  } finally {
    if (stream || signal?.aborted) opened.release?.();
  }
  return {
    ...item,
    path: opened.url,
    release: opened.release,
    buffered: opened.buffered,
    cid: opened.cid || item.cid,
    sourcePath: opened.sourcePath,
    from: opened.from,
  };
}

// A stream file's bytes, from a folder here or the loopback URL that serves
// a NAS file, a cache copy or a file arriving from another installation.
async function streamFileBytes(at, signal) {
  const size = STREAM_FILE_LIMIT + 1;
  if (!/^https?:/.test(at)) {
    const file = await fs.open(at);
    const { buffer, bytesRead } = await file
      .read(Buffer.alloc(size), 0, size, 0)
      .finally(() => file.close());
    return buffer.subarray(0, bytesRead);
  }
  const response = await fetch(at, { signal, headers: { Range: 'bytes=0-' + STREAM_FILE_LIMIT } });
  if (!response.ok) throw Error('Stream file unavailable');
  return Buffer.from(await response.arrayBuffer()).subarray(0, size);
}
