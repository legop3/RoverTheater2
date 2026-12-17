// The unified catalog and original-file transport. Originals may be advertised immediately, before IPFS import; live streams are URL aliases, and IPFS replicas have separate durable inventory.

import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform, Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isIP } from 'node:net';
import { atomic, CID } from './ipfs.mjs';
import { searchTitles } from './search.mjs';
import { sourceId, CATALOG_VERSION, catalogItems } from './media-catalog.mjs';
import { assertLibraryPath, reservedLibraryPath } from './library-paths.mjs';
import { assertLocalStorageBoundaries } from './storage-boundaries.mjs';
export { sourceId };
const ID = /^[a-f0-9]{64}$/,
  TTL = 240000,
  MAX = 100000;
const ext = /\.(mp4|mkv|webm|avi|mov|m4v|mpg|mpeg|ts|flv|wmv|ogv|mp3|flac|wav|ogg|opus|m4a|aac)$/i;
const key = (s) => s.trim().toLowerCase();
// Opaque, version-sensitive source identity; callers cannot use a filename or absolute path as a retrieval token.
// Share only simple public HTTP(S) aliases without credentials, literal IPs or query strings. This is not a complete SSRF sandbox.
export function publicStream(s) {
  if (
    !s ||
    typeof s.name !== 'string' ||
    !s.name.trim() ||
    s.name.length > 100 ||
    typeof s.url !== 'string' ||
    s.url.length > 2000
  )
    return null;
  try {
    const u = new URL(s.url);
    if (
      !['http:', 'https:'].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      isIP(u.hostname) ||
      !u.hostname.includes('.') ||
      /\.(local|localhost|internal|lan|home|test|invalid|onion)$/i.test(u.hostname) ||
      u.hostname === 'localhost'
    )
      return null;
    return { name: s.name.trim(), url: u.href };
  } catch {
    return null;
  }
}
// Bound and validate remote catalog entries before accepting untrusted metadata.
export function validateLibrary(value) {
  if (
    !value ||
    value.version !== CATALOG_VERSION ||
    !Array.isArray(value.sources) ||
    value.sources.length > MAX ||
    !Array.isArray(value.streams) ||
    value.streams.length > 200
  )
    return null;
  const ids = new Set(),
    sources = [];
  for (const x of value.sources) {
    if (
      !x ||
      typeof x.id !== 'string' ||
      !ID.test(x.id) ||
      ids.has(x.id) ||
      typeof x.name !== 'string' ||
      !x.name ||
      x.name.length > 1000 ||
      !ext.test(x.name) ||
      /[\x00-\x1f\x7f]/.test(x.name) ||
      !Number.isSafeInteger(x.size) ||
      x.size <= 0 ||
      x.size > 1e13 ||
      !['library','contribution','unknown'].includes(x.retention) ||
      typeof x.replica!=='boolean' || (x.replica&&!x.cid) ||
      (x.cid != null && (typeof x.cid !== 'string' || !CID.test(x.cid)))
    )
      return null;
    ids.add(x.id);
    sources.push({ id: x.id, name: x.name, size: x.size, cid: x.cid || null, retention:x.retention,replica:x.replica });
  }
  return { sources, streams: value.streams.map(publicStream).filter(Boolean) };
}
export class SharedLibrary {
  // Retain ephemeral peer snapshots and a lookup map from opaque IDs to our own source rows.
  constructor(network, library, store, nas) {
    Object.assign(this, {
      network,
      library,
      store,
      nas,
      remote: new Map(),
      sourceMap: new Map(),
      active: 0,
      closed: false,
      lastError: null,
    });
  }
  // Respect per-root sharing and the global setting. Approved contributions are independently eligible.
  eligible() {
    const c = this.store.config(),
      roots = new Set(
        c.roots.filter((r) => r.enabled && r.shareOriginals !== false).map((r) => r.id),
      );
    return [
      ...(c.network.shareOriginals ? this.library.rows.filter((x) => roots.has(x.root_id) && !reservedLibraryPath(x.relative) && !reservedLibraryPath(x.path)) : []),
      ...(this.library.contributions?.approvedRows() || []),
    ];
  }
  replicaRows() {
    return this.network.localRows().map(x=>{
      const repo=this.network.repos.get(x.store_id);
      return {root_id:x.store_id,relative:x.name,path:repo.url(x.cid),size:x.size,mtime:0,cid:x.cid,replica:true,retention:x.retention};
    });
  }
  // Include a CID only if its indexed source version still matches the imported version.
  sources() {
    const c = this.store.config(),
      known = new Map(
        this.store.db
          .prepare('SELECT * FROM catalog_sources')
          .all()
          .map((x) => [x.path, x]),
      );
    const rows = [...this.eligible(),...this.replicaRows()]
      .filter(
        (x) =>
          x.relative.length <= 1000 && ext.test(x.relative) && !/[\x00-\x1f\x7f]/.test(x.relative),
      )
      .slice(0, MAX);
    const result = rows.map((row) => {
      const id = sourceId(this.network.id, row),
        old = known.get(row.path);
      return {
        id,
        name: row.relative,
        size: row.size,
        cid: row.cid || (old?.size === row.size && old?.mtime === row.mtime ? old.cid : null),
        replica:!!row.replica,
        retention:row.retention||(row.kind==='published-contribution'||this.library.contributions?.approvedRows().some(x=>x.path===row.path)?'contribution':'library'),
        row,
      };
    });
    this.sourceMap = new Map(result.map((x) => [x.id, x.row]));
    return result;
  }
  // Publish names, sizes and opaque IDs, never source credentials or local file paths.
  async snapshot(repo) {
    const c = this.store.config(),
      sources = this.sources().map(({ row, ...x }) => x),
      streams = c.playback.shareStreams ? c.playback.streams.map(publicStream).filter(Boolean) : [];
    let data = JSON.stringify({ version: CATALOG_VERSION, sources, streams });
    if (Buffer.byteLength(data) > 16 * 1024 * 1024) {
      this.lastError = 'Shared library exceeds catalog limit; some titles not advertised';
      while (Buffer.byteLength(data) > 16 * 1024 * 1024) {
        sources.splice(Math.floor(sources.length * 0.8));
        data = JSON.stringify({ version: CATALOG_VERSION, sources, streams });
      }
    }
    await atomic(path.join(repo.dir, 'rt2-library.json'), data);
  }
  // Fetch a peer's original-source and stream snapshot through an established libp2p connection.
  async pull(repo, peer) {
    try {
      const snapshot=await repo.rpc('library', { peer: peer.peer }, 'GET');
      if(snapshot?.version!==CATALOG_VERSION){
        // An explicitly incompatible snapshot invalidates previously
        // advertised originals; do not continue advertising stale titles.
        this.remote.delete(peer.peer);
        throw Error('Incompatible shared library protocol; expected version '+CATALOG_VERSION);
      }
      const data = validateLibrary(snapshot);
      if (!data) throw Error('Invalid shared library');
      this.remote.set(peer.peer, {
        ...data,
        seen: Date.now(),
        node: peer.node,
        peer: peer.peer,
        installation: peer.name,
      });
      this.lastError = null;
    } catch (e) {
      this.lastError = e.message;
    }
  }
  // Expire snapshots when presence or catalog freshness is lost.
  peers() {
    const online = new Set(this.network.onlinePeers().map((p) => p.peer));
    return [...this.remote.values()].filter((p) => online.has(p.peer) && Date.now() - p.seen < TTL);
  }
  // A receiver can know the verified CID before the original's owner
  // imports it. Keep source-version identity separate from the stored CID.
  resolvedSources(){
    const known=new Map(this.store.db.prepare('SELECT * FROM catalog_acquired_sources').all().map(x=>[x.node+':'+x.source_id,x.cid]));
    return this.peers().flatMap(p=>p.sources.map(x=>({...x,cid:x.cid||known.get(p.node+':'+x.id)||null,
      peer:p.peer,node:p.node,installation:p.installation})));
  }
  originals() {
    if (!this.network.cfg().enabled || !this.network.shaped) return [];
    return [...new Map(this.resolvedSources().filter(x=>!x.replica).map(x=>[x.node+':'+x.id,x])).values()];
  }
  // Merge local and remote aliases, deduplicate URLs and require opt-in before remote URLs can play.
  streams() {
    const c = this.store.config(),
      local = c.playback.streams.map((s) => ({
        ...s,
        local: true,
        usable: true,
        installation: 'This installation',
      })),
      urls = new Set(local.map((s) => s.url)),
      names = new Set(local.map((s) => key(s.name))),
      remote = [];
    if (!c.network.enabled || !this.network.shaped) return local;
    for (const p of this.peers().sort((a, b) => a.node.localeCompare(b.node)))
      for (const s of p.streams) {
        if (urls.has(s.url)) continue;
        urls.add(s.url);
        const name = names.has(key(s.name)) ? s.name + ' (' + p.installation + ')' : s.name;
        names.add(key(name));
        remote.push({
          ...s,
          name,
          local: false,
          usable: c.playback.trustPeerStreams,
          installation: p.installation,
        });
      }
    return [...local, ...remote];
  }
  // Distinguish advertised originals from imported pinned copies and remote availability.
  status() {
    const c = this.store.config(),
      rows = this.eligible(),
      known = new Map(
        this.store.db
          .prepare('SELECT * FROM catalog_sources')
          .all()
          .map((x) => [x.path, x]),
      ),
      local = new Set(this.network.localRows().map((x) => x.cid));
    let copied = 0,
      pending = 0;
    for (const x of rows) {
      const old = known.get(x.path);
      if (old?.size === x.size && old?.mtime === x.mtime && local.has(old.cid)) copied++;
      else pending++;
    }
    return {
      eligible: rows.length,
      published:
        c.network.enabled && this.network.shaped && this.network.activeRepos().length
          ? Math.min(rows.length, MAX)
          : 0,
      copied,
      pending,
      remoteOriginals: this.originals().length,
      streams: this.streams().length,
      peerStreams: this.streams().filter((s) => !s.local).length,
      sourceTransfers: this.active,
      error: this.lastError,
    };
  }
  // Build one UI catalog from originals, replicas and streams, suppressing duplicate CIDs and preserving offline items.
  catalog(q = '', offset = 0, filter = 'all') {
    const c = this.store.config(),
      online = this.network.availability(),
      localCopies = new Set(this.network.playable().map((x) => x.cid)),
      known = new Map(
        this.store.db
          .prepare('SELECT * FROM catalog_sources')
          .all()
          .map((x) => [x.path, x]),
      );
    const items = [],
      seen = new Set(),
      approved = new Set((this.library.contributions?.approvedRows() || []).map((x) => x.path)),
      publicRoots = new Set(
        c.roots
          .filter((r) => r.enabled && r.shareOriginals !== false && c.network.shareOriginals)
          .map((r) => r.id),
      );
    for (const row of this.library.local()) {
      const old = known.get(row.path),
        cid = old?.size === row.size && old?.mtime === row.mtime ? old.cid : null;
      if (cid) seen.add(cid+'\n'+row.relative);
      const shared = c.network.enabled && (publicRoots.has(row.root_id) || approved.has(row.path));
      items.push({
        id: 'local:' + sourceId(this.network.id, row),
        kind: 'file',
        cid,
        stored: localCopies.has(cid),
        name: row.relative,
        size: row.size,
        location: 'Here',
        state: shared
          ? c.network.shaped && this.network.activeRepos().length
            ? 'Sharing from source'
            : 'Waiting to join'
          : 'Local only',
        onlineCopies: cid ? online.get(cid)?.size || 0 : 0,
        local: true,
        shared,
        available: true,
      });
    }
    for (const row of this.originals()) {
      if (row.cid && seen.has(row.cid+'\n'+row.name)) continue;
      if (row.cid) seen.add(row.cid+'\n'+row.name);
      items.push({
        id: row.node + ':' + row.id,
        kind: 'file',
        cid:row.cid,
        stored:localCopies.has(row.cid),
        name: row.name,
        size: row.size,
        location: localCopies.has(row.cid)?'Here':row.installation,
        state: localCopies.has(row.cid)?'Stored here':'Available from original',
        onlineCopies: row.cid ? online.get(row.cid)?.size || 0 : 0,
        local: localCopies.has(row.cid),
        shared: true,
        available: true,
      });
    }
    for (const x of catalogItems(this.store.db)) {
      if (seen.has(x.cid+'\n'+x.name)) continue;
      const count = online.get(x.cid)?.size || 0,
        local = localCopies.has(x.cid);
      items.push({
        id: x.cid+':'+createHash('sha256').update(x.name).digest('hex'),
        kind: 'file',
        cid:x.cid,
        stored:local,
        name: x.name,
        size: x.size,
        location: local ? 'Here' : 'Theater network',
        state: local ? 'Stored here' : count ? 'Available from peers' : 'Offline',
        onlineCopies: count,
        local,
        shared: true,
        available: local || !!count && c.network.enabled && this.network.shaped,
      });
    }
    for (const s of this.streams())
      items.push({
        id: 'stream:' + createHash('sha256').update(s.url).digest('hex'),
        kind: 'stream',
        name: s.name,
        location: s.installation,
        state: s.usable ? 'Live stream' : 'Operator approval needed',
        local: s.local,
        shared: !s.local || (c.network.enabled && c.playback.shareStreams && !!publicStream(s)),
        available: s.usable,
        url: s.url,
      });
    const filtered = items.filter(
      (x) =>
        filter === 'all' ||
        (filter === 'here' && x.local) ||
        (filter === 'stored' && x.stored) ||
        (filter === 'network' && x.shared) ||
        (filter === 'streams' && x.kind === 'stream') ||
        (filter === 'offline' && !x.available),
    );
    const rows = q.trim()
      ? searchTitles(filtered, q)
      : filtered.sort((a, b) => a.name.localeCompare(b.name));
    return {
      total: rows.length,
      items: rows.slice(Math.max(0, offset), Math.max(0, offset) + 100),
    };
  }
  // Bind the original-file service to loopback; the Go plugin forwards authenticated peer streams.
  async listen() {
    this.server = http.createServer((req, res) => void this.serve(req, res));
    this.server.maxConnections = 12;
    await new Promise((ok, no) => {
      this.server.once('error', no);
      this.server.listen(17881, '127.0.0.1', ok);
    });
  }
  // Validate each retrieval against current sharing policy, open the trusted source, and enforce size/concurrency limits.
  async serve(req, res) {
    let file,
      release,
      counted = false;
    try {
      const id = req.url?.slice(1);
      if (
        req.method !== 'GET' ||
        !ID.test(id || '') ||
        this.closed ||
        !this.network.cfg().enabled ||
        !this.network.shaped
      ) {
        res.writeHead(404);
        res.end();
        return;
      }
      // Recheck live configuration and source identity. Never serve a caller-supplied path.
      const row = this.sourceMap.get(id);
      if (!row || ![...this.eligible(),...this.replicaRows()].some((r) => sourceId(this.network.id, r) === id)) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (this.active >= 4) {
        res.writeHead(503);
        res.end();
        return;
      }
      this.active++;
      counted = true;
      file = row.path;
      if(row.replica || this.nas.storage?.remote?.fromUrl(file)) {
        release=this.nas.storage?.acquireLease(file);
        return await this.servePrepared(file,row,res);
      }
      // Read an attached network original directly. Serving it must never
      // allocate another complete copy or occupy the acquisition writer.
      if (file.startsWith('nas:')) {
        file = await this.nas.ensure(row);
        release=this.nas.storage?.acquireLease(file);
        return await this.servePrepared(file,row,res);
      } else {
        const real = await fs.realpath(file);
        if (real !== file) throw Error('Source path changed');
        const root = this.store.config().roots.find((r) => r.id === row.root_id);
        if (root) {
          if(this.library.storage)await assertLocalStorageBoundaries([root],this.store.config().storage,this.library.storage.data);
          const base = await fs.realpath(root.path);
          assertLibraryPath(base);
          assertLibraryPath(real);
          if (real !== base && !real.startsWith(base + '/')) throw Error('Source escapes root');
        } else if (!this.library.contributions?.approvedRows().some((r) => r.path === real))
          throw Error('Source no longer approved');
      }
      release=this.nas.storage?.acquireLease(file);
      // Open once, check the actual file, and stream bytes from that same handle.
      const handle = await fs.open(file, 'r');
      try {
        const stat = await handle.stat();
        if (
          !stat.isFile() ||
          stat.size !== row.size ||
          Math.trunc(stat.mtimeMs) !== row.mtime
        )
          throw Error('Source changed; rescan needed');
        if (res.destroyed || !this.network.cfg().enabled || !this.network.shaped) return;
        res.writeHead(200, {
          'Content-Length': row.size,
          'Content-Type': 'application/octet-stream',
        });
        const gate = new Transform({
          transform: (chunk, _, cb) =>
            this.network.cfg().enabled && this.network.shaped
              ? cb(null, chunk)
              : cb(Error('Sharing paused')),
        });
        const checked=Readable.from((async function*(){
          let last=null;
          for await(const chunk of handle.createReadStream({autoClose:false,start:0,end:row.size-1})){
            if(last)yield last;last=chunk;
          }
          const after=await handle.stat();
          if(after.size!==stat.size||after.mtimeMs!==stat.mtimeMs)throw Error('Original changed while serving');
          if(last)yield last;
        })());
        await pipeline(checked,gate,res);
      } finally {
        await handle.close();
      }
    } catch (e) {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(404);
        res.end();
      } else res.destroy();
    } finally {
      if (counted) this.active--;
      release?.();
    }
  }
  async servePrepared(file,row,res){
    const controller=new AbortController();
    res.once('close',()=>controller.abort());
    if(res.destroyed)controller.abort();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(86400000)]);
    const response=await fetch(file,{signal});
    if(!response.ok||Number(response.headers.get('content-length'))!==row.size){
      await response.body?.cancel();throw Error('Stored source unavailable');
    }
    if(res.destroyed){await response.body.cancel();return;}
    res.writeHead(200,{'Content-Length':row.size,'Content-Type':'application/octet-stream'});
    const network=this.network;
    await pipeline(response.body,new Transform({transform(chunk,_,cb){
      cb(network.cfg().enabled&&network.shaped?null:Error('Sharing paused'),chunk);
    }}),res,{signal});
  }
  // Open a verified identity/length provider using the existing libp2p
  // original-file transport. A replica receiver additionally verifies SHA-256.
  async openSource(item,{byCid=false,signal}={}){
    const candidates=this.resolvedSources().filter(x=>x.size===item.size&&
      (byCid?x.cid===item.cid:x.id===item.id&&x.node===item.node))
      .sort((a,b)=>Number(b.replica)-Number(a.replica));
    let error;
    for(const x of candidates)for(const repo of this.network.activeRepos()){
      if(!repo.info.connections.some(c=>c.Peer===x.peer))continue;
      try{
        signal?.throwIfAborted();
        const deadline=AbortSignal.timeout(86400000);
        const combined=signal?AbortSignal.any([deadline,signal]):deadline;
        const u='http://127.0.0.1:'+repo.control+'/source?'+new URLSearchParams({peer:x.peer,id:x.id});
        const response=await fetch(u,{signal:combined});
        if(!response.ok||Number(response.headers.get('content-length'))!==item.size){
          await response.body?.cancel();throw Error('Original unavailable or size changed');
        }
        const size=item.size;
        return Readable.from((async function*(){
          let n=0;
          for await(const chunk of response.body){
            n+=chunk.length;if(n>size)throw Error('Original exceeds advertised size');yield chunk;
          }
          if(n!==size)throw Error('Original download incomplete');
        })());
      }catch(e){error=e;}
    }
    throw error||Error('No connected original provider');
  }
  async ensure(item,signal,progress,intent='playback'){
    return this.network.ensureOriginal(item,signal,progress,intent);
  }
  // Stop accepting source requests and terminate active HTTP connections.
  close() {
    this.closed = true;
    this.server?.closeAllConnections();
    this.server?.close();
  }
}
