// One theater as the screen and both status pages draw it (PLAN.md 1.3 item 1):
// name, title, one status line, a bar, the preparation stages and what is next.
// No Node imports: the web pages import this module too.

export const STAGE_NAMES = {
  search: 'Search',
  resolve: 'Resolve',
  connect: 'Connect',
  download: 'Download',
  verify: 'Verify',
  open: 'Open',
  buffer: 'Buffer',
  sync: 'Sync',
};
export const STAGE_COLORS = {
  search: '#FF6A00',
  resolve: '#16D65A',
  connect: '#00C9A7',
  download: '#1E8CFF',
  verify: '#FFC107',
  open: '#A54BFF',
  buffer: '#00B4FF',
  sync: '#FF2D95',
  failed: '#FF3B3B',
  playing: '#FFFFFF',
};
const FILE_STAGES = ['resolve', 'connect', 'download', 'verify', 'open'];
const STREAM_STAGES = ['search', 'resolve', 'open', 'buffer'];
export const STREAMS = ['youtube', 'url', 'stream'];

// The stage a status text belongs to.
export function stageFor(state) {
  if (/unavailable|failed/i.test(state)) return 'failed';
  if (/waiting for other theaters/i.test(state)) return 'sync';
  if (/buffer/i.test(state)) return 'buffer';
  if (/opening|become ready|starting playback|media ready/i.test(state)) return 'open';
  if (/checking media identity|retaining verified|finalizing/i.test(state)) return 'verify';
  if (/downloading|receiving/i.test(state)) return 'download';
  if (/connecting|storage transfer|media cache|storage capacity|making storage/i.test(state))
    return 'connect';
  if (/searching youtube/i.test(state)) return 'search';
  if (/resolving|checking local|verified copy|youtube selection/i.test(state)) return 'resolve';
  return null;
}
const finite = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
export const fraction = (p) =>
  finite(p?.bytes) && finite(p?.total) && p.total > 0 ? Math.min(1, p.bytes / p.total) : null;
export const bytes = (n) =>
  n >= 1e9
    ? (n / 1e9).toFixed(2) + ' GB'
    : n >= 1e6
      ? (n / 1e6).toFixed(1) + ' MB'
      : Math.round(n / 1000) + ' kB';
export const clock = (n) => {
  const h = Math.floor(n / 3600),
    m = Math.floor((n % 3600) / 60),
    s = String(Math.floor(n % 60)).padStart(2, '0');
  return h ? h + ':' + String(m).padStart(2, '0') + ':' + s : m + ':' + s;
};
// What a group member reports about its preparation.
export function memberTelemetry(state, progress, buffer) {
  const result = { stage: stageFor(state) };
  const f = fraction(progress);
  if (f !== null) result.percent = Math.floor(f * 100);
  if (finite(buffer) && buffer <= 604800) result.buffer = Math.round(buffer * 10) / 10;
  return result;
}
const list = (names) =>
  names.length < 2 ? names[0] || '' : names.slice(0, -1).join(', ') + ' and ' + names.at(-1);

// s: the player's screen snapshot (player/presentation.mjs screenSnapshot).
export function theaterView(s) {
  const stage = s.playing ? null : stageFor(s.state);
  const f = fraction(s.progress);
  const stream = STREAMS.includes(s.source);
  const lineParts = [s.state];
  if (f !== null) lineParts.push(bytes(s.progress.bytes) + ' of ' + bytes(s.progress.total));
  if (stream && finite(s.cacheSeconds) && !s.playing)
    lineParts.push(s.cacheSeconds.toFixed(1) + ' s buffered');
  if (finite(s.rate) && !s.playing) lineParts.push(bytes(s.rate) + '/s');
  // Who a ready group member waits for.
  const waiting = (s.group?.members || [])
    .filter((m) => !['ready', 'playing', 'ended'].includes(m.phase) && m.name !== s.name)
    .map((m) => m.name + (finite(m.telemetry?.percent) ? ' (' + m.telemetry.percent + '%)' : ''));
  let line = lineParts.join(' · ');
  if (stage === 'sync' && waiting.length) line = 'Ready · waiting for ' + list(waiting);
  // Idle needs no status line: the title already says nothing is playing.
  if (!s.title && !s.error && /^(awaiting requests|idle)$/i.test(s.state)) line = null;
  let stages = null;
  if (s.title && stage) {
    const keys = (stream ? STREAM_STAGES : FILE_STAGES).filter(
      (k) => k !== 'search' || s.source === 'youtube',
    );
    if (s.group) keys.push('sync');
    const current = stage === 'failed' ? [...s.seen].findLast((k) => keys.includes(k)) : stage;
    // Buffering a library file is not one of its stages.
    if (keys.includes(current))
      stages = keys.map((key) => ({
        key,
        state:
          key === current ? (stage === 'failed' ? 'failed' : 'now') : s.seen.has(key) ? 'done' : '',
        percent:
          key === current && f !== null && ['download', 'verify'].includes(key)
            ? Math.floor(f * 100)
            : null,
      }));
  }
  const fill =
    f ?? (stage === 'buffer' && finite(s.cachePercent) ? Math.min(1, s.cachePercent / 100) : null);
  return {
    name: s.name,
    title: s.title || null,
    line: s.error || line,
    problem: !!s.error || stage === 'failed',
    color: STAGE_COLORS[stage] || STAGE_COLORS.playing,
    fill,
    playing: !!s.playing,
    position: finite(s.position) ? s.position : null,
    duration: finite(s.duration) && s.duration > 0 ? s.duration : null,
    stages,
    sync: s.group?.members?.length
      ? 'In sync with ' + list(s.group.members.map((m) => m.name).filter((n) => n !== s.name))
      : null,
    next: s.queue[0] || null,
    more: Math.max(0, s.queue.length - 1),
  };
}
// The bar's fill: preparation or buffering, or the time played.
export const viewFill = (v, position = v.position) =>
  v.fill ??
  (v.playing && v.duration && position !== null ? Math.min(1, position / v.duration) : null);
// The status line with the time played, when playing.
export const viewLine = (v, position = v.position) =>
  [
    v.line,
    v.playing && v.duration && position !== null
      ? clock(position) + ' of ' + clock(v.duration)
      : null,
  ]
    .filter(Boolean)
    .join(' · ') || null;
