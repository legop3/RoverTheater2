// The installation's one catalog (PLAN.md 2.2), offered to every connected
// peer: each file attached here by tree path, with size, modification time and
// its CID and SHA-256 once hashed, and each cache copy held here. Peers' catalogs
// are kept in memory only while they are online. Also the original-file service.

import { mediaRange } from '../http.mjs';
import http from 'node:http';
import { streamOriginal } from '../library/reader.mjs';
import { pipeline } from 'node:stream/promises';
import { Transform, Readable } from 'node:stream';
import path from 'node:path';
import { atomic, CID } from '../cache/ipfs.mjs';
import { sourceId, CATALOG_VERSION } from '../library/catalog.mjs';
import { reservedLibraryPath, isMediaName } from '../storage/paths.mjs';
export { sourceId };
const ID = /^[a-f0-9]{64}$/,
  TTL = 240000,
  MAX = 100000;
const validName = (name) => typeof name === 'string' && !!name && name.length <= 1000 && isMediaName(name) && !/[\x00-\x1f\x7f]/.test(name);
// Bound and validate a peer's catalog before accepting untrusted metadata.
// A cache copy always names its CID and SHA-256.
export function validateCatalog(value) {
  if (!value || value.version !== CATALOG_VERSION || !Array.isArray(value.files) || value.files.length > MAX) return null;
  const ids = new Set(), files = [];
  for (const x of value.files) {
    if (!x || typeof x.id !== 'string' || !ID.test(x.id) || ids.has(x.id) || !validName(x.name) ||
        !Number.isSafeInteger(x.size) || x.size <= 0 || x.size > 1e13 || !Number.isSafeInteger(x.mtime) || x.mtime < 0 ||
        (x.cid != null && (typeof x.cid !== 'string' || !CID.test(x.cid))) ||
        (x.hash != null && (typeof x.hash !== 'string' || !ID.test(x.hash))) ||
        typeof x.copy !== 'boolean' || (x.copy && (!x.cid || !x.hash)))
      return null;
    ids.add(x.id);
    files.push({ id: x.id, name: x.name, size: x.size, mtime: x.mtime, cid: x.cid || null, hash: x.hash || null, copy: x.copy });
  }
  return { files };
}
export class SharedLibrary {
  // Peers' catalogs in memory, and a lookup from opaque IDs to our own rows.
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
  // Every file here: with the network on, everything is shared.
  eligible() {
    const roots = new Set(this.store.config().roots.filter((r) => r.enabled).map((r) => r.id));
    return this.library.rows.filter(x => roots.has(x.root_id) &&
      !reservedLibraryPath(x.relative) && !reservedLibraryPath(x.path));
  }
  // Cache copies held here, one row per name the content is known by.
  copyRows() {
    return this.network.copies().map(x=>{
      const repo=this.network.repos.get(x.store_id);
      return {root_id:x.store_id,relative:x.name,path:repo.url(x.cid),size:x.size,mtime:0,cid:x.cid,hash:x.hash,copy:true};
    });
  }
  // A file's CID counts only while its indexed version is the one imported.
  sources() {
    const db = this.store.db,
      known = new Map(db.prepare('SELECT * FROM catalog_sources').all().map((x) => [x.path, x])),
      hashes = new Map(db.prepare('SELECT cid,hash FROM catalog_content').all().map((x) => [x.cid, x.hash]));
    const result = [...this.eligible(), ...this.copyRows()]
      .filter((x) => validName(x.name ?? x.relative))
      .slice(0, MAX)
      .map((row) => {
        const old = known.get(row.path),
          cid = row.cid || (old?.size === row.size && old?.mtime === row.mtime ? old.cid : null);
        return { id: sourceId(this.network.id, row), name: row.name ?? row.relative, size: row.size,
          mtime: Math.max(0, Math.floor(row.mtime || 0)), cid: cid || null, hash: row.hash || (cid && hashes.get(cid)) || null,
          copy: !!row.copy, row };
      });
    this.sourceMap = new Map(result.map((x) => [x.id, x.row]));
    return result;
  }
  // Publish names, sizes and opaque IDs, never source credentials or local file paths.
  async snapshot(repo) {
    const files = this.sources().map(({ row, ...x }) => x);
    let data = JSON.stringify({ version: CATALOG_VERSION, files });
    if (Buffer.byteLength(data) > 16 * 1024 * 1024) {
      this.lastError = 'Shared library exceeds catalog limit; some titles not advertised';
      while (Buffer.byteLength(data) > 16 * 1024 * 1024) {
        files.splice(Math.floor(files.length * 0.8));
        data = JSON.stringify({ version: CATALOG_VERSION, files });
      }
    }
    await atomic(path.join(repo.dir, 'rt2-catalog.json'), data);
  }
  // Fetch a peer's catalog through an established libp2p connection.
  async pull(repo, peer) {
    try {
      const data = validateCatalog(await repo.rpc('catalog', { peer: peer.peer }, 'GET'));
      if (!data) {
        // Never keep offering what an invalid or other-version catalog said before.
        this.remote.delete(peer.peer);
        throw Error('Invalid catalog; expected version ' + CATALOG_VERSION);
      }
      this.remote.set(peer.peer, { ...data, seen: Date.now(), node: peer.node, peer: peer.peer, installation: this.label(peer) });
      peer.catalogAt = Date.now();
      peer.error = null;
    } catch (e) {
      peer.error = e.message;
    }
  }
  // An installation by name, and for another household by that household's name too.
  label(peer) {
    return (peer.name || 'Installation') + (peer.household ? ' · ' + peer.household : '');
  }
  // Catalogs of peers online now; a peer gone quiet drops out of every view.
  peers() {
    const online = new Set(this.network.onlinePeers().map((p) => p.peer));
    return [...this.remote.values()].filter((p) => online.has(p.peer) && Date.now() - p.seen < TTL);
  }
  // A receiver can know the verified CID before the original's owner
  // imports it. Keep source-version identity separate from the stored CID.
  resolvedSources(){
    const known=new Map(this.store.db.prepare('SELECT * FROM catalog_acquired_sources').all().map(x=>[x.node+':'+x.source_id,x.cid]));
    return this.peers().flatMap(p=>p.files.map(x=>({...x,cid:x.cid||known.get(p.node+':'+x.id)||null,
      peer:p.peer,node:p.node,installation:p.installation})));
  }
  live() { return this.network.cfg().enabled && this.network.shaped; }
  originals() {
    if (!this.live()) return [];
    return [...new Map(this.resolvedSources().filter(x=>!x.copy).map(x=>[x.node+':'+x.id,x])).values()];
  }
  // Peers' cache copies. A claim that contradicts content verified here is ignored.
  copies() {
    if (!this.live()) return [];
    const verified = new Map(this.store.db.prepare('SELECT cid,size,hash FROM catalog_content').all().map((x) => [x.cid, x]));
    return this.resolvedSources().filter((x) => {
      const own = x.copy && verified.get(x.cid);
      return x.copy && (!own || (own.size === x.size && own.hash === x.hash));
    });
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
      sourceTransfers: this.active,
      lastInterruption: this.lastInterruption || null,
      lastServeFailure: this.lastServeFailure || null,
      error: this.lastError,
    };
  }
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
      if (!row || ![...this.eligible(),...this.copyRows()].some((r) => sourceId(this.network.id, r) === id)) {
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
      const range = mediaRange(req.headers?.range,row.size);
      if(!range){res.writeHead(416);res.end();return;}
      file = row.path;
      if(row.copy || this.nas.storage?.remote?.fromUrl(file)) {
        release=this.nas.storage?.acquireLease(file);
        return await this.servePrepared(file,row,res,range);
      }
      const revision = this.store.revision;
      await streamOriginal(this.library, row, res, { range,
        allowed: () => !this.closed && this.store.revision === revision && this.network.shaped,
      });
    } catch (e) {
      if(counted)this.lastServeFailure={at:Date.now(),reason:String(e.cause?.message||e.message).slice(0,256)};
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(404);
        res.end();
      } else res.destroy();
    } finally {
      if (counted) this.active--;
      release?.();
    }
  }
  async servePrepared(file,row,res,range){
    const controller=new AbortController();
    res.once('close',()=>controller.abort());
    if(res.destroyed)controller.abort();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(86400000)]);
    const headers=range.status===206?{Range:'bytes='+range.start+'-'+range.end}:{};
    const response=await fetch(file,{signal,headers});
    if(response.status!==range.status||Number(response.headers.get('content-length'))!==range.length||
       (range.status===206&&response.headers.get('content-range')!==range.headers['Content-Range'])){
      await response.body?.cancel();throw Error('Stored source unavailable');
    }
    if(res.destroyed){await response.body.cancel();return;}
    res.writeHead(range.status,{...range.headers,'Content-Type':'application/octet-stream'});
    const network=this.network;
    await pipeline(response.body,new Transform({transform(chunk,_,cb){
      cb(network.cfg().enabled&&network.shaped?null:Error('Sharing paused'),chunk);
    }}),res,{signal});
  }
  // Resume only when the importer will verify the entire result against a known CID.
  async openSource(item,{byCid=false,signal,offset:from=0}={}){
    const library=this;
    const verified=byCid && CID.test(item.cid);
    const deadline=AbortSignal.timeout(86400000);
    const combined=signal?AbortSignal.any([deadline,signal]):deadline;
    async function* read(){
      let offset=from, lastPeer, error;
      for(let attempt=0;attempt<3;attempt++){
        combined.throwIfAborted();
        const candidates=library.resolvedSources().filter(x=>x.size===item.size &&
          (byCid?x.cid===item.cid:x.id===item.id&&x.node===item.node))
          .sort((a,b)=>Number(a.peer===lastPeer)-Number(b.peer===lastPeer) ||
            Number(b.copy)-Number(a.copy));
        let opened=false;
        providers: for(const x of candidates)for(const repo of library.network.activeRepos()){
          if(!repo.info.connections.some(c=>c.Peer===x.peer))continue;
          try{
            const query=new URLSearchParams({peer:x.peer,id:x.id,offset});
            const response=await fetch('http://127.0.0.1:'+repo.control+'/source?'+query,{signal:combined});
            if(!response.ok||Number(response.headers.get('content-length'))!==item.size-offset){
              await response.body?.cancel();
              throw Error('Original unavailable or size changed');
            }
            opened=true;
            for await(const chunk of response.body){
              if(offset+chunk.length>item.size)throw Error('Original exceeds advertised size');
              offset+=chunk.length;
              yield chunk;
            }
            if(offset===item.size)return;
            throw Error('Original download incomplete');
          }catch(e){
            combined.throwIfAborted();
            error=e;
            if(opened){
              lastPeer=x.peer;
              library.lastInterruption={at:Date.now(),peer:lastPeer,offset,size:item.size,
                reason:String(e.cause?.message||e.message).slice(0,256)};
              if(!verified||offset>=item.size)throw e;
              break providers;
            }
          }
        }
        if(!opened)break;
      }
      throw error||Error('No connected original provider');
    }
    return Readable.from(read(),{objectMode:false});
  }
  async ensure(item,signal,progress,intent='playback',lease=false){
    return this.network.ensureOriginal(item,signal,progress,intent,lease);
  }
  // Stop accepting source requests and terminate active HTTP connections.
  close() {
    this.closed = true;
    this.server?.closeAllConnections();
    this.server?.close();
  }
}
