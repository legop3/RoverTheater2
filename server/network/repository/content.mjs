// Files in Kubo: added by reference, copied from peers, pinned and removed.

import fs from 'node:fs/promises';
import path from 'node:path';
import { CID, command } from './shared.mjs';

// How every installation cuts a file into blocks: the same bytes give the same CID.
export const LAYOUT = [
  '--cid-version=1',
  '--raw-leaves',
  '--chunker=size-262144',
  '--hash=sha2-256',
  '-Q',
];

export class RepositoryContent {
  // Whether a CID is pinned here.
  async has(cid, strict = false) {
    if (!this.info || !CID.test(cid)) {
      if (strict) throw Error('Repository unavailable');
      return false;
    }
    try {
      await this.call(['pin', 'ls', '--type=recursive', cid]);
      return true;
    } catch (e) {
      if (strict && !/not pinned/i.test(e.message)) throw e;
      return false;
    }
  }
  // Add a library file by reference and pin it: Kubo reads it once and keeps
  // where each block is, never a copy. Its CID is the file's identity.
  // Kubo records a block once, so a file that moved keeps its old path and
  // can no longer be sent: it is forgotten and added again. Content played or
  // copied here before stays held as those blocks.
  async addFile(file, signal) {
    const add = async () => {
      const cid = await this.call(['add', '--nocopy', ...LAYOUT, file], {
        timeout: 86400000,
        signal,
      });
      if (!CID.test(cid)) throw Error('IPFS add failed');
      return cid;
    };
    const cid = await add();
    if (await this.referenced(cid)) return cid;
    await this.forget(cid);
    await add();
    if (!(await this.referenced(cid))) throw Error('Kubo does not read this file from where it is');
    return cid;
  }
  // Whether Kubo can read a library file: its first and last blocks held,
  // or recorded at a path that exists.
  async referenced(cid) {
    for (const end of [0, -1]) {
      let c = cid;
      while (!c.startsWith('bafkrei')) {
        const links = (await this.rpc('dag/get', { arg: c })).Links;
        if (!links?.length) return true;
        c = links.at(end).Hash['/'];
      }
      const { FilePath } = await this.rpc('filestore/ls', { arg: c });
      if (
        FilePath &&
        !(await fs.stat(path.resolve(path.dirname(this.home), FilePath)).catch(() => null))
      )
        return false;
    }
    return true;
  }
  // Unpin a file and drop its recorded blocks.
  async forget(cid) {
    const leaves = [];
    for (const todo = [cid]; todo.length;) {
      const c = todo.pop();
      if (c.startsWith('bafkrei')) leaves.push(c);
      else
        todo.push(...((await this.rpc('dag/get', { arg: c })).Links || []).map((l) => l.Hash['/']));
    }
    // Removing blocks is disk work, as long as adding them on a busy disk.
    const long = { timeout: 86400000 };
    await this.call(['pin', 'rm', cid], long).catch(() => {});
    for (let i = 0; i < leaves.length; i += 200)
      await this.call(['block', 'rm', '--force', ...leaves.slice(i, i + 200)], long);
  }
  // The CID a file would have, without adding it; works with the daemon
  // stopped too.
  identify(file, signal) {
    // Without the daemon each command takes the repository's lock, so
    // callers take turns.
    const run = async () => {
      signal?.throwIfAborted();
      const env = { ...process.env, IPFS_PATH: this.dir, IPFS_TELEMETRY: 'off' };
      await fs.mkdir(this.dir, { recursive: true });
      if (!(await fs.stat(path.join(this.dir, 'config')).catch(() => null)))
        await command(['init', '--profile=server'], env);
      const cid = await command(['add', '--only-hash', ...LAYOUT, file], env, {
        timeout: 86400000,
        signal,
      });
      if (!CID.test(cid)) throw Error('IPFS hashing failed');
      return cid;
    };
    const turn = (this.hashing ?? Promise.resolve()).then(run, run);
    this.hashing = turn.catch(() => {});
    return turn;
  }
  // Fetch every block of a CID from connected peers and pin it: a cache copy.
  // progress(blocks) counts blocks fetched or found. Content of a library
  // file that is gone is still recorded at its old path: it is forgotten
  // and fetched from peers.
  async keep(cid, { signal, progress = () => {} } = {}) {
    if (!this.info || !CID.test(cid)) throw Error('Repository unavailable');
    const pin = () =>
      this.call(['pin', 'add', '--progress', cid], {
        timeout: 86400000,
        signal,
        stderr: (text) => {
          const n = [...text.matchAll(/Fetched\/Processed (\d+) nodes/g)].at(-1);
          if (n) progress(Number(n[1]));
        },
      });
    try {
      await pin();
    } catch (e) {
      if (!/open .*no such file or directory/.test(e.message)) throw e;
      await this.forget(cid);
      await pin();
    }
  }
  // Pin a CID whose blocks are all here, fetching none: false when one is
  // missing. Kubo's pin fetches what it lacks even offline, so it is asked
  // first which blocks it holds.
  async pinHeld(cid) {
    const stat = await this.call(['files', 'stat', '--with-local', '--enc=json', '/ipfs/' + cid], {
      timeout: 86400000,
    });
    if (!JSON.parse(stat).Local) return false;
    await this.call(['pin', 'add', cid], { timeout: 86400000 });
    return true;
  }
  // Pins held here: library files, cache copies, and any left by an interrupted add.
  async pins() {
    return (await this.call(['pin', 'ls', '--type=recursive', '-q'], { limit: 64 * 1024 * 1024 }))
      .split('\n')
      .filter((x) => CID.test(x));
  }
  async unpin(cid) {
    if (!this.info) throw Error('Repository unavailable');
    await this.call(['pin', 'rm', cid], { timeout: 120000 });
  }
  async collectGarbage() {
    // Deleting tens of gigabytes of blocks can take minutes.
    await this.call(['repo', 'gc', '--quiet'], { timeout: 1800000, limit: 16 * 1024 * 1024 });
    await this.capacity();
  }
}
