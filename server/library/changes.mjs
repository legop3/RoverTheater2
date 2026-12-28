import { randomUUID } from 'node:crypto';
import { assertLibraryItemPath } from '../storage/paths.mjs';
import { move, trash, trashed, restore, writeFile } from '../storage/files.mjs';
import { readBody } from '../app/http.mjs';

const contains = (base, name) => name === base || name.startsWith(base + '/');

// Moves, deletes and copies. A move or delete is one file call. A copy from
// another installation or the cache downloads in the background. Activity
// lists the copies and each library's trash, where a delete is restored from.
export class LibraryChanges {
  constructor(library) {
    Object.assign(this, { library, copies: new Map() });
  }

  async start({ root, source, destination, action, targetRoot, entry }) {
    (await this.library.filesystem(root)).check();
    if (action === 'copy') return this.copy(root, entry, destination);
    assertLibraryItemPath(source);
    if (action === 'trash') {
      await this.library.mutate(root, (fs) => trash(fs.root.path, fs.path(source), source));
      return { ok: true };
    }
    if (action !== 'move') throw Error('Unknown library operation');
    assertLibraryItemPath(destination);
    if ((!targetRoot || targetRoot === root) && contains(source, destination))
      throw Error('Choose a destination outside the selected item');
    await this.library.mutate(root, async (fs) => {
      const target =
        targetRoot && targetRoot !== root ? await this.library.filesystem(targetRoot) : fs;
      target.check();
      await move(fs.path(source), target.path(destination));
    });
    return { ok: true };
  }

  copy(root, entry, destination) {
    assertLibraryItemPath(destination);
    if (entry?.kind !== 'entry' || typeof entry.relative !== 'string')
      throw Error('Choose a file to copy');
    const copy = {
      id: randomUUID(),
      root,
      entry,
      destination,
      size: entry.size ?? null,
      bytes: 0,
      updated: Date.now(),
    };
    this.copies.set(copy.id, copy);
    void this.run(copy);
    return { id: copy.id };
  }

  async run(copy) {
    const controller = new AbortController(),
      signal = controller.signal;
    Object.assign(copy, { state: 'running', error: null, bytes: 0, controller });
    try {
      await this.library.mutate(copy.root, async (fs) => {
        fs.check();
        const opened = await this.library.open(copy.entry, { signal });
        try {
          if (!opened.url.startsWith('http://127.0.0.1:'))
            throw Error('This file is already in a library here');
          const response = await fetch(opened.url, { signal, redirect: 'error' });
          if (!response.ok) {
            await response.body?.cancel();
            throw Error('Source unavailable');
          }
          const counted = async function* () {
            for await (const bytes of readBody(response, signal)) {
              copy.bytes += bytes.length;
              yield bytes;
            }
          };
          await writeFile(fs.path(copy.destination), counted(), copy.size ?? undefined);
        } finally {
          opened.release?.();
        }
      });
      copy.state = 'done';
    } catch (e) {
      Object.assign(
        copy,
        signal.aborted ? { state: 'cancelled' } : { state: 'failed', error: e.message },
      );
    }
    copy.updated = Date.now();
  }

  // Copies, then deleted items, newest first.
  async activity() {
    const copies = [...this.copies.values()].map((c) => ({
      id: c.id,
      title: 'Copy ' + c.entry.relative,
      detail: 'to ' + c.destination,
      state: c.state,
      error: c.error,
      updated: c.updated,
      bytes: c.bytes,
      size: c.size,
      actions: c.state === 'running' ? ['cancel'] : c.state === 'failed' ? ['retry'] : [],
    }));
    const deleted = [];
    for (const root of this.library.store.config().roots.filter((r) => r.enabled))
      for (const item of await trashed((await this.library.filesystem(root.id)).root.path))
        deleted.push({
          id: root.id + '/' + item.name,
          title: 'Delete ' + item.relative,
          state: 'done',
          updated: item.at,
          actions: ['restore'],
        });
    return [...copies, ...deleted.sort((a, b) => b.updated - a.updated)];
  }

  async act(id, action) {
    const copy = this.copies.get(id);
    if (copy && action === 'cancel' && copy.state === 'running') return copy.controller.abort();
    if (copy && action === 'retry' && copy.state === 'failed') return this.run(copy);
    const [root, name] = id.split('/');
    if (action !== 'restore' || !name) throw Error('That action is not available now. Refresh.');
    return this.library.mutate(root, async (fs) => {
      fs.check();
      const item = (await trashed(fs.root.path)).find((x) => x.name === name);
      if (!item) throw Error('That item is no longer in the trash');
      await restore(fs.root.path, name, item.relative, fs.path(item.relative));
    });
  }

  close() {
    for (const copy of this.copies.values()) copy.controller?.abort();
  }
}
