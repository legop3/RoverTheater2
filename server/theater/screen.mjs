// What a theater shows and says about its playback: display titles, the status
// screen drawn as an ASS overlay in the theater's own mpv, the audio visualizer
// and the bounded preparation telemetry the status screen plots.

import { isMediaName, mediaStem } from '../storage/paths.mjs';

// Display-only formatting; never use these titles for media identity or selection.
export function displayTitle(value, limit = 120) {
  let title = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim();
  if (/^https?:\/\//i.test(title)) {
    try {
      const u = new URL(title);
      title = u.hostname + u.pathname;
    } catch {}
  } else {
    const file = title.split(/[\\/]/).pop();
    if (isMediaName(file)) {
      title = mediaStem(file);
      title = title.replace(
        /[ ._-]+(?:\d{3,4}p|[48]k|uhd|web[- .]?dl|webrip|bluray|bdrip|hdtv)(?:[ ._-].*)?$/i,
        '',
      );
      if (title.includes('.') && !title.includes(' ')) title = title.replace(/\./g, ' ');
    }
  }
  const chars = Array.from(title);
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : title;
}
export function playbackState({ state, sync, props, current }) {
  if (state === 'waiting for MRR' || state === 'headless') return state;
  if (sync && sync.phase !== 'playing') {
    return (
      {
        preparing: 'Preparing media',
        opening: 'Opening media',
        ready: 'Waiting for other theaters',
        ended: 'Waiting for other theaters',
        failed: 'Playback unavailable',
      }[sync.phase] || state
    );
  }
  if (current && props['paused-for-cache']) return 'buffering';
  if (current && props.pause && state === 'playing') return 'paused';
  return state;
}
export function queueLines(titles) {
  return titles.length
    ? titles
        .slice(0, 10)
        .map((title, i) => i + 1 + '. ' + displayTitle(title))
        .join('\n') + (titles.length > 10 ? '\n' + titles.length + ' queued in total.' : '')
    : 'Queue is empty.';
}

// One trusted, bounded spectrum graph for direct and proxied mpv playback.
export const AUDIO_VISUALIZER =
  '[aid1]asplit[ao][a];[a]showfreqs=s=1280x720:mode=bar:fscale=log:ascale=log:colors=0x52b7ff|0x9b72ff:cmode=combined:win_size=4096:averaging=4[vo]';

// A YouTube fallback says the title was not in the library.
export function playbackMessage(stage, title, fallback = false) {
  return (
    (fallback
      ? 'Not in the library. ' +
        { preparing: 'Playing from YouTube: ', queued: 'Queued from YouTube: ' }[stage]
      : { preparing: 'Preparing: ', queued: 'Queued: ', playing: 'Now playing: ' }[stage]) +
    displayTitle(title)
  );
}

// Bounded request-scoped telemetry. No inferred completion or synthetic samples.
const finite = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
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
export function newTelemetry() {
  return { events: [], samples: [], previous: null, lastSample: null, stage: null };
}
export function recordStage(t, state, at = Date.now()) {
  if (!t || !state || t.events.at(-1)?.state === state) return;
  t.events.push({ state, at, stage: stageFor(state) });
  if (t.events.length > 24) t.events.shift();
}
export function sampleTelemetry(t, { state, progress, cacheSeconds, speed }, at = Date.now()) {
  recordStage(t, state, at);
  if (t.lastSample !== null && at - t.lastSample < 1000) return;
  t.lastSample = at;
  const stage = stageFor(state);
  const p = progress;
  const counter = finite(p?.bytes) ? p.bytes : null;
  const prev = t.previous;
  let rate = null;
  if (
    counter !== null &&
    prev &&
    prev.stage === stage &&
    prev.started === p.started &&
    counter >= prev.bytes &&
    at > prev.at
  )
    rate = ((counter - prev.bytes) * 1000) / (at - prev.at);
  t.previous = counter === null ? null : { stage, bytes: counter, started: p.started, at };
  if (finite(speed) && ['open', 'buffer', 'sync'].includes(stage)) rate = speed;
  t.samples.push({ at, stage, rate, buffer: finite(cacheSeconds) ? cacheSeconds : null });
  t.samples = t.samples.filter((s) => s.at >= at - 60000).slice(-61);
}
export function telemetryView(t, at = Date.now()) {
  if (!t) return { events: [], samples: [] };
  return {
    events: t.events.slice(),
    samples: t.samples.filter((s) => s.at >= at - 60000),
    stage: t.events.at(-1)?.stage || null,
  };
}
// Only compact, validated values travel over the existing room status reports.
export function memberTelemetry(state, progress, buffer) {
  const result = { stage: stageFor(state) };
  if (finite(progress?.bytes) && finite(progress?.total) && progress.total > 0)
    result.percent = Math.min(100, Math.floor((100 * progress.bytes) / progress.total));
  if (finite(buffer) && buffer <= 604800) result.buffer = Math.round(buffer * 10) / 10;
  return result;
}
export function validateMemberTelemetry(value) {
  if (
    !value ||
    ![
      'search',
      'resolve',
      'connect',
      'download',
      'verify',
      'open',
      'buffer',
      'sync',
      'failed',
      null,
    ].includes(value.stage)
  )
    return null;
  const result = { stage: value.stage };
  if (finite(value.percent) && value.percent <= 100) result.percent = value.percent;
  if (finite(value.buffer) && value.buffer <= 604800) result.buffer = value.buffer;
  return result;
}

// Generates bounded ASS overlay artwork rendered by the same mpv process. The background image is bundled locally; no extra window or remote artwork is required.

// Trusted, local-only mpv intermission artwork. No browser or additional player.
export const SLATE_PATH = '/app/server/intermission.png';
export const SLATE_OPTIONS = { 'lavfi-complex': '', 'image-display-duration': 'inf' };
export const OVERLAY_ID = 710;
// Escape characters that could inject ASS override tags, remove control characters and bound displayed text.
const safe = (s, n) =>
  Array.from(
    String(s ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\\/g, '／')
      .replace(/{/g, '｛')
      .replace(/}/g, '｝'),
  )
    .slice(0, n)
    .join('');
// ASS uses BGR color notation; convert conventional RGB literals.
const bgr = (rgb) => rgb.match(/../g).reverse().join('');
// A filled ASS vector rectangle in the fixed 1280x720 design coordinate system.
const rect = (x, y, w, h, c) =>
  '{\\an7\\pos(' +
  x +
  ',' +
  y +
  ')\\bord0\\shad0\\1c&H' +
  bgr(c) +
  '&\\p1}m 0 0 l ' +
  w +
  ' 0 ' +
  w +
  ' ' +
  h +
  ' 0 ' +
  h +
  '{\\p0}';
// A positioned text event with explicit font, size, alignment and color.
const text = (
  x,
  y,
  size,
  c,
  s,
  { font = 'DejaVu Sans', bold = false, align = 7, tracking = 0 } = {},
) =>
  '{\\an' +
  align +
  '\\pos(' +
  x +
  ',' +
  y +
  ')\\fn' +
  font +
  '\\fs' +
  size +
  '\\fsp' +
  tracking +
  '\\q2\\bord0\\shad0\\1c&H' +
  bgr(c) +
  '&\\b' +
  (bold ? 1 : 0) +
  '}' +
  s;
// Conservative glyph-width budget for long, unbroken or international titles.
const width = (s) =>
  Array.from(s).reduce(
    (n, c) =>
      n +
      (/[MW@%&]/.test(c)
        ? 1
        : /[ilI.,:;!| ']/.test(c)
          ? 0.38
          : /[^\u0000-\u024f]/u.test(c)
            ? 1.1
            : 0.72),
    0,
  );
// Wrap titles by estimated glyph width, truncating the final line if needed.
function wrap(s, max, limit = 2) {
  const lines = [];
  let line = '';
  for (let word of s.split(/\s+/)) {
    if (!word) continue;
    if (line && width(line + ' ' + word) > max) {
      lines.push(line);
      line = '';
    }
    while (width(word) > max) {
      let part = '';
      for (const c of word) {
        if (width(part + c) > max) break;
        part += c;
      }
      lines.push(part);
      word = word.slice(part.length);
    }
    if (word) line += (line ? ' ' : '') + word;
  }
  if (line) lines.push(line);
  if (lines.length > limit) {
    lines.length = limit;
    let tail = lines[limit - 1];
    while (width(tail + '…') > max) tail = Array.from(tail).slice(0, -1).join('');
    lines[limit - 1] = tail + '…';
  }
  return lines;
}
// The status display uses a fixed 16:9 canvas. Color identifies the operation,
// not decoration. Unknown measurements remain unknown.
const white = 'FFFFFF',
  gray = 'BBBBBB',
  dim = '777777',
  border = '555555';
const colors = {
  search: 'FF51BD',
  resolve: '00ED60',
  connect: '00ED60',
  download: '00DDFF',
  verify: 'FFDB00',
  open: 'BC77FF',
  buffer: '00DDFF',
  sync: 'FF51BD',
  failed: 'FF5050',
};
const labels = {
  search: 'Search',
  resolve: 'Resolve',
  connect: 'Connect',
  download: 'Download',
  verify: 'Verify',
  open: 'Open',
  buffer: 'Buffer',
  sync: 'Sync',
  failed: 'Failed',
};
const bytes = (n) =>
  !Number.isFinite(n)
    ? 'Unavailable'
    : n >= 1e9
      ? (n / 1e9).toFixed(2) + ' GB'
      : n >= 1e6
        ? (n / 1e6).toFixed(1) + ' MB'
        : Math.round(n / 1000) + ' kB';
const clock = (n) =>
  [Math.floor(n / 60), Math.floor(n % 60)].map((v) => String(v).padStart(2, '0')).join(':');
const fraction = (p) =>
  Number.isFinite(p?.bytes) && Number.isFinite(p?.total) && p.total > 0
    ? Math.max(0, Math.min(1, p.bytes / p.total))
    : null;
const fitted = (s, w) => wrap(safe(s, 180), w, 1)[0] || '';
const outline = (x, y, w, h, c = border) => [
  rect(x, y, w, 2, c),
  rect(x, y + h - 2, w, 2, c),
  rect(x, y, 2, h, c),
  rect(x + w - 2, y, 2, h, c),
];
// A single ASS polygon event per series avoids unbounded IPC payloads.
function trace(points, color) {
  const segments = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i];
    if (!a || !b) continue;
    const [x, y] = a,
      [u, v] = b,
      length = Math.hypot(u - x, v - y) || 1;
    const dx = (-(v - y) * 1.6) / length,
      dy = ((u - x) * 1.6) / length;
    const p = [
      [x + dx, y + dy],
      [u + dx, v + dy],
      [u - dx, v - dy],
      [x - dx, y - dy],
    ].map((q) => q.map(Math.round).join(' '));
    segments.push('m ' + p[0] + ' l ' + p.slice(1).join(' '));
  }
  return (
    '{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H' + bgr(color) + '&\\p1}' + segments.join(' ') + '{\\p0}'
  );
}
function plot(lines, samples, x, y, w, h, stage, stream) {
  samples = samples.filter((_, i) => i % 2 === 0 || i === samples.length - 1);
  const rateSamples = samples.filter(
    (s) =>
      s.rate !== null &&
      Number.isFinite(s.rate) &&
      (stream ? ['open', 'buffer', 'sync'].includes(s.stage) : s.stage === stage),
  );
  const bufferSamples = stream ? samples.filter((s) => Number.isFinite(s.buffer)) : [];
  const maxRate = Math.max(1, ...rateSamples.map((s) => s.rate));
  const maxBuffer = Math.max(1, ...bufferSamples.map((s) => s.buffer));
  const end = samples.at(-1)?.at;
  if (!Number.isFinite(end) || (!rateSamples.length && !bufferSamples.length)) {
    lines.push(text(x + 8, y + 45, 24, gray, 'Waiting for measurements'));
    return;
  }
  const start = Math.max(end - 60000, samples[0].at);
  const span = Math.max(1000, end - start);
  for (let i = 0; i < 4; i++) lines.push(rect(x, y + Math.round((h * i) / 3), w, 1, '333333'));
  const point = (s, value, max) => [
    x + (w * (s.at - start)) / span,
    y + h - h * Math.max(0, Math.min(1, value / max)),
  ];
  if (rateSamples.length) {
    const points = samples.map((s) => (rateSamples.includes(s) ? point(s, s.rate, maxRate) : null));
    lines.push(trace(points, '00DDFF'));
    lines.push(text(x + w + 8, y, 19, '00DDFF', bytes(maxRate) + '/s'));
  }
  if (bufferSamples.length) {
    const points = samples.map((s) =>
      bufferSamples.includes(s) ? point(s, s.buffer, maxBuffer) : null,
    );
    lines.push(trace(points, '00ED60'));
    lines.push(text(x + w + 8, y + 30, 19, '00ED60', maxBuffer.toFixed(1) + ' s'));
  }
  lines.push(
    text(x, y + h + 8, 18, gray, Math.round(span / 1000) + ' s ago'),
    text(x + w, y + h + 8, 18, gray, 'Now', { align: 9 }),
  );
}
export function slateOverlay({
  name,
  title,
  state,
  progress,
  group,
  cacheSeconds,
  speed,
  cachePercent,
  next,
  elapsed = 0,
  error,
  source,
  queue = [],
  events = [],
  preparationEvents = [],
  samples = [],
}) {
  const stage = stageFor(state),
    accent = colors[stage] || white;
  const stream = ['youtube', 'url', 'stream'].includes(source);
  const history = [...preparationEvents, ...events].sort((a, b) => a.at - b.at);
  const seen = new Set(history.map((e) => e.stage).filter(Boolean));
  const active =
    stage === 'failed'
      ? history.filter((e) => e.stage && e.stage !== 'failed').at(-1)?.stage
      : stage;
  const stages = stream
    ? ['search', 'resolve', 'open', 'buffer', 'sync']
    : ['resolve', 'connect', 'download', 'verify', 'open', 'sync'];
  const visible = stages.filter(
    (k) => (k !== 'search' || source === 'youtube') && (k !== 'sync' || group),
  );
  const lines = [
    rect(0, 0, 1280, 720, '000000'),
    text(28, 22, 29, white, fitted(name, 36)),
    text(1252, 22, 27, gray, 'Elapsed ' + clock(elapsed), { align: 9 }),
  ];
  const titleLines = wrap(safe(displayTitle(title, 160) || 'No media selected', 160), 48, 2);
  titleLines.forEach((v, i) => lines.push(text(28, 65 + i * 43, 42, white, v, { bold: true })));
  const top = titleLines.length > 1 ? 170 : 135;
  lines.push(text(28, top - 40, 30, accent, fitted(state, 51), { bold: true }));
  const pipelineY = top + 8,
    cell = Math.floor(1224 / Math.max(1, visible.length));
  if (title && active) {
    visible.forEach((k, i) => {
      const x = 28 + i * cell,
        current = k === active,
        visited = seen.has(k);
      const color = current
        ? stage === 'failed'
          ? colors.failed
          : colors[k]
        : visited
          ? colors.resolve
          : dim;
      const status = current
        ? stage === 'failed'
          ? 'Failed'
          : k === 'sync'
            ? 'Waiting'
            : fraction(progress) !== null && ['download', 'verify'].includes(k)
              ? Math.floor(fraction(progress) * 100) + '%'
              : 'Active'
        : visited
          ? 'Done'
          : 'Pending';
      lines.push(
        ...outline(x, pipelineY, cell - 5, 72, color),
        text(x + (cell - 5) / 2, pipelineY + 8, 25, color, labels[k], { align: 8, bold: current }),
        text(x + (cell - 5) / 2, pipelineY + 42, 20, white, status, { align: 8 }),
      );
    });
  }
  const panelY = title && active ? pipelineY + 90 : top + 8;
  const panelH = 455 - panelY,
    graphW = group ? 735 : 1224;
  const f = fraction(progress);
  const relevantSamples = samples.filter((s) => s.stage === stage && Number.isFinite(s.rate));
  const rate = stream ? speed : relevantSamples.at(-1)?.rate;
  const metric = stream
    ? 'Stream buffer'
    : stage === 'verify'
      ? 'Verification rate'
      : 'Download speed';
  const measured = stream || ['download', 'verify'].includes(stage);
  lines.push(...outline(28, panelY, graphW, panelH));
  if (measured) {
    lines.push(text(42, panelY + 12, 25, white, metric));
    if (stream) {
      lines.push(
        text(
          42,
          panelY + 42,
          37,
          colors.resolve,
          Number.isFinite(cacheSeconds) ? cacheSeconds.toFixed(1) + ' s' : 'Unavailable',
          { bold: true },
        ),
      );
      lines.push(
        text(350, panelY + 12, 25, white, 'Input rate'),
        text(
          350,
          panelY + 42,
          37,
          colors.download,
          Number.isFinite(rate) ? bytes(rate) + '/s' : 'Unavailable',
          { bold: true },
        ),
      );
    } else
      lines.push(
        text(
          42,
          panelY + 42,
          39,
          accent,
          Number.isFinite(rate) ? bytes(rate) + '/s' : 'Measuring…',
          { bold: true },
        ),
      );
    const gh = panelH - 125;
    if (gh > 10) plot(lines, samples, 44, panelY + 91, graphW - 160, gh, stage, stream);
  } else {
    lines.push(text(42, panelY + 14, 28, white, title ? 'Recent activity' : 'Queue'));
    const records = title
      ? history.slice(-Math.max(1, Math.floor((panelH - 54) / 36)))
      : queue.slice(0, Math.max(1, Math.floor((panelH - 54) / 36))).map((state) => ({ state }));
    records.forEach((e, i) =>
      lines.push(
        text(42, panelY + 54 + i * 36, 25, colors[e.stage] || gray, fitted(e.state, graphW / 20)),
      ),
    );
    if (!records.length)
      lines.push(text(42, panelY + 54, 25, gray, title ? 'Waiting for media' : 'Queue empty'));
  }
  if (group) {
    const x = 778,
      w = 474;
    lines.push(
      ...outline(x, panelY, w, panelH),
      text(x + 12, panelY + 12, 27, white, 'Theaters'),
      text(
        x + w - 12,
        panelY + 12,
        25,
        colors.resolve,
        group.ready + ' / ' + group.total + ' theaters ready',
        { align: 9 },
      ),
      rect(x + 12, panelY + 49, w - 24, 1, border),
    );
    const members =
      group.members || group.pending?.map((name) => ({ name, phase: 'unknown' })) || [];
    const max = Math.max(1, Math.floor((panelH - 64) / 35));
    // Rotate overflow without changing the order or dropping the readiness count.
    const pages = Math.ceil(members.length / max) || 1,
      page = Math.floor(elapsed / 4) % pages;
    members.slice(page * max, (page + 1) * max).forEach((m, i) => {
      const t = m.telemetry || {},
        ready = ['ready', 'playing', 'ended'].includes(m.phase);
      const color = ready ? colors.resolve : colors[t.stage] || gray;
      const status = ready
        ? { ready: 'Ready', playing: 'Playing', ended: 'Finished' }[m.phase]
        : m.phase === 'failed'
          ? 'Failed'
          : m.phase === 'unknown'
            ? 'Waiting for report'
            : Number.isFinite(t.percent)
              ? t.percent + '%'
              : labels[t.stage] ||
                { preparing: 'Preparing', opening: 'Opening' }[m.phase] ||
                'Waiting';
      const y = panelY + 56 + i * 35;
      lines.push(
        text(x + 12, y, 24, white, fitted(m.name, 15)),
        text(x + w - 12, y, 24, color, status, { align: 9 }),
      );
    });
    if (pages > 1)
      lines.push(text(x + w - 12, 452, 18, gray, page + 1 + ' / ' + pages, { align: 3 }));
  }
  const detailY = 480;
  if (f !== null) {
    lines.push(
      text(28, detailY, 36, white, bytes(progress.bytes) + ' / ' + bytes(progress.total)),
      text(1252, detailY, 39, accent, Math.floor(f * 100) + '%', { align: 9, bold: true }),
      rect(28, detailY + 51, 1224, 24, '333333'),
    );
    if (f > 0) lines.push(rect(28, detailY + 51, Math.round(1224 * f), 24, accent));
  } else {
    lines.push(text(28, detailY, 34, accent, fitted(state, 49), { bold: true }));
    const detail =
      error ||
      (group?.pending?.length
        ? 'Waiting: ' + group.pending.join(', ')
        : stream && Number.isFinite(cacheSeconds)
          ? cacheSeconds.toFixed(1) + ' s buffered'
          : null);
    if (detail)
      lines.push(text(28, detailY + 47, 25, error ? colors.failed : white, fitted(detail, 65)));
    if (stage === 'buffer' && Number.isFinite(cachePercent)) {
      lines.push(rect(28, detailY + 88, 1224, 12, '333333'));
      if (cachePercent > 0)
        lines.push(
          rect(
            28,
            detailY + 88,
            Math.round((1224 * Math.min(100, cachePercent)) / 100),
            12,
            colors.buffer,
          ),
        );
    }
  }
  const last = history.at(-1);
  if (last && last.state !== state) lines.push(text(28, 604, 22, gray, fitted(last.state, 72)));
  lines.push(
    rect(28, 659, 1224, 1, border),
    text(28, 675, 27, white, fitted(next ? 'Next: ' + displayTitle(next, 75) : 'Queue empty', 48)),
    text(1252, 675, 25, gray, queue.length + ' queued', { align: 9 }),
  );
  return ['osd-overlay', OVERLAY_ID, 'ass-events', lines.join('\n'), 1280, 720, 0];
}
// Remove the overlay by its stable ID before regular video resumes.
export const clearSlate = () => ['osd-overlay', OVERLAY_ID, 'none', '', 1280, 720, 0];
