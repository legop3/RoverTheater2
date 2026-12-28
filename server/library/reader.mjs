// Serve an indexed original through the same boundary for peers and HTTP clients.
import { openMountedFile } from '../storage/local.mjs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { mediaRange } from '../app/http.mjs';
import { assertLibraryItemPath } from '../storage/paths.mjs';

export async function streamOriginal(
  library,
  row,
  res,
  { allowed, signal, headers = {}, range = mediaRange(undefined, row.size) },
) {
  assertLibraryItemPath(row.relative);
  const config = library.store.config();
  const root = config.roots.find((r) => r.enabled && r.id === row.root_id);
  if (!root || !allowed()) throw Error('Library unavailable');
  const abort = new AbortController();
  const stop = () => {
    if (!res.writableFinished) abort.abort();
  };
  res.once('close', stop);
  const combined = AbortSignal.any([
    abort.signal,
    AbortSignal.timeout(86400000),
    ...(signal ? [signal] : []),
  ]);
  let handle;
  try {
    handle = await openMountedFile(root, row, library.mount);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== row.size || Math.trunc(stat.mtimeMs) !== row.mtime)
      throw Error('Source changed');
    const stream = handle.createReadStream({
      autoClose: false,
      start: range.start,
      end: range.end,
    });
    combined.throwIfAborted();
    if (!allowed() || res.destroyed) throw Error('Sharing paused');
    res.writeHead?.(range.status, {
      'Content-Type': 'application/octet-stream',
      ...range.headers,
      ...headers,
    });
    async function* checked() {
      let previous,
        bytes = 0;
      for await (const chunk of stream) {
        bytes += chunk.length;
        if (!allowed() || bytes > range.length) throw Error('Transfer interrupted');
        if (previous) yield previous;
        previous = chunk;
      }
      const after = await handle?.stat();
      if (
        !allowed() ||
        bytes !== range.length ||
        (after && (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs))
      )
        throw Error('Original changed while serving');
      if (previous) yield previous;
    }
    await pipeline(checked(), res, { signal: combined });
  } finally {
    res.off('close', stop);
    abort.abort();
    await handle?.close();
  }
}

// Serve one catalog entry from whichever source opens (library.open): a file
// here from its library, or a peer's file or cache copy from Kubo by CID.
export async function streamEntry(
  library,
  item,
  res,
  { range: header, headers = {}, allowed = () => true, signal } = {},
) {
  const opened = await library.open(item, { signal });
  try {
    if (!opened.url.startsWith('http://127.0.0.1:')) {
      const row = library.rows.find((r) => r.path === opened.sourcePath);
      if (!row) throw Error('Library item unavailable');
      const range = mediaRange(header, row.size);
      if (!range) return void res.writeHead(416, { 'Content-Range': 'bytes */' + row.size }).end();
      return await streamOriginal(library, row, res, { allowed, signal, headers, range });
    }
    const upstream = await fetch(opened.url, { headers: header ? { Range: header } : {}, signal });
    const pass = ['content-length', 'content-range', 'accept-ranges'].filter((h) =>
      upstream.headers.has(h),
    );
    res.writeHead(upstream.status, {
      ...headers,
      ...Object.fromEntries(pass.map((h) => [h, upstream.headers.get(h)])),
    });
    await pipeline(Readable.fromWeb(upstream.body), res);
  } finally {
    opened.release?.();
  }
}
