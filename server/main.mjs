import {validateConfig} from './config.mjs';
// Application entry point and private operator HTTP API. Owns SQLite, media index, networking, NAS cache, contribution service and theater state; the public upload listener is separate.

import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { Store } from './store.mjs';
import { Library } from './library.mjs';
import { Players } from './player.mjs';
import { StorageNetwork } from './network.mjs';
import { Contributions } from './contributions.mjs';
import { TheaterDirectory } from './theater-directory.mjs';
import { Nas } from './nas.mjs';
import { YoutubeRuntime } from './youtube-runtime.mjs';
import { MediaStorage } from './media-storage.mjs';
import { validateRemote } from './remote-storage.mjs';
import { hostBrowse } from './host-storage.mjs';
import { SharedLibrary } from './shared-library.mjs';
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
// Construct the dependency graph; the facade is later connected to cache, contributions and storage networking.
const store = new Store(args.data),
  library = new Library(store),
  players = new Players(library, store, {
    headless,
    managedChat: true,
    ...(args.desktop ? { spawnProcess: desktopSpawn } : {}),
  });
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
// Initialize storage networking independently of player discovery.
const pressure = new MediaStorage(store, args.data);
await pressure.init(args.data);
await pressure.listen();
const network = new StorageNetwork(store, library, args.data);
network.pressure = pressure;
library.network = network;
library.storage = pressure;
// Connect attached network originals to the private range reader.
const nas = new Nas(store, args.data);
library.nas = nas;
nas.storage = pressure;
pressure.reclaimReplicas = async (loc, bytes, options) => {
  const repo = network.repos.get(loc.id);
  if (repo?.info) await network.reclaimPlaybackSpace(repo.config.path, bytes, { repo, ...options });
};
const youtubeRuntime = new YoutubeRuntime(args.data, { reserve: pressure.reserve.bind(pressure) });
process.env.RT2_YTDLP_DIR = youtubeRuntime.dir;
await youtubeRuntime.init();
void youtubeRuntime.tick();
// Set up the approved-upload source alongside the ordinary indexed library.
const contributions = new Contributions(store, args.data);
contributions.storage = pressure;
library.contributions = contributions;
contributions.library=library;
// Create the unified catalog and private original-file transport before accepting requests.
const sharedLibrary = new SharedLibrary(network, library, store, nas);
library.sharedLibrary = sharedLibrary;
await sharedLibrary.listen();
// The public upload service uses its own listener and static bundle.
const uploadServer = contributions.listen(Number(args['upload-port']));
players.apply(store.config());
// Independent cross-instance player routing; no dependency on enabling IPFS sharing.
const theaterDirectory = new TheaterDirectory(network.id, players, store);
// Read protection at eviction time rather than relying only on a heartbeat snapshot.
const protectedPaths = () => new Set([
  ...[...players.items.values()].flatMap((t) => [t.current?.path,
    t.preparing?.result?.item?.path, t.prefetch?.result?.item?.path, t.sync?.item?.path]),
  ...theaterDirectory.groups.protectedPaths(),
].filter(Boolean));
network.liveProtection = protectedPaths;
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
  storageFailure:storage.lastFailure,
  storageError:storage.error,
  youtubeRuntime: youtubeRuntime.status(),
  sharedLibrary: sharedLibrary.status(),
  network: network.status(),
  contributions: contributions.stats(),
  theaters: players.status(),
  theaterDirectory: theaterDirectory.status(),
  };
};
// Route private operator API requests and serve the built React management bundle.
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    // Operator API access remains separate from the public contribution service.
    if (url.pathname.startsWith('/api/')) {
      if (!sameOrigin(req)) return json(res, 403, { error: 'Cross-origin request denied' });
      if (req.method === 'GET' && url.pathname === '/api/health')
        return json(res, 200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/api/status') return json(res, 200, status());
      if (req.method === 'GET' && url.pathname === '/api/library')
        return json(
          res,
          200,
          sharedLibrary.catalog(
            url.searchParams.get('q') || '',
            Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0)),
            url.searchParams.get('filter') || 'all',
          ),
        );
      if (req.method === 'GET' && url.pathname === '/api/contributions')
        return json(res, 200, { items: contributions.list(), stats: contributions.stats() });
      if (req.method === 'GET' && url.pathname === '/api/contributions/file') {
        const row = contributions.get(url.searchParams.get('id') || '');
        if (!row) return json(res, 404, { error: 'Not found' });
        const filename = await contributions.downloadPath(row), object=pressure.remote.fromUrl(filename);
        const release=pressure.acquireLease(filename);
        try{
          const stat=object?{size:object.size}:await fs.stat(filename);
          res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': stat.size,
          'Content-Disposition':
            "attachment; filename*=UTF-8''" +
            encodeURIComponent(row.name).replace(
              /['()*]/g,
              (x) => '%' + x.charCodeAt(0).toString(16),
            ),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
          if(object)await pipeline(await pressure.remote.open(object),res);
          else await pipeline(createReadStream(filename),res);
        }finally{release();}
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/contributions/review') {
        if (!req.headers['content-type']?.startsWith('application/json'))
          return json(res, 415, { error: 'Expected JSON' });
        const { id, action } = await body(req);
        await contributions.review(id, action);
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
        const previous = store.config(),next=validateConfig(await body(req));
        const binding=await contributions.publications.validateConfig(next,previous);
        const c=store.saveConfig(next);
        contributions.publications.bind(binding);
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
      if (req.method === 'GET' && url.pathname === '/api/media') {
        const q = url.searchParams.get('q') || '',
          offset = Math.max(0, Math.min(1000000, Number(url.searchParams.get('offset')) || 0)),
          rows = library
            .available()
            .filter((r) => r.relative.toLowerCase().includes(q.toLowerCase()));
        return json(res, 200, {
          total: rows.length,
          items: rows
            .slice(offset, offset + 100)
            .map((r) => ({ name: r.relative, size: r.size, rootId: r.root_id })),
        });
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
});
void library.scan();
network.changed();
// Central heartbeat: refresh desktop, protect in-use cache paths, tick players/network/directory and trigger periodic scans.
const timer = setInterval(() => {
  if (args.desktop && Date.now() - lastDesktopProbe > 5000) {
    lastDesktopProbe = Date.now();
    void refreshDesktop();
  }
  players.tick();
  void contributions.recover();
  network.tick();
  pressure.tick();
  youtubeRuntime.tick();
  theaterDirectory.tick();
  if (!library.pending && Date.now() - library.lastScan > store.config().scanSeconds * 1000)
    void library.scan();
}, 1000);
server.listen(Number(args.port), '0.0.0.0', () => console.log('RoverTheater2 ready'));
let closing = false;
// Stop the heartbeat and shut down listeners, players and repository processes before closing the database.
function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  youtubeRuntime.close();
  const storageClosed=contributions.close().finally(()=>pressure.close());
  theaterDirectory.close();
  players.close();
  network.close();
  sharedLibrary.close();
  server.close();
  uploadServer.close();
  Promise.allSettled([library.pending,storageClosed]).finally(() => {
    store.close();
    nativeDisplay.cleanup();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
