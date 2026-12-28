// The operator's library: the file manager's listing, folders, stream files,
// renames, copies and moves, and previews of any file.
import { approvedName } from '../storage/paths.mjs';
import { mediaRange, mediaType, failure } from '../app/http.mjs';
import { streamOriginal, streamEntry } from '../library/reader.mjs';
import { browse } from '../library/catalog/browse.mjs';
import { sourceId } from '../library/catalog/records.mjs';
import { elsewhere } from '../library/catalog/entries.mjs';

const offset = (query) => Math.max(0, Math.floor(Number(query.get('offset')) || 0));

export function libraryRoutes(installation) {
  const { store, library, network, duplicates, changes, sharedLibrary } = installation;
  return {
    'GET /api/library': ({ query }) =>
      browse(
        sharedLibrary,
        query.get('q') || '',
        offset(query),
        query.get('filter') || 'all',
        query.get('sort'),
        duplicates,
        query.get('path') || '',
        Math.min(2000, Math.max(1, Math.floor(Number(query.get('limit')) || 100))),
      ),
    'GET /api/library/directory': ({ query }) =>
      library.directory(query.get('root'), query.get('path') || '', {
        after: query.get('after') || '',
        limit: Number(query.get('limit') ?? 100),
      }),
    'POST /api/library/directory': async ({ body }) => {
      const { root, path, name } = await body();
      await library.createFolder(root, path, name);
      return { name };
    },
    'POST /api/library/stream': async ({ body }) => {
      const { root, path, name, url } = await body();
      return library.addStream(root, path || '', name, url);
    },
    'POST /api/library/rename': async ({ body }) => {
      const { root, path, name, newName } = await body();
      await library.renameFile(root, path, name, newName);
      return { name: newName };
    },
    'POST /api/library/rename-batch': async ({ body }) => {
      const { root, path, entries } = await body();
      return library.renameBatch(root, path, entries);
    },
    'POST /api/library/operations': async ({ body }) => changes.start(await body()),
    // The one folder MRR replays are saved in, or null for none (PLAN.md 1.4 Library item 8).
    'POST /api/library/replay-folder': async ({ body }) => {
      const { path } = await body();
      return {
        replayFolder: store.saveConfig({ ...store.config(), replayFolder: path ?? null })
          .replayFolder,
      };
    },
    // A tree folder's entries and subfolders on other installations or only in the cache.
    'GET /api/library/elsewhere': ({ query }) => elsewhere(library, query.get('path') || ''),
    'GET /api/library/preview': async ({ req, res, query }) => {
      const headers = {
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
      };
      // An entry from elsewhere opens through library.open and streams from its managed copy.
      if (query.has('entry')) {
        const item = JSON.parse(query.get('entry'));
        if (item?.kind !== 'entry' || typeof item.relative !== 'string')
          throw failure(400, 'Invalid entry');
        return streamEntry(library, item, res, {
          range: req.headers.range,
          headers: { ...headers, 'Content-Type': mediaType(item.relative) },
        });
      }
      // A catalog id, or a library and path from the folder view.
      const id = query.get('id'),
        root = query.get('root'),
        relative = query.get('path');
      const row = id
        ? library.rows.find((r) => 'local:' + sourceId(network.id, r) === id)
        : [...library.rows, ...(library.waiting.get(root) || [])].find(
            (r) => r.root_id === root && r.relative === relative,
          );
      if (!row) throw failure(404, 'Library item unavailable. Refresh the catalog.');
      const range = mediaRange(req.headers.range, row.size);
      if (!range) return void res.writeHead(416, { 'Content-Range': 'bytes */' + row.size }).end();
      const revision = store.revision;
      await streamOriginal(library, row, res, {
        allowed: () => store.revision === revision && !installation.closing,
        range,
        headers: { ...headers, 'Content-Type': mediaType(approvedName(row.relative)) },
      });
    },
  };
}
