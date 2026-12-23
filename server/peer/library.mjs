// The installation's one catalog (PLAN.md 2.2), offered to every connected
// peer: each file attached here by tree path, with size, modification time and
// its CID once added to Kubo, and each cache copy held here. Peers' catalogs
// are kept in memory only while they are online. Their files play by CID
// through the Kubo plugin (cache/network.mjs).

import path from 'node:path';
import { atomic, CID } from '../cache/ipfs.mjs';
import { sourceId, CATALOG_VERSION } from '../library/catalog.mjs';
import { reservedLibraryPath, isMediaName } from '../storage/paths.mjs';
export { sourceId };
const ID = /^[a-f0-9]{64}$/,
  TTL = 240000,
  MAX = 100000;
const validName = (name) =>
  typeof name === 'string' &&
  !!name &&
  name.length <= 1000 &&
  isMediaName(name) &&
  !/[\x00-\x1f\x7f]/.test(name);
// Bound and validate a peer's catalog before accepting untrusted metadata.
// A cache copy always names its CID. An invalid or repeated entry is left
// out; the rest of the catalog stays.
export function validateCatalog(value) {
  if (
    !value ||
    value.version !== CATALOG_VERSION ||
    !Array.isArray(value.files) ||
    value.files.length > MAX
  )
    return null;
  const ids = new Set(),
    files = [];
  let skipped = 0;
  for (const x of value.files) {
    if (
      !x ||
      typeof x.id !== 'string' ||
      !ID.test(x.id) ||
      ids.has(x.id) ||
      !validName(x.name) ||
      !Number.isSafeInteger(x.size) ||
      x.size <= 0 ||
      x.size > 1e13 ||
      !Number.isSafeInteger(x.mtime) ||
      x.mtime < 0 ||
      (x.cid != null && (typeof x.cid !== 'string' || !CID.test(x.cid))) ||
      typeof x.copy !== 'boolean' ||
      (x.copy && !x.cid)
    ) {
      skipped++;
      continue;
    }
    ids.add(x.id);
    files.push({
      id: x.id,
      name: x.name,
      size: x.size,
      mtime: x.mtime,
      cid: x.cid || null,
      copy: x.copy,
    });
  }
  return { files, skipped };
}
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
      // One entry per name, each with its own ID.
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
      .filter((x) => validName(x.name ?? x.relative))
      .slice(0, MAX)
      .map((row) => ({
        id: sourceId(this.network.id, row),
        name: row.name ?? row.relative,
        size: row.size,
        mtime: Math.max(0, Math.floor(row.mtime || 0)),
        cid: row.cid || null,
        copy: !!row.copy,
      }));
  }
  // Publish names, sizes and opaque IDs, never source credentials or local file paths.
  async snapshot(repo) {
    const files = this.sources();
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
      const data = validateCatalog(await repo.rpc('catalog', { peer: peer.peer }, true));
      if (!data) {
        // Never keep offering what an invalid or other-version catalog said before.
        this.remote.delete(peer.peer);
        throw Error('Invalid catalog; expected version ' + CATALOG_VERSION);
      }
      this.remote.set(peer.peer, {
        ...data,
        seen: Date.now(),
        node: peer.node,
        peer: peer.peer,
        installation: this.label(peer),
      });
      peer.catalogAt = Date.now();
      peer.error = data.skipped
        ? data.skipped + ' entries of its catalog are invalid and left out'
        : null;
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
        c.network.enabled && this.network.shaped && this.network.activeRepos().length
          ? Math.min(added, MAX)
          : 0,
      pending: rows.length - added,
      remoteOriginals: this.originals().length,
      error: this.lastError,
    };
  }
}
