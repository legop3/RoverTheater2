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

// A direct video link already identifies the exact video. Do not perform
// a second video extraction simply to find an ID that is present in the URL.
export function youtubeLink(source) {
  let u;
  try { u = new URL(source); } catch { return null; }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
  let id, live = false;
  if (u.hostname === 'youtu.be') {
    id = u.pathname.split('/')[1];
  } else if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(u.hostname)) {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else {
      const match = /^\/(shorts|live|embed)\/([^/]+)\/?$/.exec(u.pathname);
      if (match) {
        id = match[2];
        // A /live URL can also identify an archived video. Let mpv
        // determine seekability rather than assuming it is still live.
      }
    }
  }
  return validYoutubeId(id) ? { id, live } : null;
}

export async function resolveGroupYoutube(source, signal, run = exec) {
  signal?.throwIfAborted();
  const direct = youtubeLink(source);
  if (direct) return direct;
  const search = source.startsWith('ytdl://ytsearch1:');
  if (!search) throw Error('Use a YouTube video link or a search, not a channel or playlist');
  const query = source.slice(7);
  // Flat search extracts the result's identity from the search listing.
  // It never requests media formats. Actual playback extraction is left
  // to the same mpv/yt-dlp path that individual theaters already use.
  let result;
  try {
    result = await run('yt-dlp', ['--ignore-config', '--skip-download', '--flat-playlist',
      '--dump-single-json', '--no-playlist', '--no-warnings', '--', query],
      { signal, timeout: 90000, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    signal?.throwIfAborted();
    throw Error('Could not search YouTube: ' + String(error.stderr || error.message).trim().slice(-250));
  }
  signal?.throwIfAborted();
  const data = JSON.parse(result.stdout);
  const video = Array.isArray(data.entries) ? data.entries.find(Boolean) : data;
  if (!validYoutubeId(video?.id) || !/youtube/i.test(video.extractor_key || video.ie_key || video.extractor || ''))
    throw Error('YouTube search did not return a video');
  return { id: video.id, title: typeof video.title === 'string' ? video.title.slice(0,200) : null, live: video.is_live === true || video.live_status === 'is_live' };
}
