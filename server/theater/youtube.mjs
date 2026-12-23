// YouTube: resolving a video from a link or search, and keeping yt-dlp
// current. mpv plays the video; nothing is downloaded here.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
// YouTube breaks extraction often; nightly fixes arrive within hours.
const CHECK_MS = 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;

// yt-dlp's nightly, updated by its own updater into the data volume. The copy
// in the image is used until then, and whenever the updated one fails to run.
export class YoutubeRuntime {
  constructor(data, { bundled = '/opt/yt-dlp/yt-dlp', run = exec, now = Date.now } = {}) {
    this.dir = path.join(data, 'tools', 'yt-dlp');
    this.current = path.join(this.dir, 'current');
    this.candidate = path.join(this.dir, 'candidate');
    Object.assign(this, {
      bundled,
      run,
      now,
      nextCheck: 0,
      pending: null,
      closed: false,
      version: null,
      source: 'bundled',
      error: null,
      lastCheck: null,
    });
  }

  async versionOf(file) {
    const { stdout } = await this.run(file, ['--ignore-config', '--version'], { timeout: 15000 });
    return stdout.trim();
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true });
    try {
      this.version = await this.versionOf(this.current);
      this.source = 'managed';
    } catch {
      await fs.rm(this.current, { force: true });
      try {
        this.version = await this.versionOf(this.bundled);
      } catch (e) {
        this.error = e.message;
      }
    }
  }

  tick() {
    if (this.closed || this.pending || this.now() < this.nextCheck) return this.pending;
    this.controller = new AbortController();
    this.pending = this.update(this.controller.signal)
      .then(() => {
        this.error = null;
        this.nextCheck = this.now() + CHECK_MS;
      })
      .catch((e) => {
        if (!this.closed) {
          this.error = e.message;
          this.nextCheck = this.now() + RETRY_MS;
        }
      })
      .finally(() => {
        this.lastCheck = this.now();
        this.pending = null;
      });
    return this.pending;
  }

  // A failed YouTube playback usually means a fixed nightly exists: check now,
  // at most once per retry interval.
  recheck() {
    if (this.lastCheck === null || this.now() - this.lastCheck >= RETRY_MS) this.nextCheck = 0;
    return this.tick();
  }

  // Update a copy and rename it into place, so a running yt-dlp is untouched.
  async update(signal) {
    try {
      await fs.copyFile(this.source === 'managed' ? this.current : this.bundled, this.candidate);
      await fs.chmod(this.candidate, 0o755);
      await this.run(this.candidate, ['--ignore-config', '--update-to', 'nightly'], {
        signal,
        timeout: 120000,
      });
      const version = await this.versionOf(this.candidate);
      if (this.source === 'managed' && version === this.version) return;
      await fs.rename(this.candidate, this.current);
      this.version = version;
      this.source = 'managed';
    } finally {
      await fs.rm(this.candidate, { force: true });
    }
  }

  status() {
    return {
      version: this.version,
      source: this.source,
      channel: 'nightly',
      checking: !!this.pending,
      lastCheck: this.lastCheck,
      nextCheck: this.nextCheck || null,
      error: this.error,
    };
  }

  close() {
    this.closed = true;
    this.controller?.abort();
  }
}

const validYoutubeId = (id) => /^[A-Za-z0-9_-]{11}$/.test(id || '');
export const youtubeVideoUrl = (id) => 'https://www.youtube.com/watch?v=' + id;

// The video a YouTube link names, without asking yt-dlp.
export function youtubeLink(source) {
  let u;
  try {
    u = new URL(source);
  } catch {
    return null;
  }
  let id;
  if (u.hostname === 'youtu.be') {
    id = u.pathname.split('/')[1];
  } else if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(u.hostname)) {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else {
      // mpv finds out whether a /live video is still live.
      id = /^\/(shorts|live|embed)\/([^/]+)\/?$/.exec(u.pathname)?.[2];
    }
  }
  return validYoutubeId(id) ? { id, live: false } : null;
}

export async function resolveGroupYoutube(source, signal, run = exec) {
  signal?.throwIfAborted();
  const direct = youtubeLink(source);
  if (direct) return direct;
  const search = source.startsWith('ytdl://ytsearch1:');
  if (!search) throw Error('Use a YouTube video link or a search, not a channel or playlist');
  const query = source.slice(7);
  // A flat search lists the result without extracting its formats.
  let result;
  try {
    result = await run(
      'yt-dlp',
      [
        '--ignore-config',
        '--skip-download',
        '--flat-playlist',
        '--dump-single-json',
        '--no-playlist',
        '--no-warnings',
        '--',
        query,
      ],
      { signal, timeout: 90000 },
    );
  } catch (error) {
    signal?.throwIfAborted();
    throw Error('Could not search YouTube: ' + String(error.stderr || error.message).trim());
  }
  signal?.throwIfAborted();
  const data = JSON.parse(result.stdout);
  const video = Array.isArray(data.entries) ? data.entries.find(Boolean) : data;
  if (!validYoutubeId(video?.id)) throw Error('YouTube search did not return a video');
  return {
    id: video.id,
    title: video.title || null,
    live: video.is_live === true || video.live_status === 'is_live',
  };
}
