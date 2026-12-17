// Display-only formatting; never use these titles for media identity or selection.
const extension = /\.(?:mp4|mkv|webm|avi|mov|m4v|mpg|mpeg|ts|flv|wmv|ogv|mp3|flac|wav|ogg|opus|m4a|aac)$/i;
export function displayTitle(value, limit = 120) {
  let title = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (/^https?:\/\//i.test(title)) {
    try { const u = new URL(title); title = u.hostname + u.pathname; } catch {}
  } else {
    const file = title.split(/[\\/]/).pop();
    if (extension.test(file)) {
      title = file.replace(extension, '');
      title = title.replace(/[ ._-]+(?:\d{3,4}p|[48]k|uhd|web[- .]?dl|webrip|bluray|bdrip|hdtv)(?:[ ._-].*)?$/i, '');
      if (title.includes('.') && !title.includes(' ')) title = title.replace(/\./g, ' ');
    }
  }
  const chars = Array.from(title);
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : title;
}
export function playbackState({ state, sync, props, current }) {
  if (state === 'waiting for MRR' || state === 'disabled' || state === 'headless') return state;
  if (sync && sync.phase !== 'playing') {
    return ({ preparing: 'Preparing media', opening: 'Opening media',
      ready: 'Waiting for other theaters', ended: 'Waiting for other theaters',
      failed: 'Playback unavailable' })[sync.phase] || state;
  }
  if (current && props['paused-for-cache']) return 'buffering';
  if (current && props.pause && state === 'playing') return 'paused';
  return state;
}
export function queueLines(titles) {
  return titles.length
    ? titles.slice(0, 10).map((title, i) => (i + 1) + '. ' + displayTitle(title)).join('\n') +
      (titles.length > 10 ? '\n' + titles.length + ' queued in total.' : '')
    : 'Queue is empty.';
}

// One trusted, bounded spectrum graph for direct and proxied mpv playback.
export const AUDIO_VISUALIZER = '[aid1]asplit[ao][a];[a]showfreqs=s=1280x720:mode=bar:fscale=log:ascale=log:colors=0x52b7ff|0x9b72ff:cmode=combined:win_size=4096:averaging=4[vo]';

export function playbackMessage(stage, title) {
  return ({ preparing: 'Preparing: ', queued: 'Queued: ', playing: 'Now playing: ' })[stage] + displayTitle(title);
}
