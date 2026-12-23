// Uploads. Each file arrives in one plain HTTP PUT and is written into its
// folder in the library behind it: under its own name for the operator, and
// with the pending marker for contributors (server/storage/paths.mjs), which
// approval removes. Nothing about an upload is kept once its request ends.
import { randomUUID } from 'node:crypto';
import { contributionFilename, checkUpload } from './manifest.mjs';
import { backingRoot, treePath } from '../library/tree.mjs';
import { assertLibraryItemPath, pendingName } from '../storage/paths.mjs';
import { itemPath } from '../storage/local.mjs';
import { writeFile } from '../storage/files.mjs';

const operatorFolder = (value) => (value === '' ? '' : assertLibraryItemPath(value));
// A contributor's name for announcements: one short line, or none.
const contributorName = (value) =>
  typeof value === 'string'
    ? value
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .trim()
        .slice(0, 40)
    : '';
// Uploads written at once; more wait for the client to try again.
const UPLOADS = 16;

const failure = (status, message) => Object.assign(Error(message), { status });

export class Uploads {
  constructor(owner) {
    this.owner = owner;
    // Uploads in progress, for the Activity view: id → {name, size, received}.
    this.active = new Map();
  }

  // One file from a PUT body of size bytes, into folder at path. An operator
  // file may go to any writable folder, has no contributor limits and is
  // published at once; a contributor's carries the pending marker.
  async receive(body, { folder = '', path, by }, size, operator = false) {
    const limits = operator
      ? { enabled: true, destinations: [{ path: operatorFolder(folder) }] }
      : this.owner.limits();
    if (!limits.enabled) throw failure(403, 'Contributions are disabled');
    let relative;
    try {
      relative = checkUpload({ folder, path, size }, limits);
    } catch (e) {
      throw failure(400, e.message);
    }
    if (this.active.size >= UPLOADS)
      throw failure(503, 'Too many uploads at once. Try again shortly.');
    const id = randomUUID(),
      entry = { name: treePath(folder, relative), size, received: 0 };
    this.active.set(id, entry);
    try {
      const { library, store } = this.owner;
      let target;
      try {
        target = backingRoot(store.config().roots, folder, (r) => library.writable(r));
      } catch (e) {
        throw failure(503, e.message);
      }
      const parts = relative.split('/'),
        name = contributionFilename(parts.pop());
      const file = itemPath(
        target.root,
        treePath(target.relative, [...parts, operator ? name : pendingName(name)].join('/')),
      );
      const received = async function* () {
        for await (const chunk of body.iterator({ destroyOnReturn: false })) {
          entry.received += chunk.length;
          yield chunk;
        }
      };
      try {
        await writeFile(file, received(), size);
      } catch (e) {
        throw e.code === 'EEXIST' ? failure(409, 'A file with this name is already there') : e;
      }
      if (!operator)
        this.owner.announcements?.arrived(
          contributorName(by) || null,
          treePath(folder, parts.join('/')),
          name,
        );
    } finally {
      this.active.delete(id);
    }
    this.owner.refreshLibrary().catch(() => {});
  }

  // Uploads in progress, for the Activity view.
  uploading() {
    return [...this.active].map(([id, x]) => ({ id, ...x }));
  }
}
