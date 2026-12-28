// Titles, playback states and chat messages as people read them.

import { isMediaName, mediaStem } from '../../storage/paths.mjs';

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
