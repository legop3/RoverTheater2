// The one HTTP toolkit for every listener: the private operator API and the
// public upload site.
import fs from 'node:fs/promises';
import path from 'node:path';

// An error whose message is safe to show to the caller, with its status.
export const failure = (status, message) => Object.assign(Error(message), { status });

// The chunks of a fetch response, ending with signal's reason if it aborts.
// fetch's own abort can stop reaching a body it streams once Node collects
// the request, so this cancels the reader itself.
export async function* readBody(response, signal) {
  const reader = response.body.getReader(),
    cancel = () => reader.cancel(signal.reason).catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (let r; !(r = await reader.read()).done;) yield r.value;
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export function json(res, code, value) {
  if (res.destroyed) return;
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}

// A bounded JSON body. Every JSON request must say so, which also stops simple
// cross-site form posts.
export async function readJson(req, limit = 262144) {
  if (!req.headers['content-type']?.startsWith('application/json'))
    throw failure(415, 'Expected JSON');
  let n = 0;
  const chunks = [];
  for await (const c of req) {
    n += c.length;
    if (n > limit) throw failure(413, 'Request too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

// Routes are 'METHOD /path' keys. A handler gets { req, res, url, query, body }
// (body is read lazily) and returns a value to send as JSON, or sends the
// response itself and returns undefined. A thrown error becomes a JSON error with
// its status (400 by default). Unknown routes fall through to `fallback`.
export function router(routes, fallback = ({ res }) => json(res, 404, { error: 'Not found' })) {
  const table = new Map(Object.entries(routes));
  return async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return json(res, 400, { error: 'Invalid request' });
    }
    const context = { req, res, url, query: url.searchParams, body: () => readJson(req) };
    try {
      const handler = table.get(req.method + ' ' + url.pathname);
      const value = await (handler ? handler(context) : fallback(context));
      if (value !== undefined && !res.headersSent) json(res, 200, value);
    } catch (e) {
      if (res.headersSent) res.destroy();
      else json(res, e.status || 400, { error: e.message });
    }
  };
}

// Reject cross-origin requests from browsers; the operator port must still remain private.
export function sameOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}

const assetTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
};
// Serve one built asset from dir. HTML is revalidated; hashed assets are cached.
export async function serveAsset(req, res, dir, name, { immutable = false } = {}) {
  dir = path.resolve(dir);
  const file = path.resolve(dir, '.' + path.posix.normalize('/' + name));
  const type = assetTypes[path.extname(file)];
  if (!file.startsWith(dir + path.sep) || !type) return json(res, 404, { error: 'Not found' });
  let data;
  try {
    data = await fs.readFile(file);
  } catch {
    return json(res, 404, { error: 'Page assets unavailable; run npm run build' });
  }
  res.writeHead(200, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': file.endsWith('.html')
      ? 'no-cache'
      : immutable
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=3600',
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

// Single byte ranges for browser and mpv reads. Reject malformed/multipart requests.
export function mediaRange(range, size) {
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  let start = 0,
    end = size - 1;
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

const mediaTypes = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  ogv: 'video/ogg',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  aac: 'audio/aac',
};
export function mediaType(name) {
  return mediaTypes[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
}
