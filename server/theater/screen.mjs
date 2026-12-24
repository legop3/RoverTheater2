// What a theater shows and says about its playback: display titles, the status
// screen drawn as an ASS overlay in the theater's own mpv, the audio visualizer
// and the preparation telemetry the status screen plots.

import { fileURLToPath } from 'node:url';
import { isMediaName, mediaStem } from '../storage/paths.mjs';
import { STAGE_COLORS, STAGE_NAMES, viewFill, viewLine } from './view.mjs';

// A short title for chat and the screen, never for finding media.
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

// Shown for audio-only media.
// Audio-only files: FFmpeg turns the sound into a mono waterfall (gray linear
// in dB, 0 to 24 kHz across, displayed 16:9), and visualizer.glsl draws the
// spectrum and waterfall from it on the GPU.
export const AUDIO_VISUALIZER = {
  'lavfi-complex':
    '[aid1]asplit[ao][a];[a]aresample=48000,aformat=channel_layouts=mono,' +
    'showspectrum=s=2048x512:orientation=horizontal:slide=scroll:mode=combined:color=channel:' +
    'saturation=0:scale=log:drange=90:overlap=0.75:fps=30,format=gray,setsar=4/9[vo]',
  'glsl-shaders': fileURLToPath(new URL('./visualizer.glsl', import.meta.url)),
};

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

// The status screen: the bundled image with an ASS overlay drawn on it.
export const SLATE_PATH = '/app/server/intermission.png';
export const SLATE_OPTIONS = { 'lavfi-complex': '', 'image-display-duration': 'inf' };
export const OVERLAY_ID = 710;
// Text with ASS override characters replaced, cut to n characters.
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
// A color mixed toward black, for finished stages.
const shade = (hex, k) =>
  hex
    .slice(1)
    .match(/../g)
    .map((c) =>
      Math.round(parseInt(c, 16) * k)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')
    .toUpperCase();
const plain = (hex) => hex.slice(1);
// One line, cut to the estimated width.
const fitted = (s, w) => wrap(safe(s, 180), w, 1)[0] || '';

// The theater block of the status pages (web/theater-block.jsx), at the same
// sizes on a 1280x720 canvas.
// The status screen: the theater's MRR card (web/theater-block.jsx), a slate
// header with its name over the body, on black.
const CARD = { x: 40, y: 24, w: 1200, head: 48, pad: 16 };
export function slateOverlay(v) {
  const x = CARD.x + CARD.pad,
    w = CARD.w - 2 * CARD.pad;
  const body = [];
  const title = wrap(safe(displayTitle(v.title, 160) || 'Nothing playing', 160), 23, 2);
  let y = CARD.y + CARD.head + 8;
  for (const t of title) {
    body.push(text(x, y, 60, v.title ? 'FFFFFF' : '555555', t, { bold: true }));
    y += 70;
  }
  const line = viewLine(v);
  if (line) {
    body.push(text(x, y, 28, v.problem ? plain(STAGE_COLORS.failed) : 'BBBBBB', fitted(line, 54)));
    y += 38;
  }
  if (v.sync) {
    body.push(text(x, y, 24, '8A8A8A', fitted(v.sync, 62)));
    y += 32;
  }
  const fill = viewFill(v);
  if (fill !== null) {
    y += 6;
    body.push(rect(x, y, w, 14, '262626'));
    if (fill > 0) body.push(rect(x, y, Math.round(w * fill), 14, plain(v.color)));
    y += 26;
  }
  if (v.stages) {
    // The boxes share the bar's width.
    const bw = Math.floor((w - 8 * (v.stages.length - 1)) / v.stages.length);
    v.stages.forEach((s, i) => {
      const bx = x + i * (bw + 8),
        color = STAGE_COLORS[s.state === 'failed' ? 'failed' : s.key];
      const [box, ink] =
        s.state === 'now' || s.state === 'failed'
          ? [plain(color), '000000']
          : s.state === 'done'
            ? [shade(color, 0.38), 'FFFFFF']
            : ['1C1C1C', '666666'];
      const label = STAGE_NAMES[s.key] + (s.percent === null ? '' : ' ' + s.percent + '%');
      body.push(
        rect(bx, y, i === v.stages.length - 1 ? x + w - bx : bw, 46, box),
        text(bx + bw / 2, y + 11, 20, ink, label, { align: 8, bold: s.state === 'now' }),
      );
    });
    y += 58;
  }
  if (v.next) {
    body.push(
      text(
        x,
        y,
        24,
        '8A8A8A',
        fitted('Next: ' + displayTitle(v.next, 80) + (v.more ? ' (+' + v.more + ')' : ''), 62),
      ),
    );
    y += 36;
  }
  // The card: a border, the slate header with its divider, the body.
  const { x: cx, y: cy, w: cw, head } = CARD,
    h = y + 10 - cy;
  const card = [
    rect(0, 0, 1280, 720, '000000'),
    rect(cx - 1, cy - 1, cw + 2, h + 2, '454545'),
    rect(cx, cy, cw, h, '171717'),
    rect(cx, cy, cw, head, '1E293B'),
    rect(cx, cy + head - 1, cw, 1, '4A4F57'),
    text(x, cy + 10, 26, 'F5F5F5', fitted(v.name, 60), { bold: true }),
  ];
  return ['osd-overlay', OVERLAY_ID, 'ass-events', [...card, ...body].join('\n'), 1280, 720, 0];
}
export const clearSlate = () => ['osd-overlay', OVERLAY_ID, 'none', '', 1280, 720, 0];
