// mpv: its startup options, the properties a theater follows, and the
// process with its JSON IPC on fd 3.

// Window and video properties outlive the file they were reported for: mpv
// does not repeat an unchanged value when the next file loads.
export const WINDOW = ['display-names', 'fullscreen', 'vid', 'hwdec-current'];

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
export const QUERIED = ['pause', 'seekable', 'duration', 'time-pos'];

export const finite = (n) => (Number.isFinite(n) ? n : null);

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

export class TheaterProcess {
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
}
