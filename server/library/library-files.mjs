// Changing library files: folders, stream files and renames.

import { LibraryFilesystem } from '../storage/library.mjs';
import { canWrite } from '../storage/remote.mjs';
import { treePath } from './tree.mjs';
import { checkStream, streamFile } from './stream.mjs';
import { contributionFilename } from '../public/manifest.mjs';
import { writeTest, writeFile } from '../storage/files.mjs';

export class LibraryFiles {
  async filesystem(id) {
    const root = this.store.config().roots.find((r) => r.id === id && r.enabled);
    if (!root) throw Error('Library unavailable');
    return new LibraryFilesystem(root, this.writable(root));
  }
  // Writable when its kind of storage can write and the storage accepted the
  // last scan's test write (PLAN.md 1.4 Library item 1a). There is no switch.
  writable(root) {
    return canWrite(root) && this.health.get(root.id)?.writable === true;
  }
  async checkWrites(root) {
    if (!canWrite(root)) return { writable: false, readOnly: 'This kind of storage is read-only' };
    try {
      await writeTest(root.path);
      return { writable: true, readOnly: null };
    } catch (e) {
      return { writable: false, readOnly: 'The storage refused a test write: ' + e.message };
    }
  }
  // The tree merges libraries, so a folder of one may be missing from another: that one lists it as empty.
  async directory(id, relative, page) {
    return (await this.filesystem(id)).directory(relative, page).catch((e) => {
      if (e.code === 'ENOENT') return { items: [], next: null };
      throw e;
    });
  }
  // Change a library, then scan so the change shows.
  async mutate(id, operation) {
    const result = await operation(await this.filesystem(id));
    await this.pending;
    await this.scan();
    return result;
  }
  createFolder(id, relative, name) {
    return this.mutate(id, (fs) => fs.createFolder(relative, name));
  }
  // Check a stream link once, then write it as <name>.m3u into a folder.
  async addStream(id, folder, name, url) {
    const checked = await checkStream(url);
    const file = contributionFilename(
      String(name || checked.title || '')
        .trim()
        .replace(/\.m3u$/i, '') + '.m3u',
    );
    const bytes = streamFile(file.slice(0, -4), checked.url);
    return this.mutate(id, async (target) => {
      target.check();
      await writeFile(target.path(treePath(folder, file)), [bytes]);
      return { name: file };
    });
  }
  renameBatch(id, folder, entries) {
    if (!entries?.length) throw Error('Select files to rename');
    return this.mutate(id, (fs) => fs.renameBatch(folder, entries));
  }
  async renameFile(id, folder, name, newName) {
    const { results } = await this.renameBatch(id, folder, [{ name, newName }]);
    if (!results[0].ok) throw Error(results[0].error);
    return results[0];
  }
}
