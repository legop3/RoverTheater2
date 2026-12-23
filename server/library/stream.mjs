// A stream is a small .m3u file in the library naming one http(s) URL. It is
// written once, after the URL has been opened and checked, and then managed
// like any other library file.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const STREAM_FILE_LIMIT = 4096;

export function streamUrl(value) {
  let u;
  try {
    u = new URL(String(value).trim());
  } catch {
    u = {};
  }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password)
    throw Error('Enter an http(s) stream link without credentials');
  return u.href;
}

export const streamFile = (name, url) =>
  Buffer.from('#EXTM3U\n#EXTINF:-1,' + name.replace(/[\r\n]/g, ' ') + '\n' + streamUrl(url) + '\n');

// The one URL in a stream file. Anything else is not a stream file.
export function readStreamFile(bytes) {
  if (bytes.length > STREAM_FILE_LIMIT) throw Error('Stream file is too large');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw Error('File is not a stream file');
  }
  const urls = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (urls.length !== 1) throw Error('A stream file names exactly one link');
  return streamUrl(urls[0]);
}

// Open the link once, with a short timeout, and read a title. ffprobe covers
// direct streams; yt-dlp covers the sites it supports.
export async function checkStream(url, signal) {
  url = streamUrl(url);
  try {
    const { stdout } = await exec(
      'ffprobe',
      [
        '-v',
        'error',
        '-rw_timeout',
        '10000000',
        '-protocol_whitelist',
        'http,https,tcp,tls,crypto',
        '-show_entries',
        'format_tags=title,icy-name:stream=codec_type',
        '-of',
        'json',
        url,
      ],
      { signal, timeout: 20000, maxBuffer: 1048576 },
    );
    const media = JSON.parse(stdout);
    if (media.streams?.some((s) => ['video', 'audio'].includes(s.codec_type)))
      return { url, title: media.format?.tags?.['icy-name'] || media.format?.tags?.title || '' };
  } catch (e) {
    signal?.throwIfAborted();
  }
  try {
    const { stdout } = await exec(
      'yt-dlp',
      [
        '--ignore-config',
        '--no-playlist',
        '--skip-download',
        '--socket-timeout',
        '10',
        '--print',
        '%(title)s',
        '--',
        url,
      ],
      { signal, timeout: 30000, maxBuffer: 1048576 },
    );
    return { url, title: stdout.trim().split('\n')[0] || '' };
  } catch (e) {
    signal?.throwIfAborted();
    throw Error('The link did not open as a stream');
  }
}
