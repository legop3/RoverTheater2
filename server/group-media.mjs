// Resolve a shared YouTube selection without downloading media or exposing
// transient signed stream URLs. The room leader publishes only the video ID.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const validYoutubeId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
export const youtubeVideoUrl = (id) => {
  if (!validYoutubeId(id)) throw Error('Invalid YouTube video ID');
  return 'https://www.youtube.com/watch?v=' + id;
};

export async function resolveGroupYoutube(source, signal, run = exec) {
  signal?.throwIfAborted();
  const query = source.startsWith('ytdl://ytsearch1:') ? source.slice(7) : source;
  // yt-dlp performs extraction with its regular YouTube support. Options
  // are fixed and "--" prevents the search string being parsed as flags.
  let result;
  try {
    result = await run('yt-dlp', ['--ignore-config', '--skip-download', '--dump-single-json',
      '--no-playlist', '--no-warnings', '--', query],
      { signal, timeout: 90000, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    signal?.throwIfAborted();
    throw Error('Could not resolve YouTube video: ' + String(error.stderr || error.message).slice(-250));
  }
  signal?.throwIfAborted();
  const data = JSON.parse(result.stdout);
  const video = Array.isArray(data.entries) ? data.entries.find(Boolean) : data;
  if (!validYoutubeId(video?.id) || !/youtube/i.test(video.extractor_key || video.ie_key || video.extractor || ''))
    throw Error('YouTube search did not return a playable video');
  return { id: video.id, live: video.is_live === true || video.live_status === 'is_live' };
}
