// The private operator API and UI. The operator port must not be exposed beyond
// the operator's own network; cross-origin browser requests are refused.
import { redact } from './diagnostics.mjs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { router, json, sameOrigin, serveAsset, mediaRange, mediaType, failure } from './http.mjs';
import { validateConfig } from './config.mjs';
import { streamOriginal } from './library/reader.mjs';
import { browse, sourceId } from './library/catalog.mjs';
import { validateRemote } from './storage/remote.mjs';
import { hostBrowse } from './storage/host.mjs';
import { hardware, mountedFolders, instances } from './desktop/setup.mjs';

const offset = (query) => Math.max(0, Math.floor(Number(query.get('offset')) || 0));

// desktop: { status(), hardware() } describes the display side for this process.
export function operatorApi(installation, desktop, dist = path.resolve('dist')) {
  const { store, library, players, network, pressure, nas, youtubeRuntime, contributions,
    duplicates, operations, sharedLibrary, replays, theaterDirectory } = installation;

  // Combine live subsystem snapshots so the UI never contacts internal services.
  async function status() {
    const storage = pressure.operatorStatus(network.storageEstimates());
    return {
      ...desktop.status(),
      uptime: Math.floor(process.uptime()),
      library: library.status(),
      storage: storage.locations, storageSummary: storage.summary, storageVolumes: storage.volumes,
      storageJobs: storage.jobs, recentTransfers: storage.recentTransfers,
      storageFailure: storage.lastFailure, storageError: storage.error,
      youtubeRuntime: youtubeRuntime.status(),
      updates: await installation.updates.status(),
      problems: installation.diagnostics.recent(5),
      sharedLibrary: sharedLibrary.status(),
      network: network.status(),
      contributions: contributions.stats(),
      replays: replays.status(),
      theaters: players.status(),
      theaterDirectory: theaterDirectory.status(),
    };
  }

  // Watch every subsystem's error fields; save the log when it changes.
  installation.diagnosticsTimer = setInterval(() => status()
    .then((s) => installation.diagnostics.observe(s), (e) => installation.diagnostics.record('diagnostics', e.message))
    .finally(() => installation.diagnostics.save()), 5000);
  installation.diagnosticsTimer.unref?.();

  // Save a validated configuration and apply it to every subsystem.
  async function saveConfig({ req, res, body }) {
    const next = validateConfig(await body());
    const revision = store.revision, previous = store.config();
    const replayBinding = await replays.validateConfig(next);
    const bindings = await contributions.publications.validateConfig(next);
    if (library.mutating && (JSON.stringify(next.roots) !== JSON.stringify(previous.roots) ||
        JSON.stringify(next.storage) !== JSON.stringify(previous.storage)))
      throw failure(409, 'A library operation is in progress');
    if (installation.closing || req.aborted || res.destroyed) return;
    if (store.revision !== revision) throw failure(409, 'Settings changed. Reload and try again.');
    let c;
    store.db.exec('BEGIN IMMEDIATE');
    try {
      c = store.saveConfig(next);
      contributions.publications.bind(bindings);
      replays.bind(replayBinding);
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
    players.apply(c);
    network.changed();
    theaterDirectory.lastPublish = -Infinity;
    if (JSON.stringify(c.roots) !== JSON.stringify(previous.roots)) {
      library.invalidate();
      void library.scan();
    }
    return c;
  }

  const api = router({
    'GET /api/health': () => ({ ok: true }),
    'GET /api/status': status,
    // Everything needed to debug this installation from another machine on the LAN.
    'GET /api/diagnostics': async () => ({ at: Date.now(), uptime: Math.floor(process.uptime()),
      version: (await installation.updates.status()).running ?? null,
      problems: installation.diagnostics.problems.slice().reverse(), chat: installation.diagnostics.chat.slice().reverse(),
      status: await status(), config: redact(store.config()) }),
    'GET /api/config': () => store.config(),
    'PUT /api/config': saveConfig,
    'POST /api/rescan': async ({ body }) => { await body(); void library.scan(); return { ok: true }; },

    'GET /api/library': ({ query }) => browse(sharedLibrary, query.get('q') || '', offset(query),
      query.get('filter') || 'all', query.get('sort'), duplicates, query.get('path') || ''),
    'GET /api/library/directory': ({ query }) => library.directory(query.get('root'), query.get('path') || '', {
      after: query.get('after') || '', version: query.get('version') || '', limit: Number(query.get('limit') ?? 100) }),
    'POST /api/library/directory': async ({ body }) => {
      const { root, path, name, version } = await body();
      await library.createFolder(root, path, name, version);
      return { name };
    },
    'POST /api/library/stream': async ({ body }) => {
      const { root, path, name, url } = await body();
      return library.addStream(root, path || '', name, url);
    },
    'POST /api/library/rename': async ({ body }) => {
      const { root, path, name, newName, version } = await body();
      await library.renameFile(root, path, name, newName, version);
      return { name: newName };
    },
    'POST /api/library/rename-batch': async ({ body }) => {
      const { root, path, entries, version } = await body();
      return library.renameBatch(root, path, entries, version);
    },
    'POST /api/library/operations': async ({ body }) => operations.start(await body()),
    'POST /api/library/duplicates': async ({ body }) => {
      const { cancel, includePending } = await body();
      if (cancel) await duplicates.close();
      else duplicates.start(includePending === true);
      return duplicates.status;
    },
    'GET /api/library/preview': async ({ req, res, query }) => {
      // A catalog id, or a library and path from the folder view.
      const id = query.get('id'), root = query.get('root'), relative = query.get('path');
      const row = library.rows.find((r) => id ? 'local:' + sourceId(network.id, r) === id : r.root_id === root && r.relative === relative);
      if (!row) throw failure(404, 'Library item unavailable. Refresh the catalog.');
      const range = mediaRange(req.headers.range, row.size);
      if (!range) return void res.writeHead(416, { 'Content-Range': 'bytes */' + row.size }).end();
      const revision = store.revision;
      await streamOriginal(library, row, res, {
        allowed: () => store.revision === revision && !installation.closing, range,
        headers: { 'Content-Type': mediaType(row.relative), 'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff' },
      });
    },

    // Long-running work: durable jobs, uploads still arriving and cache transfers.
    'GET /api/activity': ({ query }) => {
      const storage = pressure.operatorStatus(network.storageEstimates());
      return { ...installation.jobs.activity(offset(query)), uploads: contributions.submissions.uploading(),
        transfers: storage.jobs, recentTransfers: storage.recentTransfers };
    },
    'POST /api/activity': async ({ body }) => {
      const { id, action, confirmation } = await body();
      await installation.jobs.act(String(id), String(action), { confirmation });
      return { ok: true };
    },
    'GET /api/contributions': ({ query }) => {
      const page = contributions.submissions.operatorPage(query);
      return { ...page, items: duplicates.reviewed(page.items), scan: duplicates.status, stats: contributions.stats() };
    },
    'GET /api/contributions/file': async ({ req, res, query }) => {
      const id = query.get('id') || '';
      const pending = store.db.prepare("SELECT size FROM submission_files WHERE id=? AND state='pending'").get(id);
      if (!pending) throw failure(404, 'Unknown submission file');
      const range = mediaRange(req.headers.range, pending.size);
      if (!range) return void res.writeHead(416, { 'Content-Range': 'bytes */' + pending.size }).end();
      const inline = query.get('preview') === '1';
      const abort = new AbortController(), stop = () => abort.abort();
      res.once('close', stop);
      try {
        await contributions.submissions.preview(id, async (stream, file) => {
          res.writeHead(range.status, { ...range.headers,
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'Content-Type': inline ? mediaType(file.relative) : 'application/octet-stream',
            'Content-Disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" +
              encodeURIComponent(file.relative.split('/').at(-1)),
            'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          await pipeline(stream, res);
        }, abort.signal, range);
      } finally { res.off('close', stop); }
    },
    'POST /api/contributions/review': async ({ body }) => {
      const { id, action, path, files } = await body();
      if (files !== undefined) return { results: await contributions.reviewBatch(files, action) };
      await contributions.review(id, action, path);
      return { ok: true };
    },

    'GET /api/setup/connectivity-request': () => {
      const c = network.cfg(), on = c.enabled && network.shaped;
      return {
        enabled: on && c.autoMapping && !c.publicHost,
        ports: network.activeRepos().map((r) => r.port),
        // LAN discovery is independent of automatic WAN port mapping.
        lanEnabled: on,
        lanPeers: on ? network.activeRepos().map((r) => ({ peer: r.info.id, port: r.port })) : [],
      };
    },
    'GET /api/setup/hardware': () => desktop.hardware(),
    'GET /api/setup/host-folders': ({ query }) => hostBrowse(query.get('path') || '/'),
    'GET /api/setup/folders': ({ query }) => mountedFolders(query.get('path') || '/media'),
    'GET /api/setup/instances': async () => ({ instances: await instances() }),
    'GET /api/nas/discover': () => nas.discover(),
    'POST /api/nas/browse': async ({ body }) => ({ items: await nas.browse(await body()) }),
    'POST /api/storage/test': async ({ body }) => {
      const remote = validateRemote((await body()).remote || {});
      if ((remote.protocol === 's3' && !remote.bucket) || (remote.protocol === 'smb' && !remote.share))
        throw Error('Select a share or bucket');
      return pressure.remote.probe({ id: 'probe', remote, enabled: true, minFreeBytes: 0, maxBytes: 1e6 });
    },
  }, ({ req, res, url }) => {
    // Operator uploads use the contribution submission protocol under /api/upload.
    if (url.pathname === '/api/upload' || url.pathname.startsWith('/api/upload/'))
      return contributions.upload(req, res, '/submission' + url.pathname.slice('/api/upload'.length), true);
    if (url.pathname.startsWith('/api/')) throw failure(404, 'Not found');
    if (!['GET', 'HEAD'].includes(req.method)) throw failure(405, 'Method not allowed');
    return serveAsset(req, res, dist, path.extname(url.pathname) ? decodeURIComponent(url.pathname) : 'index.html');
  });

  return (req, res) => req.url.startsWith('/api/') && !sameOrigin(req)
    ? json(res, 403, { error: 'Cross-origin request denied' }) : api(req, res);
}
