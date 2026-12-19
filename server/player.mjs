import { folderPlaylist } from './folder-playback.mjs';
import { defaultModes, permitsMode } from './access-modes.mjs';
import { TransferIntent } from './storage-scheduler.mjs';
// One Theater owns one long-lived mpv process, a persistent queue, MRR session state and asynchronous media preparation. Players manages the collection; cross-installation routing lives in theater-directory.mjs.

import { spawn } from 'node:child_process';
import { catalog, chooseAutoplay, emptyHistory, recordAutoplay, sourceKey } from './autoplay.mjs';
import { displayTitle, playbackState, queueLines, AUDIO_VISUALIZER, playbackMessage } from './playback-display.mjs';
import { SLATE_PATH, SLATE_OPTIONS, slateOverlay, clearSlate } from './intermission.mjs';
import { newTelemetry, recordStage, sampleTelemetry, telemetryView, memberTelemetry } from './status-telemetry.mjs';
import { io } from 'socket.io-client';
import { immutableJSONPatch } from 'immutable-json-patch';
import {
  selectRequest,
  queuedRequest,
  prepareRequest,
  parseCommand,
  searchMedia,
  commandHelp,
  changesPlayback,
  parseSeekTime,
} from './requests.mjs';
// Classify known audio extensions for autoplay filtering and the mpv visualization.
export const isAudioFile = (name) => /\.(mp3|flac|wav|ogg|opus|m4a|aac)$/i.test(name || '');
// Generate the restricted mpv startup options used by both direct playback and the desktop worker.
export function mpvArgs(c) {
  const a = [
    '--idle=yes',
    '--force-window=yes',
    '--osc=no',
    '--no-terminal',
    '--input-ipc-client=fd://3',
    '--hwdec=auto-safe',
    '--af=loudnorm',
    '--alang=eng,en,english',
    '--volume=' + c.volume,
  ];
  // Distinguish each window for the compositor (including KDE window rules).
  // The fullscreen output is a request; actual placement is observed through IPC.
  if (c.id) a.push('--wayland-app-id=rovertheater2-' + c.id, '--title=RoverTheater2-' + c.id);
  if (c.fullscreen) a.push('--fullscreen=yes');
  if (c.screenName) a.push('--screen-name=' + c.screenName, '--fs-screen-name=' + c.screenName);
  else a.push('--screen=' + c.screen, '--fs-screen=' + c.screen);
  if (c.audioDevice) a.push('--audio-device=' + c.audioDevice);
  return a;
}
export class Theater {
  // Initialize independent player state; dependencies can be substituted by tests and the desktop proxy.
  constructor(
    config,
    library,
    store,
    { headless = false, spawnProcess = spawn, connect = io, managedChat = false } = {},
  ) {
    Object.assign(this, {
      config,
      library,
      store,
      headless,
      spawnProcess,
      connectSocket: connect,
      managedChat,
      proc: null,
      closed: false,
      ready: false,
      session: null,
      revision: null,
      current: null,
      preparing: null,
      prefetch: null,
      stopping: false,
      retryAt: 0,
      slate: null,
      slateFailed: false,
      error: null,
      state: 'starting',
      props: {},
      observedDisplay: [],
      observedFullscreen: null,
      videoOutput: {},
      failedAutoplay: new Map(),
      sync: null,
      autoplayOverride: false,
      autoplayHistory: store.autoplayHistory?.(config.id) || emptyHistory(),
      buffer: '',
      stderr: '',
    });
    if (config.enabled && config.mrrUrl) this.connect();
  }
  // A theater without a room may play locally; otherwise both connection and allowed room mode are required.
  allowed(selection = this.config.requestModes) {
    return !this.config.mrrUrl || (this.ready && permitsMode(selection, this.session?.mode));
  }

  canAutoplay() {
    return (this.config.autoplay || this.autoplayOverride) &&
      this.allowed(this.config.autoplayModes ?? defaultModes);
  }

  nextRequest() {
    return this.allowed() ? this.store.queue(this.config.id)[0] : undefined;
  }

  playbackAllowed() {
    if (this.sync) return this.allowed();
    const active = this.current || this.preparing;
    if (active) return active.autoplay ? this.canAutoplay() : this.allowed();
    return this.allowed() || this.canAutoplay();
  }
  // Send bounded bot feedback to the theater's home room.
  send(text) {
    if (this.socket?.connected && this.ready)
      this.socket
        .timeout(10000)
        .emit('chat:send', { text: String(text).slice(0, 2000), bot: true }, () => {});
  }
  announceBot() {
    if (!this.ready || !this.socket?.connected) return;
    this.lastBotAnnouncement = Date.now();
    this.socket.timeout(8000).emit('chat:send', {
      text: JSON.stringify({ p: 'rt2-player/1', theater: this.config.id }), bot: true, hidden: true,
    }, () => {});
  }
  // Connect as spectator, track the session revision, and resynchronize if a patch cannot be applied.
  connect() {
    const s = (this.socket = this.connectSocket(this.config.mrrUrl, {
      transports: ['websocket', 'polling'],
      query: { role: 'spectator' },
      timeout: 15000,
    }));
    let gen = 0;
    const ack = (event, data) =>
      new Promise((resolve, reject) =>
        s
          .timeout(10000)
          .emit(event, data, (err, res = {}) =>
            err || res.error ? reject(err || Error(res.error)) : resolve(res),
          ),
      );
    s.on('connect', async () => {
      const token = ++gen;
      this.ready = false;
      try {
        await ack('nickname:set', { nickname: this.config.name });
        await ack('session:setRole', { role: 'spectator' });
        if (token === gen && s.connected) {
          this.ready = true;
          s.emit('session:resync');
          // Advertise our actual spectator socket as a theater bot, so another
          // installation need not mistake an idle player for a human viewer.
          this.announceBot();
        }
      } catch (e) {
        if (token === gen) this.error = 'MRR handshake: ' + e.message;
      }
    });
    s.on('disconnect', reason => {
      this.lastDisconnect = {at:Date.now(), reason};
      gen++;
      this.ready = false;
      this.session = null;
      this.revision = null;
    });
    s.on('connect_error', (e) => {
      this.error = 'MRR: ' + e.message;
    });
    s.on('session:sync', (session, revision) => {
      this.session = session;
      this.revision = revision;
    });
    s.on('session:patch', ({ revision, operations }) => {
      if (this.session && revision === this.revision + 1) {
        try {
          this.session = immutableJSONPatch(this.session, operations);
          this.revision = revision;
          return;
        } catch {}
      }
      this.session = null;
      this.revision = null;
      s.emit('session:resync');
    });
    s.on('chat:message', (m) => {
      if (this.managedChat || !this.ready || m?.bot || m?.hidden || typeof m?.text !== 'string')
        return;
      try {
        this.handleChat(m.text);
      } catch (e) {
        this.send('Could not process command: ' + e.message);
      }
    });
  }
  // Resolve read-only commands first, then enforce playback availability before mutating state.
  handleChat(text, reply = (msg) => this.send(msg)) {
    const p = this.config.prefix,
      parsed = parseCommand(text, p);
    if (!parsed) return;
    const { cmd, q } = parsed,
      c = this.store.config();
    if (cmd === 'help')
      return reply(
        commandHelp(p) +
          (this.managedChat ? '\n!theaters · !theaters all · !play @ADDRESS <title>' : ''),
      );
    if (cmd === 'find') {
      if (!q) return reply('Usage: ' + p + 'find <title>');
      const matches = searchMedia(q, this.library, c.playback);
      return reply(
        matches.length
          ? matches
              .slice(0, 8)
              .map(
                (x) =>
                  x.relative +
                  ' [' +
                  (x.kind === 'local' ? 'here' : x.kind === 'stream' ? 'stream' : 'shared') +
                  (x.usable === false ? ', approval needed' : '') +
                  ']',
              )
              .join('\n') +
              (matches.length > 8 ? '\n' + matches.length + ' matches; narrow your search.' : '')
          : 'No matching media.',
      );
    }
    if (cmd === 'q' && !q) {
      return reply(queueLines(this.queueTitles()));
    }
    if (cmd === 'contribute') {
      const u = c.contributions;
      return reply(
        u.enabled && u.publicUrl
          ? 'Contribute media: ' + u.publicUrl
          : 'Public contributions are not available here.',
      );
    }
    if (cmd === 'streams')
      return reply(
        (this.library.streams?.() || c.playback.streams)
          .map((x) => x.name + (x.usable === false ? ' (approval needed)' : ''))
          .join(' · ') || 'No stream aliases configured',
      );
    if (cmd === 'now' || cmd === 'info') {
      const fmt = (n) =>
        Number.isFinite(n)
          ? Math.floor(n / 60) + ':' + String(Math.floor(n % 60)).padStart(2, '0')
          : 'N/A';
      return reply(
        this.config.name +
          ': ' +
          this.presentationState() +
          ' / ' +
          (displayTitle(this.title()) || 'nothing playing') +
          ' (' +
          fmt(this.props['time-pos']) +
          ' / ' +
          fmt(this.props.duration) +
          ')' +
          (cmd === 'info'
            ? ' | ' +
              this.library.local().length +
              ' attached files | ' +
              (this.library.remoteOriginals?.().length ?? 0) +
              ' remote originals | ' +
              this.library.shared().length +
              ' shared entries | ' +
              this.queueTitles().length +
              ' queued | ' +
              (this.library.streams?.() || c.playback.streams).length +
              ' streams'
            : ''),
      );
    }
    if (!changesPlayback(cmd, q)) return;
    if (!this.allowed() || this.headless) return reply('Theater unavailable: ' + this.state);
    if (cmd === 'shuffle') { this.shuffle(); return reply('Independent autoplay.'); }
    if (cmd === 'seek') {
      const position = parseSeekTime(q);
      if (!this.current || this.stopping || this.props.seekable !== true ||
          !Number.isFinite(this.props.duration) || position >= this.props.duration)
        return reply('No seekable media at that position.');
      return reply(this.command(['seek', position, 'absolute+exact'])
        ? 'Seeking to ' + position + ' seconds.' : 'Player unavailable.');
    }
    if (cmd === 'pause' || cmd === 'resume') {
      if (!this.current || this.stopping || this.state !== 'playing')
        return reply('Nothing is playing.');
      if (!this.command(['set_property', 'pause', cmd === 'pause']))
        return reply('Player unavailable.');
      return reply(cmd === 'pause' ? 'Paused.' : 'Resumed.');
    }
    // Cancel the pending request and current media without removing unrelated queued requests.
    if (cmd === 'skip') {
      const had =
        this.current ||
        this.preparing ||
        this.store.queue(this.config.id).some((x) => x.immediate);
      if (this.slate) this.stopSlate();
      if (this.preparing?.row) this.store.removeRequest(this.preparing.row.id);
      if (!this.current && !this.preparing) {
        const first = this.nextRequest();
        if (first?.immediate) this.store.removeRequest(first.id);
      }
      this.cancelPrepare();
      this.stopCurrent();
      return reply(had ? 'Skipping.' : 'Nothing to skip.');
    }
    const playlist = cmd !== 'youtube' && folderPlaylist(q, this.library, this.discovery?.());
    const items = playlist || [selectRequest(q, this.library, c.playback, { youtube: cmd === 'youtube' })];
    const immediate = cmd !== 'q';
    this.store.enqueuePlaylist(this.config.id, items, immediate);
    if (immediate) {
      this.cancelPrepare();
      this.stopCurrent();
    }
    reply(playbackMessage(immediate ? 'preparing' : 'queued', playlist ? items.length + ' shuffled files' : items[0].relative));
  }
  queueTitles() {
    if (this.sync?.queueTitles) return this.sync.queueTitles();
    return this.store.queue(this.config.id).map((row) => queuedRequest(row)?.relative || 'Unavailable request');
  }
  presentationState() {
    return playbackState({ state: this.state, sync: this.sync, props: this.props, current: this.current });
  }
  // Prefer mpv's reported media title for URLs/streams, otherwise use the resolved library title.
  title() {
    return this.props['media-title'] && ['youtube', 'stream', 'url'].includes(this.current?.kind)
      ? this.props['media-title']
      : this.current?.resolvedTitle || this.current?.relative || this.preparing?.result?.item?.resolvedTitle || this.preparing?.item.relative || this.sync?.item?.resolvedTitle || this.sync?.item?.relative || this.sync?.requestedTitle || null;
  }
  // Spawn mpv (or the desktop-worker proxy) and parse newline-delimited JSON IPC events on fd 3.
  start() {
    if (this.proc || this.closed || this.headless || Date.now() < this.retryAt) return;
    this.state = 'starting player';
    this.stderr = '';
    this.buffer = '';
    this.slateFailed = false;
    let child;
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
    child.stderr?.on('data', (d) => {
      this.stderr = (this.stderr + d).slice(-2000);
    });
    const ipc = child.stdio[3];
    ipc?.setEncoding('utf8');
    ipc?.on('data', (d) => {
      if (this.proc !== child) return;
      this.buffer += d;
      if (this.buffer.length > 1048576) {
        child.kill();
        return;
      }
      let i;
      while ((i = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        try {
          this.event(JSON.parse(line));
        } catch {}
      }
    });
    ipc?.on('error', (e) => {
      if (this.proc === child) {
        this.error = 'mpv IPC: ' + e.message;
        child.kill();
      }
    });
    child.on('error', (e) => {
      this.error = 'mpv: ' + e.message;
    });
    child.on('close', (code, signal) => {
      if (this.proc !== child) return;
      this.proc = null;
      if (this.sync) { this.sync.phase = 'failed'; this.sync.error = 'Player exited'; }
      this.cancelPrepare();
      this.current?.release?.();
      this.current = null;
      this.slate = null;
      this.waitingOverlay = false;
      this.lastWaitingDraw = 0;
      this.stopping = false;
      this.props = {};
      this.observedDisplay = [];
      this.observedFullscreen = null;
      this.videoOutput = {};
      this.retryAt = Date.now() + 5000;
      if (!this.closed) {
        this.state = 'player stopped';
        this.error = 'mpv exited (' + (code ?? signal) + ') ' + this.stderr.trim();
      }
    });
    child.once('spawn', () => {
      if (this.proc === child) {
        // mpv's terminal is disabled. Request bounded warning/error events
        // over IPC so a failed video output is distinguishable from audio-only playback.
        this.command(['request_log_messages', 'warn']);
        for (const [i, p] of [
          'duration',
          'time-pos',
          'pause',
          'paused-for-cache',
          'cache-buffering-state',
          'demuxer-cache-state',
          'media-title',
          'display-names',
          'fullscreen',
          'seekable',
          'vo-configured',
          'current-vo',
          'vid',
          'video-out-params',
        ].entries())
          this.command(['observe_property', i, p]);
      }
    });
  }
  // Send an mpv IPC command; success here means it was written, not that mpv has executed it.
  command(command, requestId) {
    const ipc = this.proc?.stdio[3];
    if (!ipc?.writable) return false;
    try {
      ipc.write(JSON.stringify({ command, ...(requestId === undefined ? {} : { request_id: requestId }) }) + '\n');
      return true;
    } catch {
      return false;
    }
  }
  // Drive playback state from asynchronous mpv events, separating internal slate events from real media.
  event(e) {
    // Window properties survive media changes and intermission overlays.
    if (e.event === 'property-change' && e.name === 'display-names')
      this.observedDisplay = Array.isArray(e.data) ? e.data.filter((x) => typeof x === 'string') : [];
    if (e.event === 'property-change' && e.name === 'fullscreen')
      this.observedFullscreen = typeof e.data === 'boolean' ? e.data : null;
    if (e.event === 'property-change' &&
        ['vo-configured', 'current-vo', 'vid', 'video-out-params'].includes(e.name)) {
      // These observations belong to the live mpv process, not the transient
      // queue item or slate. Do not discard them when loading a new file.
      this.videoOutput[e.name] = e.name === 'video-out-params' && e.data
        ? { w: e.data.w, h: e.data.h }
        : e.data ?? null;
    }
    if (e.event === 'log-message') {
      if (['fatal', 'error', 'warn'].includes(e.level))
        this.stderr = (this.stderr + ' ' + String(e.prefix || '') + ': ' + String(e.text || '')).slice(-2000);
      return;
    }
    if (e.event === 'rt2-diagnostic') {
      this.stderr = (this.stderr + ' ' + e.message).slice(-2000);
      return;
    }
    if (e.event === 'rt2-error') {
      this.error = e.message;
      this.stderr = (this.stderr + ' ' + e.message).slice(-2000);
      return;
    }
    if (this.slate) {
      if (e.event === 'file-loaded' && !this.slate.stopping) {
        this.slate.loaded = true;
        this.slate.started = Date.now();
        this.slate.lastDraw = 0;
        this.drawSlate();
      }
      if (e.event === 'end-file') {
        const failed = !this.slate.stopping;
        this.command(clearSlate());
        this.slate = null;
        this.props = {};
        if (failed) {
          this.slateFailed = true;
          this.statusScreenError = 'Status image ended unexpectedly; continuing playback';
        }
        this.state = 'idle';
      }
      return;
    }
    if (e.event === 'property-change') this.props[e.name] = e.data;
    // Group playback owns the loaded file while preparing and playing. A previous
    // independently playing file may still be stopping, so distinguish it.
    if (this.sync?.ownsFile && !this.stopping) {
      if (e.event === 'file-loaded' && this.sync.phase === 'opening') {
        this.sync.phase = 'ready';
        this.state = 'synchronized: ready';
        // Query explicitly: mpv may not emit a new property-change if a value
        // happens to be identical to that of the preceding file.
        for (const [i, prop] of ['pause', 'seekable', 'duration', 'time-pos'].entries())
          this.command(['get_property', prop], 9001 + i);
      }
      if (e.error === 'success' && Number.isInteger(e.request_id) &&
          e.request_id >= 9001 && e.request_id <= 9004)
        this.props[['pause', 'seekable', 'duration', 'time-pos'][e.request_id - 9001]] = e.data;
      if (e.event === 'playback-restart') {
        if (this.sync.phase === 'playing') this.sync.hasStarted = true;
        this.state = this.sync.phase === 'playing' ? 'playing' : 'synchronized: ready';
        return;
      }
      if (e.event === 'end-file') {
        this.sync.phase = e.reason === 'eof' && this.sync.phase === 'playing' ? 'ended' : 'failed';
        this.sync.error = this.sync.phase === 'failed'
          ? 'Playback failed: ' + (e.file_error || e.error || e.reason || 'unknown')
          : null;
      }
    }
    // Remove a queued row only once actual playback begins, not when downloading or opening starts.
    if (e.event === 'playback-restart' && this.current && !this.stopping) {
      this.state = 'playing';
      if(this.current.autoplay && !this.current.autoplayRecorded){
        const history=recordAutoplay(this.autoplayHistory,this.current.autoplay);
        this.store.saveAutoplayHistory?.(this.config.id,history);
        this.autoplayHistory=history;
        this.current.autoplayRecorded=true;
      }
      this.clearWaitingOverlay();
      this.error = null;
      this.slateFailed = false;
      this.statusScreenError = null;
      if (this.current.row) {
        this.store.removeRequest(this.current.row.id);
        this.current.row = null;
        this.send(playbackMessage('playing', this.title()));
      }
    }
    if (e.event === 'end-file') {
      this.clearWaitingOverlay();
      if (this.current) {
        this.lastPlaybackEnd = {at:Date.now(), title:displayTitle(this.title()), reason:e.reason,
          position:this.props['time-pos'] ?? null, duration:this.props.duration ?? null,
          requestedStop:this.stopping, roomAvailable:this.playbackAllowed()};
        if (e.reason === 'error') {
          this.deferAutoplay(this.current);
          this.error = 'Playback failed: ' + (e.file_error || e.error || 'unknown');
          this.retryAt = Date.now() + 3000;
          if (this.current.row) {
            this.store.removeRequest(this.current.row.id);
            this.send(this.error);
          }
        }
      }
      this.current?.release?.();
      this.current = null;
      this.props = {};
      this.stopping = false;
      this.state = 'idle';
    }
  }
  // Request stop and wait for mpv's end-file event; tick enforces a stop deadline.
  stopCurrent() {
    if (this.current && !this.stopping) {
      if (this.current.row && this.allowed()) {
        this.store.removeRequest(this.current.row.id);
        this.current.row = null;
      }
      this.stopping = true;
      this.stopDeadline = Date.now() + 5000;
      this.command(['stop']);
    }
  }
  // Load the bundled silent still in the same player, then draw the ASS overlay when mpv reports it loaded.
  startSlate() {
    if (this.slate || this.slateFailed) return;
    this.slate = { opened: Date.now(), loaded: false, lastDraw: 0 };
    this.props = {};
    this.command(['set_property', 'pause', false]);
    if (!this.command(['loadfile', SLATE_PATH, 'replace', -1, SLATE_OPTIONS])) {
      this.slate = null;
      this.slateFailed = true;
      this.statusScreenError = 'Could not open status screen';
    }
  }
  // Update the overlay at a bounded rate with the upcoming title and remaining time.
  drawSlate() {
    const s = this.slate;
    if (!s?.loaded || s.stopping) return;
    const now = Date.now();
    if (now - s.lastDraw < 500) return;
    s.lastDraw = now;
    this.sampleStatus();
    this.command(
      slateOverlay({
        ...this.screenSnapshot(),
      }),
    );
  }
  // The actual playback state is the source for both the display and operator UI.
  screenSnapshot() {
    const g = this.sync, job = this.preparing;
    const progress = g?.phase === 'preparing' ? g.progress?.() : job?.progress;
    const group = g?.readiness?.() || null;
    let state;
    if (!this.playbackAllowed()) state = 'Waiting for MRR';
    else if (g?.phase === 'failed') state = 'Playback unavailable';
    else if (this.current && this.props['paused-for-cache']) state = 'Buffering stream';
    else if (g?.phase === 'ready') state = this.syncStatus()?.phase === 'ready' ? 'Waiting for other theaters' : 'Waiting for media to become ready';
    else if (g?.phase === 'ended') state = 'Waiting for other theaters to finish';
    else if (this.current && (this.state === 'opening' || g?.phase === 'opening')) state = ['youtube','url','stream'].includes(this.current.kind) ? 'Opening stream' : 'Opening media';
    else if (progress?.stage && (g?.phase === 'preparing' || !job?.done)) state = progress.stage;
    else if (job || g?.phase === 'preparing') state = 'Resolving media';
    else if (this.error && Date.now() < this.retryAt) state = 'Media unavailable';
    else if (this.current) state = this.presentationState();
    else state = this.canAutoplay() ? 'Waiting for media' : 'Awaiting requests';
    const cache = this.current && this.props['demuxer-cache-state'];
    const cacheSeconds = cache && Number.isFinite(cache['cache-duration']) ? cache['cache-duration'] : null;
    const speed = cache && Number.isFinite(cache['raw-input-rate']) ? cache['raw-input-rate'] : null;
    const cachePercent = this.current && Number.isFinite(this.props['cache-buffering-state']) ? this.props['cache-buffering-state'] : null;
    const item = g?.item || g?.preparation?.()?.item || this.current || job?.item;
    const telemetry = g?.telemetry || this.current?.telemetry || job?.telemetry;
    const queue = this.queueTitles().slice(this.preparing?.row || this.current?.row ? 1 : 0);
    const sharedEvents = g?.preparation?.()?.events || [];
    return { name: this.config.name, title: displayTitle(this.title()) || null,
      state, progress: progress || null, group, cacheSeconds, speed, cachePercent,
      source: item?.kind || null, queue: queue.map(t => displayTitle(t)),
      ...telemetryView(telemetry), preparationEvents: sharedEvents,
      next: displayTitle(this.queueTitles()[this.preparing?.row || this.current?.row ? 1 : 0]) || null,
      elapsed: Math.max(0, Math.floor((Date.now() - (g?.created || job?.created || this.current?.requestedAt || Date.now())) / 1000)),
      error: state === 'Media unavailable' ? 'Could not prepare media. Retrying playback.' : null };
  }
  screenStatus() { return this.screenSnapshot().state; }
  sampleStatus() {
    const telemetry = this.sync?.telemetry || this.current?.telemetry || this.preparing?.telemetry;
    if (telemetry) sampleTelemetry(telemetry, this.screenSnapshot());
  }
  drawWaitingOverlay() {
    const now = Date.now();
    if (now - (this.lastWaitingDraw || 0) < 500) return;
    this.lastWaitingDraw = now;
    this.waitingOverlay = true;
    this.sampleStatus();
    this.command(slateOverlay(this.screenSnapshot()));
  }
  clearWaitingOverlay() {
    if (!this.waitingOverlay) return;
    this.waitingOverlay = false;
    this.lastWaitingDraw = 0;
    this.command(clearSlate());
  }
  // Clear overlay graphics and wait for the still's end-file event before opening the next video.
  stopSlate() {
    const s = this.slate;
    if (!s || s.stopping) return;
    s.stopping = true;
    s.stopDeadline = Date.now() + 5000;
    this.clearWaitingOverlay();
    this.command(clearSlate());
    if (!this.command(['stop'])) this.proc?.kill();
  }
  // Abandon this theater's preparation/prefetch waiters; shared background downloads may continue.
  cancelPrepare() {
    this.preparing?.controller.abort();
    this.preparing?.result?.item?.release?.();
    this.preparing = null;
    this.prefetch?.controller.abort();
    this.prefetch?.result?.item?.release?.();
    this.prefetch = null;
  }
  // Remember failing automatic sources briefly rather than repeatedly selecting
  // the same unavailable file. Explicit requests are never filtered by this map.
  autoplayKey(item) {
    return item.autoplaySource || sourceKey(item);
  }
  deferAutoplay(item) {
    if (item && !item.row) this.failedAutoplay.set(this.autoplayKey(item), Date.now() + 60000);
  }
  // Prioritize the persistent queue over random autoplay. Audio exclusion applies only to automatic choices.
  choose() {
    const row = this.nextRequest();
    if (row) {
      const item = queuedRequest(row);
      if (!item) {
        this.store.removeRequest(row.id);
        this.send('Queued source unavailable');
        return null;
      }
      return { item, row };
    }
    if (!this.canAutoplay()) return null;
    const now=Date.now();
    for(const [key,until] of this.failedAutoplay)if(until<=now)this.failedAutoplay.delete(key);
    const groups=catalog(this.library,this.config.autoplayAudio===true,isAudioFile);
    return chooseAutoplay(groups,this.autoplayHistory,this.failedAutoplay,this.otherTitles?.()||new Set());
  }
  // Start asynchronous source resolution; tick polls the job without blocking other theaters.
  prepare(candidate,priority=candidate.row?.immediate?'playback':candidate.row?'queued':'autoplay') {
    const controller = new AbortController(),
      job = { ...candidate, controller, intent:new TransferIntent(priority), done: false, created: Date.now() };
    job.telemetry = newTelemetry();
    job.progress = { stage: 'Resolving media' };
    recordStage(job.telemetry, job.progress.stage);
    job.promise = prepareRequest(job.item, this.library, controller.signal, { intent:job.intent, progress: (value) => { job.progress = value; recordStage(job.telemetry, value.stage); } })
      .then(
        (item) => ({ item }),
        (error) => ({ error }),
      )
      .then((result) => {
        if(controller.signal.aborted)result.item?.release?.();
        job.done = true;
        job.result = result;
        return result;
      });
    return job;
  }
  // Prepare the next remote or NAS title during playback; reuse the job until the queue head changes.
  updatePrefetch() {
    if (!this.store.config().playback.prefetch || !this.current || this.state !== 'playing') return;
    const row = this.nextRequest();
    if (
      this.prefetch &&
      (row?.id || null) === (this.prefetch.row?.id || null) &&
      !this.prefetch.result?.error
    )
      return;
    this.prefetch?.controller.abort();
    this.prefetch?.result?.item?.release?.();
    this.prefetch = null;
    const next = this.choose();
    if(next) this.prefetch = (['shared','original'].includes(next.item.kind) || next.item.path?.startsWith('nas:'))
      ? this.prepare(next,'prefetch') : { ...next, deferred: true, controller: new AbortController() };
  }
  // Handle preparation failure or tell the same mpv process to load the resolved file/URL.
  begin(job) {
    const { item, error } = job.result;
    this.preparing = null;
    if (error) {
      if (job.controller.signal.aborted) return;
      if (!job.row) this.deferAutoplay(job.item);
      this.error = error.message;
      this.retryAt = Date.now() + 5000;
      this.state = 'media unavailable';
      if (job.row) {
        this.store.removeRequest(job.row.id);
        this.send('Could not prepare ' + job.item.relative + ': ' + error.message);
      }
      return;
    }
    this.current = { ...item, row: job.row, autoplay: job.autoplay || null, autoplaySource: job.autoplay ? sourceKey(job.item) : null, opened: Date.now(), telemetry: job.telemetry || this.sync?.telemetry || newTelemetry(), requestedAt: job.created || this.sync?.created || Date.now() };
    this.stderr = '';
    this.props = {};
    this.state = 'opening';
    this.lastWaitingDraw = 0;
    this.drawWaitingOverlay();
    this.openDeadline = Date.now() + 60000;
    const opts =
      isAudioFile(item.relative) && ['local', 'shared', 'original'].includes(item.kind)
        ? { 'lavfi-complex': AUDIO_VISUALIZER }
        : { 'lavfi-complex': '' };
    if (!this.command(['loadfile', item.path, 'replace', -1, opts])) {
      this.current?.release?.();
      this.current = null;
      this.retryAt = Date.now() + 3000;
      this.proc?.kill();
    }
  }
  // The room coordinator owns group membership and the readiness barrier.
  // The player only manages its local paused file and timed transport commands.
  joinSync(id, round, { title = '', queueTitles = null, progress = null, readiness = null, preparation = null } = {}) {
    this.leaveSync();
    this.cancelPrepare();
    this.stopSlate();
    this.stopCurrent();
    this.sync = { id, round, phase: 'preparing', item: null, ownsFile: false, requestedTitle: title, queueTitles, progress, readiness, preparation, telemetry: newTelemetry(), created: Date.now() };
  }

  stageSync(item, hash) {
    if (!this.sync || this.sync.phase !== 'preparing') return;
    this.sync.item = item;
    this.sync.hash = hash;
  }

  tickSync() {
    const g = this.sync;
    if (g.phase === 'preparing' && g.item && !this.current) {
      if (this.slate) { this.stopSlate(); return; }
      g.phase = 'opening';
      g.ownsFile = true;
      // Pause before opening. The coordinator releases all players together.
      if (!this.command(['set_property', 'pause', true])) {
        g.phase = 'failed';
        g.error = 'Could not pause player';
        return;
      }
      // Each mpv reader owns an independent lease; the group keeps its
      // preparation lease until all members have finished the round.
      const item={...g.item,release:this.library.storage?.acquireLease(g.item.path)};
      this.begin({ result: { item }, row: null });
      if (!this.current) g.phase = 'failed';
    } else if (['opening', 'ready'].includes(g.phase) &&
        this.syncStatus()?.phase !== 'ready' && Date.now() > this.openDeadline) {
      g.phase = 'failed';
      g.error = 'Group media did not become ready before the playback deadline';
      this.stopCurrent();
    }
    if (g.phase === 'preparing') {
      this.state = 'synchronized: preparing';
      if (!this.current && !this.slate && !this.slateFailed) this.startSlate();
      if (this.slate && !this.slate.loaded && Date.now() - this.slate.opened > 10000) {
        this.slateFailed = true;
        this.stopSlate();
      }
      this.drawSlate();
    } else if (['opening', 'ready'].includes(g.phase)) {
      this.drawWaitingOverlay();
    } else if (g.phase === 'playing') {
      if (this.props['paused-for-cache']) this.drawWaitingOverlay();
      else this.clearWaitingOverlay();
    } else if (g.phase === 'ended' && !this.current) {
      if (!this.slate && !this.slateFailed) this.startSlate();
      this.drawSlate();
    }
  }

  syncStatus() {
    const g = this.sync;
    if (!g) return null;
    // A file-loaded event alone is insufficient: the file must have finite
    // duration, be paused, and be seekable before the barrier can open.
    const seekable = g.item?.live !== true && this.props.seekable === true &&
      Number.isFinite(this.props.duration) && this.props.duration > 0;
    // Files must have a seekable timeline. A network stream can instead
    // join the common-start barrier as live playback without drift correction.
    const live = ['youtube', 'url', 'stream'].includes(g.item?.kind) &&
      (g.item?.live === true || this.props.seekable === false);
    const ready = g.phase === 'ready' && this.props.pause === true && (seekable || live);
    return {
      phase: g.phase === 'ready' && !ready ? 'opening' : g.phase,
      hash: g.hash || null,
      seekable,
      position: Number.isFinite(this.props['time-pos']) ? this.props['time-pos'] : null,
      paused: this.props.pause === true,
      duration: Number.isFinite(this.props.duration) ? this.props.duration : null,
      buffering: this.props['paused-for-cache'] === true,
      error: g.error || null,
      title: displayTitle(this.title(), 120) || null,
      telemetry: memberTelemetry(g.phase === 'preparing' ? g.progress?.()?.stage || 'Resolving media' : this.props['paused-for-cache'] ? 'Buffering stream' : g.phase === 'opening' || (g.phase === 'ready' && !ready) ? 'Opening media' : g.phase === 'ready' ? 'Waiting for other theaters' : g.phase, g.phase === 'preparing' ? g.progress?.() : null, this.current ? this.props['demuxer-cache-state']?.['cache-duration'] : null),
    };
  }

  startSync(paused = false) {
    if (!this.sync || this.syncStatus()?.phase !== 'ready' || !this.allowed() || this.headless)
      return false;
    if (!this.command(['set_property', 'pause', paused])) return false;
    this.sync.phase = 'playing';
    // A paused file may already have produced its first frame during readiness.
    this.sync.hasStarted = paused || this.props['time-pos'] > 0;
    this.clearWaitingOverlay();
    this.state = 'playing';
    return true;
  }

  syncPause(paused) {
    if (this.sync?.phase === 'playing' && this.allowed())
      return this.command(['set_property', 'pause', paused]);
    return false;
  }

  syncSeek(position) {
    if (this.sync?.phase === 'playing' && this.allowed() && Number.isFinite(position) &&
        position >= 0 && position < (this.props.duration ?? 0))
      return this.command(['seek', position, 'absolute+exact']);
    return false;
  }

  leaveSync() {
    if (!this.sync) return;
    const ownsFile = this.sync.ownsFile;
    this.sync = null;
    this.clearWaitingOverlay();
    this.stopSlate();
    if (ownsFile) this.stopCurrent();
  }

  shuffle() {
    this.leaveSync();
    this.autoplayOverride = true;
    this.cancelPrepare();
    this.stopSlate();
    this.stopCurrent();
  }

  // Advance the state machine: restrictions, stop deadlines, startup, current media, preparation, optional intermission, then next playback.
  tick() {
    if (this.closed) return;
    if (this.ready && Date.now() - (this.lastBotAnnouncement || 0) > 60000) this.announceBot();
    if (!this.config.enabled || this.headless) {
      this.state = this.headless ? 'headless' : 'disabled';
      return;
    }
    if (this.prefetch && !(this.prefetch.row ? this.allowed() : this.canAutoplay())) {
      this.prefetch.controller.abort();
      this.prefetch.result?.item?.release?.();
      this.prefetch = null;
    }
    if (!this.playbackAllowed()) {
      if (this.sync) { this.sync.phase = 'failed'; this.sync.error = 'MRR mode or connection changed'; }
      this.cancelPrepare();
      this.clearWaitingOverlay();
      this.stopSlate();
      this.stopCurrent();
      if (
        (this.stopping && Date.now() > this.stopDeadline) ||
        (this.slate?.stopping && Date.now() > this.slate.stopDeadline)
      )
        this.proc?.kill();
      this.state = 'waiting for MRR';
      return;
    }
    if (this.stopping) {
      if (Date.now() > this.stopDeadline) this.proc?.kill();
      return;
    }
    if (this.slate?.stopping) {
      if (Date.now() > this.slate.stopDeadline) this.proc?.kill();
      return;
    }
    if (!this.proc) {
      this.start();
      return;
    }
    if (this.sync) {
      this.tickSync();
      return;
    }
    if (this.current) {
      if (this.state === 'opening' && Date.now() > this.openDeadline) {
        this.error = 'Playback open timed out';
        if (this.current.row) this.send(this.error);
        this.deferAutoplay(this.current);
        this.stopCurrent();
      } else {
        if (this.state === 'opening' || this.props['paused-for-cache']) this.drawWaitingOverlay();
        else this.clearWaitingOverlay();
        this.updatePrefetch();
      }
      return;
    }
    if (Date.now() < this.retryAt) {
      if (!this.slate && !this.slateFailed) this.startSlate();
      this.drawSlate();
      return;
    }
    if (!this.preparing) {
      const row = this.nextRequest();
      if (
        this.prefetch &&
        !this.prefetch.result?.error &&
        (this.prefetch.row?.id || null) === (row?.id || null)
      ) {
        this.preparing = this.prefetch.deferred ? this.prepare(this.prefetch) : this.prefetch;
        this.preparing.intent?.promote(this.preparing.row?.immediate?'playback':this.preparing.row?'queued':'autoplay');
        this.prefetch = null;
      } else {
        this.prefetch?.controller.abort();
    this.prefetch?.result?.item?.release?.();
        this.prefetch = null;
        const next = this.choose();
        if (next) this.preparing = this.prepare(next);
      }
    }
    const job = this.preparing,
      now = Date.now();
    // Do not put a delay in front of a failed preparation.
    if (job?.done && job.result?.error) {
      if (this.slate) {
        this.stopSlate();
        return;
      }
      this.begin(job);
      return;
    }
    const waiting = !!job && !job.done, idle = !job;
    if (!this.slateFailed && (waiting || idle)) {
      this.state = idle ? (this.canAutoplay() ? 'waiting for media' : 'idle') : 'preparing';
      if (!this.slate) this.startSlate();
      if (this.slate && !this.slate.loaded && now - this.slate.opened > 10000) {
        this.slateFailed = true;
        this.statusScreenError = 'Status screen did not open';
        this.stopSlate();
      }
      this.drawSlate();
      return;
    }
    if (this.slate) {
      this.stopSlate();
      return;
    }
    if (job) {
      if (job.done) {
        this.command(['set_property', 'pause', false]);
        this.begin(job);
      } else this.state = 'preparing ' + job.item.kind;
      return;
    }
    this.state = this.canAutoplay() ? 'waiting for media' : 'idle';
  }
  // Return serializable playback progress, queue, connectivity and intermission state for the UI.
  status() {
    return {
      id: this.config.id,
      name: this.config.name,
      state: this.presentationState(),
      openedAt: this.current?.opened ?? null,
      current: this.current || this.preparing || this.sync ? displayTitle(this.title()) || null : null,
      duration: this.slate ? null : (this.props.duration ?? null),
      position: this.slate ? null : (this.props['time-pos'] ?? null),
      statusScreen: this.slate || this.waitingOverlay
        ? this.screenSnapshot()
        : null,
      statusScreenError: this.statusScreenError || null,
      prefetch: this.prefetch?.item.relative || null,
      queue: this.queueTitles().map((title) => displayTitle(title)),
      display: {
        requested: this.config.screenName || null,
        index: this.config.screen,
        fullscreenRequested: this.config.fullscreen,
        actual: this.observedDisplay,
        fullscreen: this.observedFullscreen,
        mismatch: !!this.config.screenName && this.observedDisplay.length > 0 &&
          !this.observedDisplay.includes(this.config.screenName),
      },
      videoOutput: { ...this.videoOutput },
      requestsAllowed: !this.headless && this.allowed(),
      autoplay: this.canAutoplay(),
      synchronization: this.sync ? { id: this.sync.id, round: this.sync.round, ...this.syncStatus() } : null,
      playerRunning: !!this.proc,
      preparing: this.preparing?.item.relative || null,
      diagnostics: this.stderr || null,
      lastPlaybackEnd: this.lastPlaybackEnd ?? null,
      mrr: { url: this.config.mrrUrl, connected: this.ready, mode: this.session?.mode ?? null,
        lastDisconnect:this.lastDisconnect ?? null },
      error: this.error,
    };
  }
  // Cancel waiters, disconnect the spectator and stop the owned process.
  close() {
    this.closed = true;
    this.cancelPrepare();
    this.socket?.disconnect();
    this.proc?.kill('SIGTERM');
  }
}
// Reconcile enabled/configured theaters while retaining unchanged instances and their queues.
export class Players {
  constructor(library, store, options) {
    Object.assign(this, { library, store, options, items: new Map() });
  }
  // Replace only players whose theater configuration changed; queues remain in SQLite.
  apply(config) {
    const ids = new Set(config.theaters.map((t) => t.id));
    for (const [id, t] of this.items)
      if (!ids.has(id)) {
        t.close();
        this.items.delete(id);
      }
    for (const c of config.theaters) {
      const old = this.items.get(c.id);
      if (old && JSON.stringify(old.config) === JSON.stringify(c)) continue;
      old?.close();
      const player = new Theater(c, this.library, this.store, this.options);
      player.discovery = () => this.discovery;
      player.otherTitles = () => new Set([...this.items.values()]
        .filter((t) => t !== player)
        .flatMap((t) => [t.current?.relative, t.preparing?.item.relative, t.prefetch?.item.relative])
        .concat(this.remoteTitles?.(player) || [])
        .filter(Boolean));
      this.items.set(c.id, player);
    }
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
  close() {
    for (const p of this.items.values()) p.close();
  }
}
