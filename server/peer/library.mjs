// The installation's one catalog (PLAN.md 2.2), added to IPFS as a file whose
// CID goes in presence: each file attached here by tree path, with size, modification time and
// its CID once added to Kubo, and each cache copy held here. Peers' catalogs
// are kept in memory only while they are online. Their files play by CID
// through the Kubo plugin (cache/network.mjs).

import { sourceId, CATALOG_VERSION } from '../library/catalog.mjs';
import { reservedLibraryPath, isMediaName } from '../storage/paths.mjs';
export { sourceId };

export class SharedLibrary {
  // Peers' catalogs in memory, and a lookup from opaque IDs to our own rows.
  constructor(network, library, store) {
    Object.assign(this, {
      network,
      library,
      store,
      remote: new Map(),
      catalog: null,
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
    const repo = this.network.ready();
    return this.network.copies().map((x) => ({
      root_id: repo.config.id,
      relative: x.name,
      path: repo.url(x.cid) + '#' + x.name,
      size: x.size,
      mtime: 0,
      cid: x.cid,
      copy: true,
    }));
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
  // Names, sizes and IDs; no paths or credentials. Unpinned: it is added
  // again on every snapshot, so a garbage collection loses it for one cycle at most.
  async snapshot(repo) {
    const data = JSON.stringify({ version: CATALOG_VERSION, files: this.sources() });
    this.catalog = await repo.call(['add', '--pin=false', '--cid-version=1', '-Q'], {
      input: data,
      timeout: 60000,
    });
  }
  // Fetch a peer's catalog by the CID in its presence, when it changed.
  async pull(repo, peer) {
    if (!peer.catalog || this.remote.get(peer.peer)?.cid === peer.catalog) return;
    try {
      const data = await repo.rpc('cat', { arg: peer.catalog });
      if (data?.version !== CATALOG_VERSION) {
        this.remote.delete(peer.peer);
        throw Error('It runs another version of RoverTheater2');
      }
      this.remote.set(peer.peer, {
        cid: peer.catalog,
        files: data.files,
        node: peer.node,
        peer: peer.peer,
        installation: this.label(peer),
      });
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
    return [...this.remote.values()].filter((p) => online.has(p.peer));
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
      published: c.network.enabled && this.network.shaped && this.network.ready() ? added : 0,
      pending: rows.length - added,
      remoteOriginals: this.originals().length,
      error: this.lastError,
    };
  }
}
