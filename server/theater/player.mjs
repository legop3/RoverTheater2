// A Theater owns one long-lived mpv, its request queue and the preparation of
// what plays next. Players holds the configured theaters.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { folderPlaylist } from '../library/catalog.mjs';
import { roomUrl } from '../mrr/connection.mjs';
import { parseSeekTime } from '../chat/grammar.mjs';
import { selectRequest } from '../chat/resolve.mjs';
import { defaultModes, permitsMode, roomMode } from './modes.mjs';
import { Autoplay, isAudioFile } from './autoplay.mjs';
import { isStreamName } from '../storage/paths.mjs';
import { readStreamFile, STREAM_FILE_LIMIT } from '../library/stream.mjs';
import { resolveGroupYoutube, youtubeVideoUrl } from './youtube.mjs';
import {
  displayTitle,
  playbackState,
  queueLines,
  AUDIO_VISUALIZER,
  playbackMessage,
  SLATE_PATH,
  SLATE_OPTIONS,
  slateOverlay,
  clearSlate,
} from './screen.mjs';
import { memberTelemetry, stageFor, STREAMS, theaterView } from './view.mjs';

// Window and video properties outlive the file they were reported for: mpv
// does not repeat an unchanged value when the next file loads.
const WINDOW = ['display-names', 'fullscreen', 'vid', 'hwdec-current'];
const OBSERVED = [
  'duration',
  'time-pos',
  'pause',
  'paused-for-cache',
  'cache-buffering-state',
  'demuxer-cache-state',
  'media-title',
  'seekable',
  'file-size',
  'frame-drop-count',
  'decoder-frame-drop-count',
  ...WINDOW,
];
// Asked again once a group's file loads, as request ids 9001 on.
const QUERIED = ['pause', 'seekable', 'duration', 'time-pos'];
const finite = (n) => (Number.isFinite(n) ? n : null);

// The mpv startup options.
export function mpvArgs(c) {
  const a = [
    '--idle=yes',
    '--force-window=yes',
    '--osc=no',
    '--no-terminal',
    '--input-ipc-client=fd://3',
    '--hwdec=auto-safe',
    // Every file to one loudness (EBU R128, -24 LUFS), keeping most of a
    // film's dynamics: loudnorm's default range of 7 LU flattens them.
    '--af=loudnorm=LRA=20',
    '--alang=eng,en,english',
    // YouTube at 720p or less, H.264 first: most hardware decodes it, while the
    // default best format is often 4K AV1 that a laptop cannot play smoothly.
    '--ytdl-format=bv*[height<=720][vcodec^=avc1]+ba/bv*[height<=720]+ba/b[height<=720]/bv*+ba/b',
    '--volume=' + c.volume,
  ];
  // A window name per theater, for compositor rules.
  if (c.id) a.push('--wayland-app-id=rovertheater2-' + c.id, '--title=RoverTheater2-' + c.id);
  if (c.fullscreen) a.push('--fullscreen=yes');
  if (c.screenName) a.push('--screen-name=' + c.screenName, '--fs-screen-name=' + c.screenName);
  else a.push('--screen=' + c.screen, '--fs-screen=' + c.screen);
  if (c.audioDevice) a.push('--audio-device=' + c.audioDevice);
  return a;
}

let requestIds = 0;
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

export class Theater {
  constructor(
    config,
    library,
    store,
    { headless = false, spawnProcess = spawn, rooms, youtube, snapshot } = {},
  ) {
    Object.assign(this, { config, library, store, headless, spawnProcess, rooms, youtube });
    // What the installation was doing, taken when playback stalls.
    this.snapshot = snapshot;
    this.plays = [];
    Object.assign(this, { current: null, preparing: null, prefetch: null, sync: null });
    Object.assign(this, { slate: null, error: null, retryAt: 0, lastDraw: 0, stderr: '' });
    this.autoplayOverride = false;
    this.state = 'starting';
    this.props = {};
    this.window = {};
    this.queue = [];
    this.autoplayer = new Autoplay();
  }
  // A theater without a room plays freely; one with a room needs it connected and in an allowed mode.
  allowed(selection = this.config.requestModes) {
    return !this.home || (this.ready && permitsMode(selection, roomMode(this.session)));
  }
  canAutoplay() {
    return (
      (this.config.autoplay || this.autoplayOverride) &&
      this.allowed(this.config.autoplayModes ?? defaultModes)
    );
  }
  nextRequest() {
    return this.allowed() ? this.queue[0] : undefined;
  }
  // The request queue lives in memory and ends with the process (PLAN.md 2.3).
  // Immediate requests go first and replace earlier immediate ones; at most 200.
  enqueue(items, immediate) {
    if (!items.length) throw Error('Empty playlist');
    const kept = immediate ? this.queue.filter((r) => !r.immediate) : this.queue;
    if (kept.length + items.length > 200)
      throw Error('Queue is full. Up to ' + (200 - kept.length) + ' items fit.');
    const rows = items.map((item) => ({ id: ++requestIds, item, immediate }));
    this.queue = immediate ? [...rows, ...kept] : [...kept, ...rows];
  }
  dequeue(row) {
    this.queue = this.queue.filter((r) => r.id !== row.id);
  }
  // YouTube sometimes refuses a stream URL it has just issued (HTTP 403).
  // Every load asks yt-dlp for fresh URLs, so a stream that failed before it
  // loaded is opened again, up to five times.
  reopen(e) {
    const c = this.current;
    if (e.reason !== 'error' || this.stopping || c?.kind !== 'youtube' || c.loaded) return false;
    if (c.attempts >= 5) return false;
    c.attempts = (c.attempts || 1) + 1;
    return this.command(['loadfile', c.path, 'replace', -1, { 'lavfi-complex': '' }]);
  }
  playbackAllowed() {
    if (this.sync) return this.allowed();
    const active = this.current || this.preparing;
    if (active) return active.autoplay ? this.canAutoplay() : this.allowed();
    return this.allowed() || this.canAutoplay();
  }
  // Why mpv could not play the current item. YouTube failures are usually an
  // outdated yt-dlp, so they say so and ask for an update check.
  failure(e) {
    const reason = e.file_error || e.error || e.reason || 'unknown';
    const item = this.sync?.item || this.current;
    if (item?.kind !== 'youtube' || !this.youtube) return 'Playback failed: ' + reason;
    void this.youtube.recheck();
    const version = this.youtube.version || '';
    return `YouTube playback failed (${reason}). yt-dlp ${version} may be out of date; checking for an update.`;
  }
  // The installation's home MRR instance, where every theater is.
  get home() {
    return roomUrl(this.store.config().mrrUrl);
  }
  get room() {
    return this.home ? this.rooms?.get(this.home) : undefined;
  }
  get ready() {
    return !!this.room?.ready;
  }
  get session() {
    return this.room?.session ?? null;
  }
  send(text) {
    void this.room?.send(this.config.name + ': ' + text);
  }
  // Run one parsed chat command (see chat/grammar.mjs). Read-only commands
  // first, then playback availability before anything changes.
  run(cmd, q, reply) {
    if (cmd === 'q' && !q) return reply(queueLines(this.queueTitles()));
    if (cmd === 'now') {
      const time = (n) =>
        Number.isFinite(n)
          ? Math.floor(n / 60) + ':' + String(Math.floor(n % 60)).padStart(2, '0')
          : 'N/A';
      const title = displayTitle(this.title()) || 'nothing playing';
      const at = time(this.props['time-pos']) + ' / ' + time(this.props.duration);
      return reply(this.presentationState() + ' / ' + title + ' (' + at + ')');
    }
    if (!this.allowed() || this.headless) return reply('Theater unavailable: ' + this.state);
    if (cmd === 'shuffle')
      return reply(
        this.shuffle()
          ? 'Independent autoplay.'
          : 'Autoplay is off in ' + roomMode(this.session) + ' mode.',
      );
    const media = this.current && !this.stopping;
    if (cmd === 'seek') {
      const position = parseSeekTime(q);
      const { seekable, duration } = this.props;
      if (!media || seekable !== true || !Number.isFinite(duration) || position >= duration)
        return reply('No seekable media at that position.');
      if (!this.command(['seek', position, 'absolute+exact'])) return reply('Player unavailable.');
      return reply('Seeking to ' + position + ' seconds.');
    }
    if (cmd === 'pause' || cmd === 'resume') {
      if (!media || this.state !== 'playing') return reply('Nothing is playing.');
      if (!this.command(['set_property', 'pause', cmd === 'pause']))
        return reply('Player unavailable.');
      return reply(cmd === 'pause' ? 'Paused.' : 'Resumed.');
    }
    // Cancel the pending request and current media without removing unrelated queued requests.
    if (cmd === 'skip') {
      const had = this.current || this.preparing || this.queue.some((x) => x.immediate);
      this.stopSlate();
      if (this.preparing?.row) this.dequeue(this.preparing.row);
      if (!this.current && !this.preparing && this.nextRequest()?.immediate)
        this.dequeue(this.nextRequest());
      const title = displayTitle(this.title()) || 'the current item';
      this.cancelPrepare();
      this.stopCurrent('skipped');
      return reply(had ? 'Skipped ' + title + '.' : 'Nothing to skip.');
    }
    const playlist = cmd !== 'youtube' && folderPlaylist(q, this.library, this.discovery?.());
    // A folder is announced once, here; its files play without a message each.
    const items = playlist
      ? playlist.map((x) => ({ ...x, folder: true }))
      : [
          selectRequest(q, this.library, this.store.config().playback, {
            youtube: cmd === 'youtube',
          }),
        ];
    const immediate = cmd !== 'q';
    this.enqueue(items, immediate);
    if (immediate) {
      this.cancelPrepare();
      this.stopCurrent('replaced by a request');
    }
    reply(
      playbackMessage(
        immediate ? 'preparing' : 'queued',
        playlist ? items.length + ' shuffled files' : items[0].relative,
        !playlist && items[0].fallback,
      ),
    );
  }
  queueTitles() {
    return this.sync?.queueTitles?.() ?? this.queue.map((row) => row.item.relative);
  }
  presentationState() {
    const { state, sync, props, current } = this;
    return playbackState({ state, sync, props, current });
  }
  // Prefer mpv's reported media title for links, otherwise the resolved library title.
  title() {
    if (this.props['media-title'] && ['youtube', 'url'].includes(this.current?.kind))
      return this.props['media-title'];
    const job = this.preparing,
      g = this.sync;
    return (
      this.current?.resolvedTitle ||
      this.current?.relative ||
      job?.result?.item?.resolvedTitle ||
      job?.item.relative ||
      g?.item?.resolvedTitle ||
      g?.item?.relative ||
      g?.requestedTitle ||
      null
    );
  }
  // Spawn mpv and parse newline-delimited JSON IPC events on fd 3.
  start() {
    if (this.proc || this.closed || this.headless || Date.now() < this.retryAt) return;
    this.state = 'starting player';
    this.stderr = '';
    this.slateFailed = false;
    let child,
      buffer = '';
    try {
      child = this.spawnProcess('mpv', mpvArgs(this.config), {
        stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      this.error = e.message;
      this.retryAt = Date.now() + 5000;
      return;
    }
    this.proc = child;
    const mine = () => this.proc === child;
    child.stderr?.on('data', (d) => (this.stderr = (this.stderr + d).slice(-2000)));
    const ipc = child.stdio[3];
    ipc?.setEncoding('utf8');
    ipc?.on('data', (d) => {
      if (!mine()) return;
      const lines = (buffer + d).split('\n');
      buffer = lines.pop();
      for (const line of lines)
        try {
          this.event(JSON.parse(line));
        } catch {}
    });
    ipc?.on('error', (e) => {
      if (!mine()) return;
      this.error = 'mpv IPC: ' + e.message;
      child.kill();
    });
    child.on('error', (e) => (this.error = 'mpv: ' + e.message));
    child.on('close', (code, signal) => {
      if (!mine()) return;
      this.endPlay(this.current, 'player exited', 'mpv exited (' + (code ?? signal) + ')');
      if (this.sync) Object.assign(this.sync, { phase: 'failed', error: 'Player exited' });
      this.cancelPrepare();
      this.current?.release?.();
      Object.assign(this, { proc: null, current: null, slate: null, overlay: false });
      Object.assign(this, { stopping: false, props: {}, window: {}, lastDraw: 0 });
      this.retryAt = Date.now() + 5000;
      if (this.closed) return;
      this.state = 'player stopped';
      this.error = 'mpv exited (' + (code ?? signal) + ') ' + this.stderr.trim();
    });
    child.once('spawn', () => {
      if (!mine()) return;
      // Warnings over IPC tell a failed video output from audio-only media.
      this.command(['request_log_messages', 'warn']);
      for (const [i, p] of OBSERVED.entries()) this.command(['observe_property', i, p]);
    });
  }
  // True when the command was written to mpv, not when mpv ran it.
  command(command, request_id) {
    const ipc = this.proc?.stdio[3];
    if (!ipc?.writable) return false;
    try {
      ipc.write(JSON.stringify({ command, request_id }) + '\n');
      return true;
    } catch {
      return false;
    }
  }
  // mpv events, for the status screen and for real media.
  event(e) {
    if (e.event === 'property-change' && WINDOW.includes(e.name))
      this.window[e.name] = e.data ?? null;
    if (e.event === 'log-message') {
      if (['fatal', 'error', 'warn'].includes(e.level))
        this.stderr = (this.stderr + ' ' + (e.prefix || '') + ': ' + (e.text || '')).slice(-2000);
      return;
    }
    const s = this.slate;
    if (s) {
      if (e.event === 'file-loaded' && !s.stopping) {
        s.loaded = true;
        this.lastDraw = 0;
        this.drawSlate();
      }
      if (e.event === 'end-file') {
        this.clearOverlay();
        Object.assign(this, { slate: null, props: {}, state: 'idle' });
        if (!s.stopping) {
          this.slateFailed = true;
          this.statusScreenError = 'Status image ended unexpectedly; continuing playback';
        }
      }
      return;
    }
    if (e.event === 'property-change') this.props[e.name] = e.data;
    this.followPlay(e);
    if (e.event === 'file-loaded' && this.current) this.current.loaded = true;
    if (e.event === 'end-file' && this.reopen(e)) return;
    // Group playback owns the loaded file while preparing and playing. A previous
    // independently playing file may still be stopping, so distinguish it.
    const g = this.sync;
    if (g?.ownsFile && !this.stopping) {
      if (e.event === 'file-loaded' && g.phase === 'opening') {
        g.phase = 'ready';
        this.state = 'synchronized: ready';
        // Ask again: mpv sends no property-change for a value equal to the last file's.
        for (const [i, prop] of QUERIED.entries()) this.command(['get_property', prop], 9001 + i);
      }
      const asked = QUERIED[e.request_id - 9001];
      if (e.error === 'success' && asked) this.props[asked] = e.data;
      if (e.event === 'playback-restart') {
        if (g.phase === 'playing') g.hasStarted = true;
        this.state = g.phase === 'playing' ? 'playing' : 'synchronized: ready';
        return;
      }
      if (e.event === 'end-file') {
        g.phase = e.reason === 'eof' && g.phase === 'playing' ? 'ended' : 'failed';
        g.error = g.phase === 'failed' ? this.failure(e) : null;
      }
    }
    const c = this.current;
    // Remove a queued row only once actual playback begins, not when downloading or opening starts.
    if (e.event === 'playback-restart' && c && !this.stopping) {
      this.state = 'playing';
      this.clearOverlay();
      Object.assign(this, { error: null, slateFailed: false, statusScreenError: null });
      if (c.row) {
        this.dequeue(c.row);
        c.row = null;
        if (!c.folder) this.send(playbackMessage('playing', this.title()));
      }
    }
    if (e.event !== 'end-file') return;
    this.clearOverlay();
    if (c && e.reason === 'error') {
      this.autoplayer.defer(c);
      this.error = this.failure(e);
      this.retryAt = Date.now() + 3000;
      if (c.row) {
        this.dequeue(c.row);
        this.send(this.error);
      }
    }
    this.endPlay(c, e.reason, e.reason === 'error' ? this.error : null);
    c?.release?.();
    Object.assign(this, { current: null, props: {}, stopping: false, state: 'idle' });
  }
  // Request stop and wait for mpv's end-file event; tick enforces a stop
  // deadline. The cause is what the play's record says ended it.
  stopCurrent(cause) {
    if (!this.current || this.stopping) return;
    this.current.stopCause ??= cause;
    if (this.current.row && this.allowed()) {
      this.dequeue(this.current.row);
      this.current.row = null;
    }
    this.stopping = true;
    this.stopDeadline = Date.now() + 5000;
    this.command(['stop']);
  }
  // The status screen: the bundled still with the overlay drawn on it once it
  // loaded. It is given up after 10 s or when the still ends by itself.
  showSlate() {
    if (this.slateFailed) return;
    if (!this.slate) {
      this.slate = { opened: Date.now() };
      this.props = {};
      this.command(['set_property', 'pause', false]);
      if (!this.command(['loadfile', SLATE_PATH, 'replace', -1, SLATE_OPTIONS])) {
        this.slate = null;
        this.slateFailed = true;
        this.statusScreenError = 'Could not open status screen';
        return;
      }
    }
    if (!this.slate.loaded && Date.now() - this.slate.opened > 10000) {
      this.slateFailed = true;
      this.statusScreenError = 'Status screen did not open';
      this.stopSlate();
    }
    this.drawSlate();
  }
  drawSlate() {
    if (this.slate?.loaded && !this.slate.stopping) this.drawOverlay();
  }
  // Redraw the overlay at most twice a second, over the still or opening media.
  drawOverlay() {
    const now = Date.now();
    if (now - this.lastDraw < 500) return;
    this.lastDraw = now;
    this.overlay = true;
    this.command(slateOverlay(this.view()));
  }
  // The transfer rate from the progress counter, measured over at least a second.
  rate(progress) {
    const at = Date.now(),
      bytes = progress?.bytes,
      m = this.meter;
    if (!Number.isFinite(bytes)) return (this.meter = null);
    if (!m || bytes < m.bytes) return (this.meter = { bytes, at, rate: null }).rate;
    if (at - m.at >= 1000)
      Object.assign(m, { rate: ((bytes - m.bytes) * 1000) / (at - m.at), bytes, at });
    return m.rate;
  }
  // One record per play, for diagnostics: how long it took to prepare and
  // to show its first frame, each stall with what the installation was
  // doing then, and how it ended. The last 30 are kept.
  recordPlay(job, item) {
    const at = Date.now(),
      requested = job.started ?? this.sync?.started ?? at;
    const play = {
      id: this.config.id + '-' + at,
      theater: this.config.name,
      title: displayTitle(item.resolvedTitle || item.relative || item.path || '', 120),
      kind: item.kind ?? null,
      from: item.from ?? null,
      cid: item.cid ?? null,
      autoplay: !!job.autoplay,
      group: !!this.sync,
      requested,
      prepareMs: at - requested,
      opened: at,
      firstFrameMs: null,
      size: null,
      duration: null,
      position: null,
      bitrate: null,
      drops: 0,
      stallCount: 0,
      stallMs: 0,
      // The first 20 stalls; snapshots of the first 10.
      stalls: [],
      ended: null,
    };
    this.plays.push(play);
    if (this.plays.length > 30) this.plays.shift();
    return play;
  }
  // Follow the current play through mpv's events. Waiting for data before the
  // first frame is part of the time to it; after it, a stall.
  followPlay(e) {
    const play = this.current?.play;
    if (!play || play.ended || this.slate) return;
    const at = Date.now(),
      v = e.data;
    if (e.event === 'playback-restart' && play.firstFrameMs == null) {
      play.firstFrameMs = at - play.opened;
      play.title = displayTitle(this.title(), 120) || play.title;
    }
    if (e.event !== 'property-change') return;
    if (e.name === 'file-size' && v > 0) play.size = v;
    if (e.name === 'duration' && v > 0) play.duration = v;
    if (e.name === 'time-pos' && Number.isFinite(v)) play.position = v;
    if (e.name.endsWith('frame-drop-count') && Number.isFinite(v))
      play[e.name] = Math.max(play[e.name] ?? 0, v);
    if (e.name !== 'paused-for-cache' || play.firstFrameMs == null) return;
    if (v === true && !play.stallSince) {
      play.stallSince = at;
      play.stallCount++;
      if (play.stalls.length >= 20) return;
      const cache = this.props['demuxer-cache-state'];
      const stall = {
        at: at - play.opened,
        position: play.position,
        ms: null,
        cacheSeconds: finite(cache?.['cache-duration']),
        inputRate: finite(cache?.['raw-input-rate']),
      };
      play.stalls.push(stall);
      if (play.stalls.length <= 10)
        this.snapshot?.().then(
          (s) => (stall.snapshot = s),
          () => {},
        );
    } else if (v === false) this.closeStall(play, at);
  }
  closeStall(play, at) {
    if (!play.stallSince) return;
    const ms = at - play.stallSince,
      last = play.stalls.at(-1);
    play.stallMs += ms;
    if (last && last.ms == null) last.ms = ms;
    play.stallSince = null;
  }
  endPlay(c, reason, error) {
    const play = c?.play;
    if (!play || play.ended) return;
    const at = Date.now();
    this.closeStall(play, at);
    const ends = { eof: 'finished', error: 'failed', stop: c.stopCause || 'stopped' };
    Object.assign(play, {
      bitrate:
        play.size && play.duration ? Math.round((play.size * 8) / play.duration) : play.bitrate,
      drops: (play['frame-drop-count'] ?? 0) + (play['decoder-frame-drop-count'] ?? 0),
      ended: { at, reason: ends[reason] ?? reason, error: error || null },
    });
    delete play['frame-drop-count'];
    delete play['decoder-frame-drop-count'];
  }
  // What the screen and the status pages show (view.mjs).
  view() {
    return theaterView(this.screenSnapshot());
  }
  clearOverlay() {
    if (!this.overlay) return;
    this.overlay = false;
    this.lastDraw = 0;
    this.command(clearSlate());
  }
  // Clear the overlay and wait for the still's end-file event before opening the next video.
  stopSlate() {
    const s = this.slate;
    if (!s || s.stopping) return;
    s.stopping = true;
    s.stopDeadline = Date.now() + 5000;
    this.overlay = true;
    this.clearOverlay();
    if (!this.command(['stop'])) this.proc?.kill();
  }
  screenSnapshot() {
    const g = this.sync,
      job = this.preparing,
      c = this.current;
    const progress = g?.phase === 'preparing' ? g.progress?.() : job?.progress;
    let state;
    if (!this.playbackAllowed()) state = 'Waiting for MRR';
    else if (g?.phase === 'failed') state = 'Playback unavailable';
    else if (c && this.props['paused-for-cache']) state = 'Buffering stream';
    else if (g?.phase === 'ready')
      state =
        this.syncStatus().phase === 'ready'
          ? 'Waiting for other theaters'
          : 'Waiting for media to become ready';
    else if (g?.phase === 'ended') state = 'Waiting for other theaters to finish';
    else if (c && (this.state === 'opening' || g?.phase === 'opening'))
      state = STREAMS.includes(c.kind) ? 'Opening stream' : 'Opening media';
    else if (progress?.stage && (g?.phase === 'preparing' || !job?.done)) state = progress.stage;
    else if (job || g?.phase === 'preparing') state = 'Resolving media';
    else if (this.error && Date.now() < this.retryAt) state = 'Media unavailable';
    else if (c) state = this.presentationState();
    else state = this.canAutoplay() ? 'Waiting for media' : 'Awaiting requests';
    const cache = c && this.props['demuxer-cache-state'];
    const preparation = g?.preparation?.();
    const seen = g?.seen || c?.seen || job?.seen;
    if (stageFor(state)) seen?.add(stageFor(state));
    const source = (g?.item || preparation?.item || c || job?.item)?.kind || null;
    const playing = !!c && ['playing', 'paused'].includes(state);
    return {
      name: this.config.name,
      title: displayTitle(this.title()) || null,
      state: state[0].toUpperCase() + state.slice(1),
      playing,
      position: playing ? finite(this.props['time-pos']) : null,
      duration: playing ? finite(this.props.duration) : null,
      progress: progress || null,
      rate: STREAMS.includes(source) ? finite(cache?.['raw-input-rate']) : this.rate(progress),
      group: g?.readiness?.() || null,
      cacheSeconds: finite(cache?.['cache-duration']),
      cachePercent: c ? finite(this.props['cache-buffering-state']) : null,
      source,
      queue: this.queueTitles()
        .slice(job?.row || c?.row ? 1 : 0)
        .map((t) => displayTitle(t)),
      // The stages this request has been through, here and in its group.
      seen: new Set([...(preparation?.seen || []), ...(seen || [])]),
      error: state === 'Media unavailable' ? this.error : null,
    };
  }
  // Stop waiting for preparation and prefetch; shared transfers go on for others.
  cancelPrepare() {
    this.preparing?.controller.abort();
    this.preparing?.result?.item?.release?.();
    this.preparing = null;
    this.dropPrefetch();
  }
  dropPrefetch() {
    this.prefetch?.controller.abort();
    this.prefetch?.result?.item?.release?.();
    this.prefetch = null;
  }
  // Prioritize the queue over random autoplay. Audio exclusion applies only to automatic choices.
  choose() {
    const row = this.nextRequest();
    if (row) return { item: row.item, row };
    if (!this.canAutoplay()) return null;
    const item = this.autoplayer.pick(this.library, this.config.autoplayAudio === true);
    return item && { item, row: null, autoplay: true };
  }
  // Start preparing; tick checks on it.
  prepare(candidate) {
    const controller = new AbortController();
    const job = { ...candidate, controller, done: false, started: Date.now() };
    job.seen = new Set();
    const progress = (value) => {
      job.progress = value;
      job.seen.add(stageFor(value.stage));
    };
    progress({ stage: 'Resolving media' });
    job.promise = prepareRequest(job.item, this.library, controller.signal, { progress })
      .then(
        (item) => ({ item }),
        (error) => ({ error }),
      )
      .then((result) => {
        if (controller.signal.aborted) result.item?.release?.();
        job.done = true;
        job.result = result;
        return result;
      });
    return job;
  }
  // A prefetch is used only while it is still for the next item.
  prefetchFits(row) {
    const p = this.prefetch;
    return !!p && !p.result?.error && (p.row?.id || null) === (row?.id || null);
  }
  // Prepare the next title while this one plays. Only library files are
  // fetched ahead; links resolve when they start, so their URLs are fresh.
  updatePrefetch() {
    if (!this.current || this.state !== 'playing' || this.prefetchFits(this.nextRequest())) return;
    this.dropPrefetch();
    const next = this.choose();
    if (next)
      this.prefetch =
        next.item.kind === 'entry'
          ? this.prepare(next)
          : { ...next, deferred: true, controller: new AbortController() };
  }
  // Load what preparation resolved, or report why it failed.
  begin(job) {
    const { item, error } = job.result;
    this.preparing = null;
    if (error) {
      if (job.controller.signal.aborted) return;
      this.recordPlay(job, job.item).ended = {
        at: Date.now(),
        reason: 'not prepared',
        error: error.message,
      };
      if (!job.row) this.autoplayer.defer(job.item);
      this.error = error.message;
      this.retryAt = Date.now() + 5000;
      this.state = 'media unavailable';
      if (job.row) {
        this.dequeue(job.row);
        this.send('Could not prepare ' + job.item.relative + ': ' + error.message);
      }
      return;
    }
    this.current = {
      ...item,
      row: job.row,
      autoplay: job.autoplay || null,
      seen: job.seen || this.sync?.seen || new Set(),
      play: this.recordPlay(job, item),
    };
    Object.assign(this, { stderr: '', props: {}, state: 'opening', lastDraw: 0 });
    this.drawOverlay();
    this.openDeadline = Date.now() + 60000;
    const options =
      isAudioFile(item.relative) && item.kind === 'entry'
        ? AUDIO_VISUALIZER
        : { 'lavfi-complex': '', 'glsl-shaders': '' };
    if (this.command(['loadfile', item.path, 'replace', -1, options])) return;
    this.endPlay(this.current, 'player unavailable');
    this.current.release?.();
    this.current = null;
    this.retryAt = Date.now() + 3000;
    this.proc?.kill();
  }
  // Group membership and the common start are in mrr/groups; the player loads
  // the file paused and runs the group's commands.
  joinSync(id, round, { title = '', queueTitles, progress, readiness, preparation } = {}) {
    this.leaveSync();
    this.cancelPrepare();
    this.stopSlate();
    this.stopCurrent('joined a group');
    this.sync = {
      started: Date.now(),
      id,
      round,
      phase: 'preparing',
      item: null,
      ownsFile: false,
      requestedTitle: title,
      queueTitles,
      progress,
      readiness,
      preparation,
      seen: new Set(),
    };
  }
  stageSync(item, hash) {
    if (this.sync?.phase !== 'preparing') return;
    this.sync.item = item;
    this.sync.hash = hash;
  }
  tickSync() {
    const g = this.sync;
    if (g.phase === 'preparing' && g.item && !this.current) {
      if (this.slate) return this.stopSlate();
      g.phase = 'opening';
      g.ownsFile = true;
      // Pause before opening. The coordinator releases all players together.
      if (!this.command(['set_property', 'pause', true])) {
        g.phase = 'failed';
        g.error = 'Could not pause player';
        return;
      }
      this.begin({ result: { item: g.item }, row: null });
      if (!this.current) g.phase = 'failed';
    } else if (
      ['opening', 'ready'].includes(g.phase) &&
      this.syncStatus().phase !== 'ready' &&
      Date.now() > this.openDeadline
    ) {
      g.phase = 'failed';
      g.error = 'Group media did not become ready before the playback deadline';
      this.stopCurrent('group not ready in time');
    }
    if (g.phase === 'preparing') {
      this.state = 'synchronized: preparing';
      this.showSlate();
    } else if (g.phase === 'ended' && !this.current) this.showSlate();
    else if (['opening', 'ready'].includes(g.phase)) this.drawOverlay();
    else if (g.phase === 'playing' && this.props['paused-for-cache']) this.drawOverlay();
    else if (g.phase === 'playing') this.clearOverlay();
  }
  syncStatus() {
    const g = this.sync;
    if (!g) return null;
    const { pause, seekable: canSeek, duration } = this.props;
    const cacheBuffering = this.props['paused-for-cache'] === true;
    // Ready means loaded and paused, with a seekable timeline or as live media.
    const seekable =
      g.item?.live !== true && canSeek === true && Number.isFinite(duration) && duration > 0;
    const live = STREAMS.includes(g.item?.kind) && (g.item?.live === true || canSeek === false);
    const ready = g.phase === 'ready' && pause === true && (seekable || live);
    const phase = g.phase === 'ready' && !ready ? 'opening' : g.phase;
    const stage =
      phase === 'preparing'
        ? g.progress?.()?.stage || 'Resolving media'
        : cacheBuffering
          ? 'Buffering stream'
          : phase === 'opening'
            ? 'Opening media'
            : phase === 'ready'
              ? 'Waiting for other theaters'
              : phase;
    return {
      phase,
      hash: g.hash || null,
      seekable,
      position: finite(this.props['time-pos']),
      paused: pause === true,
      duration: finite(duration),
      buffering: cacheBuffering,
      error: g.error || null,
      title: displayTitle(this.title(), 120) || null,
      telemetry: memberTelemetry(
        stage,
        phase === 'preparing' ? g.progress?.() : null,
        this.current ? this.props['demuxer-cache-state']?.['cache-duration'] : null,
      ),
    };
  }
  startSync(paused = false) {
    if (this.syncStatus()?.phase !== 'ready' || !this.allowed() || this.headless) return false;
    if (!this.command(['set_property', 'pause', paused])) return false;
    this.sync.phase = 'playing';
    // A paused file may already have produced its first frame during readiness.
    this.sync.hasStarted = paused || this.props['time-pos'] > 0;
    this.clearOverlay();
    this.state = 'playing';
    return true;
  }
  syncPause(paused) {
    return (
      this.sync?.phase === 'playing' &&
      this.allowed() &&
      this.command(['set_property', 'pause', paused])
    );
  }
  syncSeek(position) {
    return (
      this.sync?.phase === 'playing' &&
      this.allowed() &&
      position >= 0 &&
      position < (this.props.duration ?? 0) &&
      this.command(['seek', position, 'absolute+exact'])
    );
  }
  leaveSync() {
    if (!this.sync) return;
    const ownsFile = this.sync.ownsFile;
    this.sync = null;
    this.clearOverlay();
    this.stopSlate();
    if (ownsFile) this.stopCurrent('left the group');
  }
  // Leaves a group and starts random autoplay, unless the room mode forbids
  // autoplay: then what plays now keeps playing.
  shuffle() {
    this.leaveSync();
    if (!this.allowed(this.config.autoplayModes ?? defaultModes)) return false;
    this.autoplayOverride = true;
    this.cancelPrepare();
    this.stopSlate();
    this.stopCurrent('shuffle');
    return true;
  }
  // Called every tick: room rules, stopping, startup, current media,
  // preparation, the status screen, then what plays next.
  tick() {
    if (this.closed) return;
    if (this.headless) {
      this.state = 'headless';
      return;
    }
    const now = Date.now();
    const stuck =
      (this.stopping && now > this.stopDeadline) ||
      (this.slate?.stopping && now > this.slate.stopDeadline);
    if (this.prefetch && !(this.prefetch.row ? this.allowed() : this.canAutoplay()))
      this.dropPrefetch();
    if (!this.playbackAllowed()) {
      if (this.sync)
        Object.assign(this.sync, { phase: 'failed', error: 'MRR mode or connection changed' });
      this.cancelPrepare();
      this.clearOverlay();
      this.stopSlate();
      this.stopCurrent('MRR mode or connection changed');
      if (stuck) this.proc?.kill();
      this.state = 'waiting for MRR';
      return;
    }
    if (this.stopping || this.slate?.stopping) {
      if (stuck) this.proc?.kill();
      return;
    }
    if (!this.proc) return this.start();
    if (this.sync) return this.tickSync();
    if (this.current) {
      if (this.state === 'opening' && now > this.openDeadline) {
        this.error = 'Playback open timed out';
        if (this.current.row) this.send(this.error);
        this.autoplayer.defer(this.current);
        this.stopCurrent('open timed out');
        return;
      }
      if (this.state === 'opening' || this.props['paused-for-cache']) this.drawOverlay();
      else this.clearOverlay();
      return this.updatePrefetch();
    }
    if (now < this.retryAt) return this.showSlate();
    if (!this.preparing) {
      if (this.prefetchFits(this.nextRequest())) {
        this.preparing = this.prefetch.deferred ? this.prepare(this.prefetch) : this.prefetch;
        this.prefetch = null;
      } else {
        this.dropPrefetch();
        const next = this.choose();
        if (next) this.preparing = this.prepare(next);
      }
    }
    const job = this.preparing;
    const waiting = this.canAutoplay() ? 'waiting for media' : 'idle';
    // Do not put a delay in front of a failed preparation.
    if (job?.done && job.result?.error) return this.slate ? this.stopSlate() : this.begin(job);
    if (!this.slateFailed && !job?.done) {
      this.state = job ? 'preparing' : waiting;
      return this.showSlate();
    }
    if (this.slate) return this.stopSlate();
    if (!job?.done) {
      this.state = job ? 'preparing' : waiting;
      return;
    }
    this.command(['set_property', 'pause', false]);
    this.begin(job);
  }
  status() {
    const { window: w, config: c } = this;
    const actual = (Array.isArray(w['display-names']) ? w['display-names'] : []).filter(
      (x) => typeof x === 'string',
    );
    const hwdec = w['hwdec-current'];
    return {
      id: c.id,
      name: c.name,
      state: this.presentationState(),
      current:
        this.current || this.preparing || this.sync ? displayTitle(this.title()) || null : null,
      duration: this.slate ? null : (this.props.duration ?? null),
      position: this.slate ? null : (this.props['time-pos'] ?? null),
      view: this.view(),
      // Where the media playing now comes from.
      from: this.current?.from ?? null,
      statusScreenError: this.statusScreenError || null,
      prefetch: this.prefetch?.item.relative || null,
      queue: this.queueTitles().map((title) => displayTitle(title)),
      display: {
        requested: c.screenName || null,
        index: c.screen,
        actual,
        fullscreen: typeof w.fullscreen === 'boolean' ? w.fullscreen : null,
        mismatch: !!c.screenName && actual.length > 0 && !actual.includes(c.screenName),
      },
      // GPU decoding as mpv reports it for the current video; null with no video.
      decoding:
        this.current && w.vid
          ? /^[a-z0-9-]+$/.test(hwdec ?? '') && hwdec !== 'no'
            ? 'GPU (' + hwdec + ')'
            : 'CPU'
          : null,
      requestsAllowed: !this.headless && this.allowed(),
      autoplay: this.canAutoplay(),
      synchronization: this.sync
        ? { id: this.sync.id, round: this.sync.round, ...this.syncStatus() }
        : null,
      playerRunning: !!this.proc,
      preparing: this.preparing?.item.relative || null,
      diagnostics: this.stderr || null,
      mrr: { url: this.home, connected: this.ready, mode: roomMode(this.session) },
      error: this.error,
    };
  }
  close() {
    this.closed = true;
    this.cancelPrepare();
    this.proc?.kill('SIGTERM');
  }
}

// The configured theaters. Unchanged ones keep running.
export class Players {
  constructor(library, store, options) {
    Object.assign(this, { library, store, options, items: new Map() });
  }
  // Replace only players whose mpv startup options changed; other settings are
  // read live, so saving them does not stop playback. A replaced player's queue carries over.
  apply(config) {
    const ids = new Set(config.theaters.map((t) => t.id));
    for (const [id, t] of this.items)
      if (!ids.has(id)) {
        t.close();
        this.items.delete(id);
      }
    const args = (t) => JSON.stringify(mpvArgs(t));
    for (const c of config.theaters) {
      const old = this.items.get(c.id);
      if (old && args(old.config) === args(c)) {
        old.config = c;
        continue;
      }
      old?.close();
      const player = new Theater(c, this.library, this.store, this.options);
      if (old) player.queue = old.queue;
      player.discovery = () => this.discovery;
      this.items.set(c.id, player);
    }
    const urls = config.mrrUrl && config.theaters.length ? [config.mrrUrl] : [];
    this.options.rooms?.want('theaters', urls);
  }
  tick() {
    for (const p of this.items.values())
      try {
        p.tick();
      } catch (e) {
        p.error = e.message;
      }
  }
  status() {
    return [...this.items.values()].map((p) => p.status());
  }
  // Every theater's plays of the last three hours and those still going, newest first.
  plays() {
    const since = Date.now() - 3 * 3600e3;
    return [...this.items.values()]
      .flatMap((p) => p.plays)
      .filter((x) => !x.ended || x.ended.at > since)
      .sort((a, b) => b.opened - a.opened);
  }
  close() {
    for (const p of this.items.values()) p.close();
  }
}
