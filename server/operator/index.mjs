// The private operator API and UI. The operator port must not be exposed beyond
// the operator's own network; cross-origin browser requests are refused.
import { redact } from '../diagnostics/problems.mjs';
import { hostState, processes } from '../diagnostics/host.mjs';
import { withoutLocations } from '../diagnostics/locations.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { RECORDING } from '../diagnostics/recorder.mjs';
import { approvedName } from '../storage/paths.mjs';
import { router, json, sameOrigin, serveAsset, mediaRange, mediaType, failure } from '../app/http.mjs';
import { validateConfig } from '../app/config.mjs';
import { streamOriginal, streamEntry } from '../library/reader.mjs';
import { browse } from '../library/catalog/browse.mjs';
import { sourceId } from '../library/catalog/records.mjs';
import { elsewhere } from '../library/catalog/entries.mjs';
import {
  adapterList,
  discoveryServices,
  storageLabel,
  discover,
  browse as browseRemote,
} from '../storage/remote.mjs';
import { hostBrowse } from '../storage/mounts.mjs';

const offset = (query) => Math.max(0, Math.floor(Number(query.get('offset')) || 0));

// desktop: { status(), hardware() } describes the display side for this process.
export function operatorApi(installation, desktop, dist = path.resolve('dist')) {
  const {
    store,
    library,
    players,
    network,
    youtubeRuntime,
    contributions,
    duplicates,
    changes,
    sharedLibrary,
    replays,
    theaterDirectory,
  } = installation;

  async function status() {
    const storage = network.storageStatus();
    return {
      ...desktop.status(),
      uptime: Math.floor(process.uptime()),
      library: library.status(),
      cache: storage.cache,
      storageJobs: storage.jobs,
      recentTransfers: storage.recentTransfers,
      youtubeRuntime: youtubeRuntime.status(),
      updates: await installation.updates.status(),
      problems: installation.diagnostics.recent(5),
      recorder: await installation.recorder.status(),
      sharedLibrary: sharedLibrary.status(),
      network: network.status(),
      contributions: contributions.stats(),
      replays: replays.status(),
      theaters: players.status(),
      theaterDirectory: theaterDirectory.status(),
    };
  }

  // Everything needed to improve this installation, as one document. Every
  // installation it shares with can read it (network/), so it says
  // nothing about where the libraries are.
  async function diagnostics() {
    const c = store.config();
    return withoutLocations(
      {
        at: Date.now(),
        name: c.network.name,
        uptime: Math.floor(process.uptime()),
        version: (await installation.updates.status()).running ?? null,
        host: { ...hostState(), processes: processes() },
        kubo: await network.kuboState(),
        // Each play of the last three hours, and mpv's reads through Kubo.
        plays: players.plays(),
        reads: await network.reads(),
        problems: installation.diagnostics.problems.slice().reverse(),
        chat: installation.diagnostics.chat.slice().reverse(),
        status: await status(),
        config: redact({ ...c, roots: c.roots.map(({ id, enabled }) => ({ id, enabled })) }),
      },
      c.roots,
      storageLabel,
    );
  }
  network.diagnostics = diagnostics;

  // Watch every subsystem's error fields; save the log when it changes.
  installation.diagnosticsTimer = setInterval(
    () =>
      status()
        .then(
          (s) => installation.diagnostics.observe(s),
          (e) => installation.diagnostics.record('diagnostics', e.message),
        )
        .finally(() => installation.diagnostics.save()),
    5000,
  );
  installation.diagnosticsTimer.unref?.();

  // Save a validated configuration and apply it to every subsystem.
  async function saveConfig({ req, res, body }) {
    const next = validateConfig(await body());
    const revision = store.revision,
      previous = store.config();
    if (installation.closing || req.aborted || res.destroyed) return;
    if (store.revision !== revision) throw failure(409, 'Settings changed. Reload and try again.');
    const c = store.saveConfig(next);
    players.apply(c);
    network.changed();
    theaterDirectory.lastPublish = -Infinity;
    if (JSON.stringify(c.roots) !== JSON.stringify(previous.roots)) {
      library.invalidate();
      void library.scan();
    }
    return described(c);
  }
  // The configuration with each storage location's label and whether the
  // library is writable now, for the operator page. Saving drops both again.
  const described = (c) => ({
    ...c,
    cache: { ...c.cache, label: storageLabel(c.cache) },
    roots: c.roots.map((r) => ({ ...r, label: storageLabel(r) })),
  });

  const api = router(
    {
      'GET /api/health': () => ({ ok: true }),
      'GET /api/status': status,
      'GET /api/diagnostics': diagnostics,
      // This installation's document and the latest of every other online one.
      'GET /api/diagnostics/all': async () => [
        await diagnostics(),
        ...(await network.peerDiagnostics()),
      ],
      // The recording of every installation's diagnostics: its days, and one day's file.
      'GET /api/recordings': () => installation.recorder.list(),
      'GET /api/recordings/file': ({ res, query }) => {
        const name = query.get('name') || '';
        if (!RECORDING.test(name)) throw failure(404, 'No such recording');
        const file = path.join(installation.recorder.dir, name);
        return new Promise((resolve, reject) => {
          const stream = fs.createReadStream(file);
          stream.once('error', (e) =>
            reject(e.code === 'ENOENT' ? failure(404, 'No such recording') : e),
          );
          stream.once('open', () => {
            res.writeHead(200, {
              'Content-Type': name.endsWith('.gz') ? 'application/gzip' : 'application/x-ndjson',
              'Cache-Control': 'no-store',
            });
            stream.pipe(res).once('finish', resolve);
          });
        });
      },
      'GET /api/config': () => described(store.config()),
      'PUT /api/config': saveConfig,
      'POST /api/rescan': async ({ body }) => {
        await body();
        void library.scan();
        return { ok: true };
      },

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
        if (!range)
          return void res.writeHead(416, { 'Content-Range': 'bytes */' + row.size }).end();
        const revision = store.revision;
        await streamOriginal(library, row, res, {
          allowed: () => store.revision === revision && !installation.closing,
          range,
          headers: { ...headers, 'Content-Type': mediaType(approvedName(row.relative)) },
        });
      },

      // Copies, deleted items, uploads still arriving and cache transfers.
      'GET /api/activity': async () => {
        const storage = network.storageStatus();
        return {
          items: await changes.activity(),
          uploads: contributions.uploads.uploading(),
          transfers: storage.jobs,
          recentTransfers: storage.recentTransfers,
        };
      },
      'POST /api/activity': async ({ body }) => {
        const { id, action } = await body();
        await changes.act(String(id), String(action));
        return { ok: true };
      },
      // Uploads waiting for approval in or below a tree folder.
      'GET /api/contributions': ({ query }) => ({
        items: duplicates.reviewed(contributions.pending(query.get('folder') || '')),
        stats: contributions.stats(),
      }),
      'POST /api/contributions/review': async ({ body }) => {
        const { files, action } = await body();
        return { results: await contributions.review(files, action) };
      },

      'GET /api/setup/lan-request': () => ({ services: discoveryServices() }),
      'GET /api/setup/hardware': () => desktop.hardware(),
      'GET /api/setup/host-folders': ({ query }) => hostBrowse(query.get('path') || '/'),
      'GET /api/storage/adapters': () => adapterList(),
      'GET /api/nas/discover': () => discover(),
      'POST /api/nas/browse': async ({ body }) => browseRemote(await body()),
    },
    ({ req, res, url }) => {
      // Operator uploads: one file per PUT, published on arrival.
      if (url.pathname === '/api/files')
        return contributions.upload(req, res, url.searchParams, true);
      if (url.pathname.startsWith('/api/')) throw failure(404, 'Not found');
      if (!['GET', 'HEAD'].includes(req.method)) throw failure(405, 'Method not allowed');
      return serveAsset(
        req,
        res,
        dist,
        path.extname(url.pathname) ? decodeURIComponent(url.pathname) : 'index.html',
      );
    },
  );

  return (req, res) =>
    req.url.startsWith('/api/') && !sameOrigin(req)
      ? json(res, 403, { error: 'Cross-origin request denied' })
      : api(req, res);
}
