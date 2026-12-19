// Single byte ranges for browser and mpv reads. Reject malformed/multipart requests.
export function mediaRange(range, size) {
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  let start = 0, end = size - 1;
  if (range !== undefined) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
    if (!match || (!match[1] && !match[2])) return null;
    const [, from, to] = match;
    if (!Number.isSafeInteger(Number(from)) || !Number.isSafeInteger(Number(to))) return null;
    if (from) {
      start = Number(from);
      if (to) end = Math.min(end, Number(to));
    } else start = Math.max(0, size - Number(to));
    if (end < start || start >= size) return null;
  }
  const length = end - start + 1;
  const headers = { 'Accept-Ranges': 'bytes', 'Content-Length': length };
  if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  return { start, end, length, status: range ? 206 : 200, headers };
}

const types = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  mkv: 'video/x-matroska', ogv: 'video/ogg', wav: 'audio/wav', mp3: 'audio/mpeg',
  m4a: 'audio/mp4', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', aac: 'audio/aac',
};
export function mediaType(name) {
  return types[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
}
