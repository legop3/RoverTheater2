// Serve an indexed original through the same boundary for peers and HTTP clients.
import { openMountedFile } from '../storage/local.mjs';
import { pipeline } from 'node:stream/promises';
import { mediaRange } from '../http.mjs';
import { assertLibraryItemPath } from '../storage/paths.mjs';
import { assertLocalStorageBoundaries, assertRootSeparation } from '../storage/boundaries.mjs';
import { cacheLocation } from '../config.mjs';

export async function streamOriginal(library, row, res, { allowed, signal, headers = {}, range = mediaRange(undefined, row.size) }) {
  assertLibraryItemPath(row.relative);
  const config = library.store.config();
  const root = config.roots.find((r) => r.enabled && r.id === row.root_id);
  if (!root || !allowed()) throw Error('Library unavailable');
  const abort = new AbortController();
  const stop = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close', stop);
  const combined = AbortSignal.any([abort.signal, AbortSignal.timeout(86400000), ...(signal ? [signal] : [])]);
  let handle, release;
  try {
    let stream, stat;
    if (row.path.startsWith('nas:')) {
      const url = await library.nas.ensure(row, combined);
      release = library.storage?.acquireLease(url);
      const response = await fetch(url, { signal: combined, redirect: 'error',
        headers: range.status === 206 ? { Range: 'bytes=' + range.start + '-' + range.end } : {} });
      if (response.status !== range.status || Number(response.headers.get('content-length')) !== range.length ||
          (range.status === 206 && response.headers.get('content-range') !== range.headers['Content-Range']))
        throw Error('Original unavailable');
      stream = response.body;
    } else {
      if (!root.path) throw Error('Invalid source type');
      await assertRootSeparation(root, config.roots);
      if (library.storage) await assertLocalStorageBoundaries([root], cacheLocation(config), library.storage.data);
      release = library.storage?.acquireLease(row.path);
      handle = await openMountedFile(root, row, library.mount);
      stat = await handle.stat();
      if (!stat.isFile() || stat.size !== row.size || Math.trunc(stat.mtimeMs) !== row.mtime)
        throw Error('Source changed');
      stream = handle.createReadStream({ autoClose: false, start: range.start, end: range.end });
    }
    combined.throwIfAborted();
    if (!allowed() || res.destroyed) throw Error('Sharing paused');
    res.writeHead?.(range.status, { 'Content-Type': 'application/octet-stream', ...range.headers, ...headers });
    async function* checked() {
      let previous, bytes = 0;
      for await (const chunk of stream) {
        bytes += chunk.length;
        if (!allowed() || bytes > range.length) throw Error('Transfer interrupted');
        if (previous) yield previous;
        previous = chunk;
      }
      const after = await handle?.stat();
      if (!allowed() || bytes !== range.length || (after && (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)))
        throw Error('Original changed while serving');
      if (previous) yield previous;
    }
    await pipeline(checked(), res, { signal: combined });
  } finally {
    res.off('close', stop);
    abort.abort();
    release?.();
    await handle?.close();
  }
}
