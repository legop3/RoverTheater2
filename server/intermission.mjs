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
// Create a filled ASS vector rectangle in the fixed 1280x720 design coordinate system.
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
// Create a positioned text event with explicit font, size, alignment and color.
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
// Display a clean basename rather than a filesystem path or extension.
const titleName = (s) =>
  safe(s, 180)
    .split(/[\/]/)
    .pop()
    .replace(
      /\.(?:mp4|mkv|webm|avi|mov|m4v|mpg|mpeg|ts|flv|wmv|ogv|mp3|flac|wav|ogg|opus|m4a|aac)$/i,
      '',
    );
// Choose the configured visual layout and construct an mpv osd-overlay command.
export function slateOverlay({
  config,
  name,
  next,
  remaining = 0,
  preparing = false,
  idle = false,
}) {
  const title = config.showNext && next ? titleName(next) : '';
  const theater = safe(name, 55),
    message = safe(config.message, 120);
  const status = idle
    ? 'Awaiting requests'
    : preparing
      ? 'Preparing media'
      : remaining > 0
        ? 'Starts in ' + remaining + ' s'
        : 'Starting shortly';
  const heading = idle ? 'Welcome' : title || 'Intermission';
  const eyebrow = idle ? 'WELCOME' : title ? 'UP NEXT' : 'INTERMISSION';
  const lines = [];
  if (config.style === 'cinema') {
    // Editorial cinema programme: cream serif titles and quiet, asymmetric composition.
    const bg = '151412',
      fg = 'F0E8D9',
      muted = 'B0A99C',
      accent = 'C9A66B';
    lines.push(
      rect(0, 0, 1280, 720, bg),
      rect(96, 103, 1088, 1, '514B40'),
      rect(96, 601, 1088, 1, '514B40'),
    );
    lines.push(
      text(96, 61, 22, muted, theater),
      text(1184, 61, 20, accent, 'ROVERTHEATER', { align: 9, tracking: 2 }),
    );
    if (title && !idle) lines.push(text(96, 187, 22, accent, eyebrow, { tracking: 3 }));
    wrap(heading, 16.5).forEach((s, i) =>
      lines.push(text(91, 237 + i * 91, 76, fg, s, { font: 'DejaVu Serif' })),
    );
    if (message)
      wrap(message, 48, 2).forEach((s, i) => lines.push(text(96, 472 + i * 34, 26, muted, s)));
    lines.push(
      text(96, 630, 23, fg, status),
      text(1184, 630, 21, muted, idle ? 'THEATER OPEN' : 'PLEASE STAND BY', {
        align: 9,
        tracking: 1,
      }),
    );
  } else if (config.style === 'countdown') {
    // Broadcast clock: the number is the graphic, not a decorated widget.
    const bg = '102B2A',
      fg = 'E9F0DF',
      muted = '9FBBB1',
      accent = 'D7EB9C';
    lines.push(
      rect(0, 0, 1280, 720, bg),
      rect(88, 112, 1104, 1, '45645C'),
      rect(88, 608, 1104, 1, '45645C'),
    );
    lines.push(
      text(88, 64, 23, muted, theater),
      text(1192, 64, 20, muted, eyebrow, { align: 9, tracking: 2 }),
    );
    wrap(heading, 15).forEach((s, i) =>
      lines.push(text(88, 251 + i * 62, 53, fg, s, { bold: true })),
    );
    if (message)
      wrap(message, 29, 2).forEach((s, i) => lines.push(text(88, 428 + i * 34, 24, muted, s)));
    lines.push(rect(798, 216, 1, 298, '45645C'));
    const clock = idle || preparing || remaining <= 0 ? '--' : String(remaining).padStart(2, '0');
    lines.push(
      text(996, 345, 170, accent, clock, { align: 5, tracking: -6 }),
      text(
        996,
        480,
        19,
        muted,
        idle ? 'STANDBY' : preparing ? 'LOADING' : remaining > 0 ? 'SECONDS' : 'READY',
        { align: 5, tracking: 3 },
      ),
    );
    lines.push(
      text(88, 638, 23, fg, remaining > 0 && !preparing && !idle ? 'Next programme' : status),
    );
  } else {
    // A spacious station ident: typography only.
    const bg = '101112',
      fg = 'F5F3EE',
      muted = 'A9ACAB';
    lines.push(rect(0, 0, 1280, 720, bg), text(640, 92, 23, muted, theater, { align: 5 }));
    if (title && !idle) lines.push(text(640, 220, 19, muted, 'UP NEXT', { align: 5, tracking: 3 }));
    const titles = wrap(heading, 20);
    titles.forEach((s, i) =>
      lines.push(
        text(640, 330 + (i - (titles.length - 1) / 2) * 72, 61, fg, s, { align: 5, bold: true }),
      ),
    );
    if (message)
      wrap(message, 48, 2).forEach((s, i) =>
        lines.push(text(640, 465 + i * 33, 25, muted, s, { align: 5 })),
      );
    lines.push(text(640, 627, 24, muted, status, { align: 5 }));
  }
  return ['osd-overlay', OVERLAY_ID, 'ass-events', lines.join('\n'), 1280, 720, 0];
}
// Remove the overlay by its stable ID before regular video resumes.
export const clearSlate = () => ['osd-overlay', OVERLAY_ID, 'none', '', 1280, 720, 0];
// Restrict the desktop IPC proxy to the exact bundled slate path and bounded overlay format.
export function isSlateCommand(x) {
  const [verb, ...args] = x;
  if (verb === 'osd-overlay')
    return (
      args.length === 6 &&
      args[0] === OVERLAY_ID &&
      ['ass-events', 'none'].includes(args[1]) &&
      typeof args[2] === 'string' &&
      args[2].length <= 12000 &&
      (args[1] !== 'none' || args[2] === '') &&
      args[3] === 1280 &&
      args[4] === 720 &&
      args[5] === 0
    );
  if (verb === 'loadfile')
    return (
      args.length === 4 &&
      args[0] === SLATE_PATH &&
      args[1] === 'replace' &&
      args[2] === -1 &&
      args[3] &&
      Object.keys(args[3]).length === 2 &&
      args[3]['lavfi-complex'] === '' &&
      args[3]['image-display-duration'] === 'inf'
    );
  return false;
}
