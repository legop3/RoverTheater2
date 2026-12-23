// YouTube: resolving a video from a link or search, and keeping the yt-dlp
// runtime current. Neither downloads media; mpv plays the resolved video.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
// YouTube changes break extraction often; nightly fixes arrive within hours.
const CHECK_MS = 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const MIN_FREE = 1_100_000_000;
const versionPattern = /^\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/;
const versionParts = (v) => v.split('.').map(Number);
function compare(a, b) {
  const x = versionParts(a),
    y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
}

// Manage only the official yt-dlp runtime, not arbitrary packages or application code.
// A staged copy invokes the upstream updater (which checks release checksums).
// The immutable image fallback and previous executable survive failed updates.
export class YoutubeRuntime {
  constructor(
    data,
    { bundled = '/opt/yt-dlp/yt-dlp', run = exec, now = Date.now, statfs = fs.statfs } = {},
  ) {
    this.dir = path.join(data, 'tools', 'yt-dlp');
    this.current = path.join(this.dir, 'current');
    this.previous = path.join(this.dir, 'previous');
    this.candidate = path.join(this.dir, 'candidate');
    Object.assign(this, {
      bundled,
      run,
      now,
      statfs,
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
    const { stdout } = await this.run(file, ['--ignore-config', '--version'], {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
    });
    const v = stdout.trim();
    if (!versionPattern.test(v)) throw Error('Invalid yt-dlp version');
    return v;
  }

  async init() {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      await fs.rm(this.candidate, { force: true });
      await fs.rm(this.candidate + '.new', { force: true });
      await fs.rm(this.previous + '.tmp', { force: true });
      // If the managed version is invalid, restore the last valid binary.
      try {
        this.version = await this.versionOf(this.current);
        this.source = 'managed';
      } catch {
        await fs.rm(this.current, { force: true });
        try {
          this.version = await this.versionOf(this.previous);
          await fs.copyFile(this.previous, this.candidate);
          await fs.chmod(this.candidate, 0o700);
          await fs.rename(this.candidate, this.current);
          this.source = 'managed';
        } catch {
          this.version = await this.versionOf(this.bundled);
          this.source = 'bundled';
        }
      }
      // Do not downgrade a newer image fallback to an older managed copy.
      const bundledVersion = await this.versionOf(this.bundled);
      if (compare(bundledVersion, this.version) > 0) {
        await fs.rm(this.current, { force: true });
        this.version = bundledVersion;
        this.source = 'bundled';
      }
    } catch (e) {
      this.error = e.message;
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

  // A failed YouTube playback usually means extraction broke and a fixed
  // nightly may exist: check now, but at most once per retry interval.
  recheck() {
    if (this.lastCheck === null || this.now() - this.lastCheck >= RETRY_MS) this.nextCheck = 0;
    return this.tick();
  }

  async update(signal) {
    signal.throwIfAborted();
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const disk = await this.statfs(this.dir);
    if (disk.bavail * disk.bsize < MIN_FREE)
      throw Error('Not enough free disk space to update YouTube support');
    try {
      const active = this.source === 'managed' ? this.current : this.bundled;
      const before = await this.versionOf(active);
      await fs.copyFile(active, this.candidate);
      await fs.chmod(this.candidate, 0o700);
      const result = await this.run(this.candidate, ['--ignore-config', '--update-to', 'nightly'], {
        signal,
        timeout: 120000,
        maxBuffer: 1024 * 1024,
      });
      if (
        /(?:^|\n)ERROR:/m.test(result.stderr || '') ||
        /(?:^|\n)ERROR:/m.test(result.stdout || '')
      )
        throw Error(
          'Official yt-dlp update failed: ' +
            String(result.stderr || result.stdout || '')
              .trim()
              .slice(-300),
        );
      signal.throwIfAborted();
      const after = await this.versionOf(this.candidate);
      if (compare(after, before) < 0) throw Error('Refusing an older yt-dlp runtime');
      // Exercise the executable offline before publishing it. The official
      // zipimport asset contains the matching EJS package.
      await this.run(
        this.candidate,
        ['--ignore-config', '--js-runtimes', 'node', '--list-extractors'],
        { signal, timeout: 20000, maxBuffer: 2 * 1024 * 1024 },
      );
      signal.throwIfAborted();
      if (this.source === 'managed' && after === before) return;
      if (this.source === 'managed') {
        await fs.rm(this.previous + '.tmp', { force: true });
        await fs.link(this.current, this.previous + '.tmp');
        await fs.rename(this.previous + '.tmp', this.previous);
      }
      // Rename, never edit the active executable in place.
      await fs.rename(this.candidate, this.current);
      this.version = after;
      this.source = 'managed';
    } finally {
      await fs.rm(this.candidate, { force: true }).catch(() => {});
      await fs.rm(this.candidate + '.new', { force: true }).catch(() => {});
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

// Resolve a shared YouTube selection without downloading media or exposing
// transient signed stream URLs. The room leader publishes only the video ID.

export const validYoutubeId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
export const youtubeVideoUrl = (id) => {
  if (!validYoutubeId(id)) throw Error('Invalid YouTube video ID');
  return 'https://www.youtube.com/watch?v=' + id;
};

// A direct video link already identifies the exact video. Do not perform
// a second video extraction simply to find an ID that is present in the URL.
export function youtubeLink(source) {
  let u;
  try {
    u = new URL(source);
  } catch {
    return null;
  }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
  let id,
    live = false;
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
      { signal, timeout: 90000, maxBuffer: 16 * 1024 * 1024 },
    );
  } catch (error) {
    signal?.throwIfAborted();
    throw Error(
      'Could not search YouTube: ' +
        String(error.stderr || error.message)
          .trim()
          .slice(-250),
    );
  }
  signal?.throwIfAborted();
  const data = JSON.parse(result.stdout);
  const video = Array.isArray(data.entries) ? data.entries.find(Boolean) : data;
  if (
    !validYoutubeId(video?.id) ||
    !/youtube/i.test(video.extractor_key || video.ie_key || video.extractor || '')
  )
    throw Error('YouTube search did not return a video');
  return {
    id: video.id,
    title: typeof video.title === 'string' ? video.title.slice(0, 200) : null,
    live: video.is_live === true || video.live_status === 'is_live',
  };
}
