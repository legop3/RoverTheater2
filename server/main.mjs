import { Installation } from './installation.mjs';
import { streamOriginal } from './library-reader.mjs';
import { sourceId } from './media-catalog.mjs';
import { mediaRange, mediaType } from './media-http.mjs';
import {validateConfig} from './config.mjs';
// Process entry point, desktop integration and private operator HTTP API.

import http from 'node:http';
import fs from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { validateRemote } from './remote-storage.mjs';
import { hostBrowse } from './host-storage.mjs';
import { hardware, mountedFolders, instances } from './setup.mjs';
import { configureDisplay } from './display.mjs';
import { desktopHardware, desktopSpawn, initDesktop } from './desktop-link.mjs';
import { parseArgs } from 'node:util';
// Internal CLI flags select data directory and listeners; operator settings live in the database.
const { values: args } = parseArgs({
  options: {
    data: { type: 'string', default: '/data' },
    port: { type: 'string', default: '8080' },
    'upload-port': { type: 'string', default: '8081' },
    desktop: { type: 'boolean', default: false },
  },
});
// Choose native or isolated desktop-worker playback according to the Compose entry point.
const nativeDisplay = configureDisplay();
if (args.desktop) await initDesktop();
let display = args.desktop ? await desktopHardware() : nativeDisplay,
  headless = display.headless,
  desktopProbe = null,
  lastDesktopProbe = 0;
const installation = new Installation(args.data, {
  headless, managedChat:true, ...(args.desktop ? {spawnProcess:desktopSpawn} : {}),
});
const {store,library,players,network,pressure,nas,youtubeRuntime,contributions,
  duplicates,operations,sharedLibrary,replays,theaterDirectory} = installation;
// Refresh the detected desktop session, updating players when the user logs in or out.
function refreshDesktop() {
  if (!args.desktop) return Promise.resolve(display);
  if (desktopProbe) return desktopProbe;
  desktopProbe = desktopHardware()
    .then((d) => {
      const changed = headless !== d.headless;
      display = d;
      headless = d.headless;
      players.options.headless = headless;
      for (const t of players.items.values()) {
        if (changed && headless) {
          t.cancelPrepare();
          t.proc?.kill('SIGTERM');
        }
        t.headless = headless;
      }
      return d;
    })
    .finally(() => {
      desktopProbe = null;
    });
  return desktopProbe;
}
const dist = path.resolve('dist'),
  types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
  };
// Standard no-store JSON API response.
function json(res, code, body) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}
// Bound JSON request bodies before parsing; large binary uploads use the separate public listener.
async function body(req) {
  let n = 0;
  const chunks = [];
  for await (const c of req) {
    n += c.length;
    if (n > 262144) throw Error('Request too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}
// Reject cross-origin operator API mutations; the operator port must still remain private.
function sameOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}
// Combine live subsystem snapshots without requiring UI clients to contact internal services.
const status = () => {
  const storage=pressure.operatorStatus(network.storageEstimates());
  return {
  phase: 'theater-integration',
  headless,
  uptime: Math.floor(process.uptime()),
  display: {
    wayland: display.wayland,
    x11: display.x11,
    audio: args.desktop ? display.audioMapped : display.audio,
    automatic: args.desktop,
    errors: display.errors || [],
  },
  library: library.status(),
  storage: storage.locations,
  storageSummary:storage.summary,
  storageVolumes:storage.volumes,
  storageJobs:storage.jobs,
  recentTransfers:storage.recentTransfers,
  storageFailure:storage.lastFailure,
  storageError:storage.error,
  youtubeRuntime: youtubeRuntime.status(),
  sharedLibrary: sharedLibrary.status(),
  network: network.status(),
  contributions: contributions.stats(),
  replays: replays.status(),
  theaters: players.status(),
  theaterDirectory: theaterDirectory.status(),
  };
};
// Route private operator API requests and serve the built React management bundle.
const server = http.createServer(installation.operatorHandler(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    // Operator API access remains separate from the public contribution service.
    if (url.pathname.startsWith('/api/')) {
      if (!sameOrigin(req)) return json(res, 403, { error: 'Cross-origin request denied' });
      if (req.method === 'GET' && url.pathname === '/api/health')
        return json(res, 200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/api/status') return json(res, 200, status());
      if (url.pathname === '/api/library/operations') {
        if (req.method === 'GET') return json(res,200,operations.list(url.searchParams.get('root'),
          Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0))));
        if (req.method === 'POST') {
          const request = await body(req);
          if (request.id && !['restore','retry','discard'].includes(request.action))
            throw Error('Unknown library recovery action');
          const result = request.id && request.action==='discard'
            ? await operations.discard(request.id,request.confirmation)
            : request.id ? await operations.resume(request.id,request.action === 'restore')
            : await operations.start(request);
          return json(res,200,result);
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/library/rename-batch') {
        const {root,path,entries,version} = await body(req);
        return json(res,200,await library.renameBatch(root,path,entries,version));
      }
      if (req.method === 'POST' && url.pathname === '/api/library/rename') {
        const { root, path, name, newName, version } = await body(req);
        await library.renameFile(root, path, name, newName, version);
        return json(res, 200, {name:newName});
      }
      if (req.method === 'POST' && url.pathname === '/api/library/directory') {
        const { root, path, name, version } = await body(req);
        await library.createFolder(root, path, name, version);
        return json(res, 201, { name });
      }
      if (req.method === 'GET' && url.pathname === '/api/library/directory') {
        const query = url.searchParams;
        return json(res, 200, await library.directory(query.get('root'), query.get('path') || '', {
          after: query.get('after') || '', version: query.get('version') || '',
          limit: Number(query.get('limit') ?? 100),
        }));
      }
      if (req.method === 'POST' && url.pathname === '/api/library/duplicates') {
        const {cancel,includePending} = await body(req);
        if (cancel) await duplicates.close();
        else duplicates.start(includePending === true);
        return json(res, 202, duplicates.status);
      }
      if (req.method === 'GET' && url.pathname === '/api/library/preview') {
        const id = url.searchParams.get('id');
        const row = library.rows.find(r => 'local:' + sourceId(network.id, r) === id);
        if (!row) return json(res,404,{error:'Library item unavailable. Refresh the catalog.'});
        const range = mediaRange(req.headers.range, row.size);
        if (!range) return res.writeHead(416, {'Content-Range':'bytes */'+row.size}).end();
        const revision = store.revision;
        await streamOriginal(library,row,res,{
          allowed:() => store.revision === revision && !closing,
          range, headers:{
            'Content-Type':mediaType(row.relative), 'Cache-Control':'no-store',
            'Content-Security-Policy':"default-src 'none'; sandbox", 'X-Content-Type-Options':'nosniff',
          },
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/library')
        return json(
          res,
          200,
          sharedLibrary.catalog(
            url.searchParams.get('q') || '',
            Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0)),
            url.searchParams.get('filter') || 'all',
            url.searchParams.get('sort'), duplicates,
          ),
        );
      if (req.method === 'GET' && url.pathname === '/api/contributions') {
        const page = contributions.submissions.operatorPage(url.searchParams);
        return json(res, 200, { ...page,items:duplicates.reviewed(page.items),
          scan:duplicates.status,stats:contributions.stats() });
      }
      if (req.method === 'GET' && url.pathname === '/api/contributions/file') {
        const id=url.searchParams.get('id') || '';
        const pending = store.db.prepare("SELECT size FROM submission_files WHERE id=? AND state='pending'").get(id);
        if (pending) {
          const range = mediaRange(req.headers.range, pending.size);
          if (!range) return res.writeHead(416, { 'Content-Range': 'bytes */' + pending.size }).end();
          const preview = url.searchParams.get('preview') === '1';
          const abort=new AbortController();
          const stop=()=>abort.abort();
          res.once('close',stop);
          try{
            await contributions.submissions.preview(id,async(stream,file)=>{
              res.writeHead(range.status,{...range.headers,
                'Content-Security-Policy': "default-src 'none'; sandbox",
                'Content-Type':preview ? mediaType(file.relative) : 'application/octet-stream',
                'Content-Disposition':(preview ? 'inline' : 'attachment') + "; filename*=UTF-8''"+encodeURIComponent(file.relative.split('/').at(-1)),
                'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
              await pipeline(stream,res);
            },abort.signal,range);
          }finally{res.off('close',stop);}
          return;
        }
        return json(res,404,{error:'Unknown submission file'});
      }
      if (req.method === 'POST' && url.pathname === '/api/contributions/review') {
        if (!req.headers['content-type']?.startsWith('application/json'))
          return json(res, 415, { error: 'Expected JSON' });
        const { id, action, path, files } = await body(req);
        if (files !== undefined)
          return json(res, 200, { results: await contributions.reviewBatch(files, action) });
        await contributions.review(id, action, path);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/api/setup/connectivity-request') {
        const c = network.cfg();
        return json(res, 200, {
          enabled: c.enabled && network.shaped && c.autoMapping && !c.publicHost,
          ports: network.activeRepos().map((r) => r.port),
          // LAN discovery is independent of automatic WAN port mapping.
          lanEnabled: c.enabled && network.shaped,
          lanPeers: c.enabled && network.shaped
            ? network.activeRepos().map((r) => ({ peer: r.info.id, port: r.port }))
            : [],
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/setup/hardware')
        return json(res, 200, args.desktop ? await refreshDesktop() : await hardware(display));
      if (req.method === 'GET' && url.pathname === '/api/setup/host-folders')
        return json(res, 200, await hostBrowse(url.searchParams.get('path') || '/'));
      if (req.method === 'GET' && url.pathname === '/api/setup/folders')
        return json(res, 200, await mountedFolders(url.searchParams.get('path') || '/media'));
      if (req.method === 'GET' && url.pathname === '/api/setup/instances')
        return json(res, 200, { instances: await instances() });
      if (req.method === 'GET' && url.pathname === '/api/nas/discover')
        return json(res, 200, await nas.discover());
      if (req.method === 'POST' && url.pathname === '/api/nas/browse') {
        if (!req.headers['content-type']?.startsWith('application/json'))
          return json(res, 415, { error: 'Expected JSON' });
        return json(res, 200, { items: await nas.browse(await body(req)) });
      }
      if(req.method==='POST'&&url.pathname==='/api/storage/test'){
        if(!req.headers['content-type']?.startsWith('application/json'))return json(res,415,{error:'Expected JSON'});
        const input=await body(req);
        const remote=validateRemote(input.remote||{});
        if((remote.protocol==='s3'&&!remote.bucket)||(remote.protocol==='smb'&&!remote.share))throw Error('Select a share or bucket');
        return json(res,200,await pressure.remote.probe({id:'probe',type:'remote',remote,enabled:true,minFreeBytes:0,maxBytes:1e6}));
      }
      if (req.method === 'GET' && url.pathname === '/api/config')
        return json(res, 200, store.config());
      if (req.method === 'PUT' && url.pathname === '/api/config') {
        if (!req.headers['content-type']?.startsWith('application/json'))
          return json(res, 415, { error: 'Expected JSON' });
        const next = validateConfig(await body(req));
        const revision = store.revision;
        const previous = store.config();
        const replayBinding = await replays.validateConfig(next, previous);
        const binding=await contributions.publications.validateConfig(next,previous);
        if (library.mutating && (JSON.stringify(next.roots) !== JSON.stringify(previous.roots) ||
            JSON.stringify(next.storage) !== JSON.stringify(previous.storage)))
          return json(res, 409, { error: 'A library operation is in progress' });
        if (installation.closing || req.aborted || res.destroyed) return;
        if (store.revision !== revision)
          return json(res, 409, { error: 'Settings changed. Reload and try again.' });
        let c;
        store.db.exec('BEGIN IMMEDIATE');
        try {
          c = store.saveConfig(next);
          contributions.publications.bind(binding);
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
        return json(res, 200, c);
      }
      if (req.method === 'POST' && url.pathname === '/api/rescan') {
        if (!req.headers['content-type']?.startsWith('application/json'))
          return json(res, 415, { error: 'Expected JSON' });
        void library.scan();
        return json(res, 202, { ok: true });
      }
      return json(res, 404, { error: 'Not found' });
    }
    if (!['GET', 'HEAD'].includes(req.method))
      return json(res, 405, { error: 'Method not allowed' });
    let file = path.resolve(dist, '.' + decodeURIComponent(url.pathname));
    if (file !== dist && !file.startsWith(dist + '/'))
      return json(res, 403, { error: 'Invalid path' });
    if (!path.extname(file)) file = path.join(dist, 'index.html');
    try {
      const data = await fs.readFile(file);
      res.writeHead(200, {
        'Content-Type': types[path.extname(file)] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': file.endsWith('.html') ? 'no-cache' : 'public, max-age=3600',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch {
      return json(res, 404, { error: 'UI not found; run npm run build' });
    }
  } catch (e) {
    if (!res.headersSent) json(res, 400, { error: e.message });
    else res.destroy();
  }
}));
let closing = false;
async function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  const timeout = setTimeout(() => process.exit(1), 10000);
  try {
    await installation.close();
    await desktopProbe;
  } catch (error) {
    console.error('Installation shutdown failed',error);
    code = 1;
  } finally {
    clearTimeout(timeout);
    nativeDisplay.cleanup();
    process.exit(code);
  }
}
process.on('SIGTERM', () => shutdown());
process.on('SIGINT', () => shutdown());
try {
  await installation.start(server,Number(args.port),Number(args['upload-port']),() => {
    if (args.desktop && Date.now() - lastDesktopProbe > 5000) {
      lastDesktopProbe = Date.now();
      void refreshDesktop().catch(error => console.error('Desktop refresh failed',error));
    }
  });
  console.log('RoverTheater2 ready');
} catch (error) {
  if (!closing) {
    console.error('Installation startup failed',error);
    await shutdown(1);
  }
}
