// The installation's one catalog (PLAN.md 2.2), offered to every connected
// peer: each file attached here by tree path, with size, modification time and
// its CID once added to Kubo, and each cache copy held here. Peers' catalogs
// are kept in memory only while they are online. Their files play by CID
// through the Kubo plugin (cache/network.mjs).

import path from 'node:path';
import { atomic } from '../cache/ipfs.mjs';
import { sourceId, CATALOG_VERSION } from '../library/catalog.mjs';
import { reservedLibraryPath, isMediaName } from '../storage/paths.mjs';
export { sourceId };
const TTL = 240000;

export class SharedLibrary {
  // Peers' catalogs in memory, and a lookup from opaque IDs to our own rows.
  constructor(network, library, store) {
    Object.assign(this, {
      network,
      library,
      store,
      remote: new Map(),
      lastError: null,
    });
  }
  // Every file here: with the network on, everything is shared.
  eligible() {
    const roots = new Set(
      this.store
        .config()
        .roots.filter((r) => r.enabled)
        .map((r) => r.id),
    );
    return this.library.rows.filter(
      (x) =>
        roots.has(x.root_id) && !reservedLibraryPath(x.relative) && !reservedLibraryPath(x.path),
    );
  }
  // Cache copies held here, one row per name the content is known by.
  copyRows() {
    return this.network.copies().map((x) => {
      const repo = this.network.repos.get(x.store_id);
      return {
        root_id: x.store_id,
        relative: x.name,
        path: repo.url(x.cid) + '#' + x.name,
        size: x.size,
        mtime: 0,
        cid: x.cid,
        copy: true,
      };
    });
  }
  // A file's CID, once added, is in its catalog row (cleared when it changes).
  sources() {
    return [...this.eligible(), ...this.copyRows()]
      .filter((x) => isMediaName(x.name ?? x.relative))
      .map((row) => ({
        id: sourceId(this.network.id, row),
        name: row.name ?? row.relative,
        size: row.size,
        mtime: Math.max(0, Math.floor(row.mtime || 0)),
        cid: row.cid || null,
        copy: !!row.copy,
      }));
  }
  // Names, sizes and IDs; no paths or credentials.
  async snapshot(repo) {
    const data = JSON.stringify({ version: CATALOG_VERSION, files: this.sources() });
    await atomic(path.join(repo.dir, 'rt2-catalog.json'), data);
  }
  // Fetch a peer's catalog through an established libp2p connection.
  async pull(repo, peer) {
    try {
      const data = await repo.rpc('catalog', { peer: peer.peer }, true);
      if (data?.version !== CATALOG_VERSION) {
        this.remote.delete(peer.peer);
        throw Error('It runs another version of RoverTheater2');
      }
      this.remote.set(peer.peer, {
        files: data.files,
        seen: Date.now(),
        node: peer.node,
        peer: peer.peer,
        installation: this.label(peer),
      });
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
  // Peers' files that can play here: those with a CID.
  files() {
    if (!this.network.cfg().enabled || !this.network.shaped) return [];
    return this.peers().flatMap((p) =>
      p.files
        .filter((x) => x.cid)
        .map((x) => ({ ...x, peer: p.peer, node: p.node, installation: p.installation })),
    );
  }
  originals() {
    return this.files().filter((x) => !x.copy);
  }
  // Peers' cache copies. A claim that contradicts a copy here is ignored.
  copies() {
    const own = new Map(
      this.store.db
        .prepare('SELECT cid,size FROM catalog_content')
        .all()
        .map((x) => [x.cid, x.size]),
    );
    return this.files().filter((x) => x.copy && (!own.has(x.cid) || own.get(x.cid) === x.size));
  }
  // Files shared from here, those added to Kubo and those still to add.
  status() {
    const c = this.store.config(),
      rows = this.eligible(),
      added = rows.filter((x) => x.cid).length;
    return {
      eligible: rows.length,
      published:
        c.network.enabled && this.network.shaped && this.network.activeRepos().length ? added : 0,
      pending: rows.length - added,
      remoteOriginals: this.originals().length,
      error: this.lastError,
    };
  }
}
