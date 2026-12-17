// Generates bounded ASS overlay artwork rendered by the same mpv process. The background image is bundled locally; no extra window or remote artwork is required.

// Trusted, local-only mpv intermission artwork. No browser or additional player.
import { displayTitle } from './playback-display.mjs';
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
// One operational layout, with measured progress only. Unknown totals use text.
const bytes = (n) => !Number.isFinite(n) ? '' : n >= 1e9 ? (n/1e9).toFixed(2)+' GB' : n >= 1e6 ? (n/1e6).toFixed(1)+' MB' : Math.round(n/1000)+' kB';
export function slateOverlay({name,title,state,progress,group,cacheSeconds,speed,cachePercent,next,elapsed,error}) {
  const bg='101820', fg='F2F5F7', muted='9EAFBC', accent='55D8B5';
  const lines=[rect(0,0,1280,720,bg),rect(0,0,1280,8,accent),text(64,42,25,muted,safe(name,55),{bold:true}),
    text(1216,42,20,muted,'ROVERTHEATER',{align:9}),rect(64,90,1152,1,'354552'),
    text(64,116,22,muted,'MEDIA'),rect(64,325,1152,1,'354552')];
  wrap(safe(displayTitle(title,160)||'No media selected',160),27,2).forEach((s,i)=>lines.push(text(64,155+i*65,48,fg,s,{bold:true})));
  lines.push(text(64,275,32,accent,safe(state,100),{bold:true}));
  let detail='',fraction=null;
  if(Number.isFinite(progress?.bytes)&&Number.isFinite(progress?.total)&&progress.total>0){
    fraction=Math.max(0,Math.min(1,progress.bytes/progress.total));
    detail=bytes(progress.bytes)+' / '+bytes(progress.total)+'  ('+Math.floor(fraction*100)+'%)';
    if(progress.started&&Date.now()-progress.started>1000)detail+='  ·  '+bytes(progress.bytes/((Date.now()-progress.started)/1000))+'/s average';
  }else if(state==='Buffering stream'||state==='Opening stream'){
    if(Number.isFinite(cacheSeconds))detail=cacheSeconds.toFixed(1)+' s buffered';
    if(Number.isFinite(speed)&&speed>0)detail+=(detail?'  ·  ':'')+bytes(speed)+'/s';
    if(Number.isFinite(cachePercent)&&state==='Buffering stream')fraction=Math.max(0,Math.min(1,cachePercent/100));
  }
  if(fraction!==null){
    lines.push(rect(64,352,1152,12,'354552'));
    if(fraction>0)lines.push(rect(64,352,Math.round(1152*fraction),12,accent));
  }
  if(detail)lines.push(text(64,382,26,fg,safe(detail,100)));
  if(elapsed>0)lines.push(text(1216,382,22,muted,safe(String(elapsed)+' s elapsed',40),{align:9}));
  if(group){
    lines.push(text(64,435,25,fg,safe(group.ready+' / '+group.total+' theaters ready',70),{bold:true}));
    const pending=group.pending||[];
    if(pending.length)wrap(safe('Waiting: '+pending.join(', '),150),48,2).forEach((s,i)=>lines.push(text(64,475+i*30,23,muted,s)));
  }
  if(error)lines.push(text(64,550,23,'F2AB89',safe(error,100)));
  lines.push(rect(64,598,1152,1,'354552'));
  if(next&&next!==title)lines.push(text(64,625,24,muted,safe('Next: '+displayTitle(next,75),85)));
  else lines.push(text(64,625,24,muted,'Playback requests in MRR chat'));
  return ['osd-overlay',OVERLAY_ID,'ass-events',lines.join('\n'),1280,720,0];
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
