import path from 'node:path';
import { createHash } from 'node:crypto';
import { canWrite, validateRemote } from './remote.mjs';
import { assertLibraryItemPath } from './paths.mjs';
import { listMountedDirectory, itemPath } from './local.mjs';
import { createFolder, move } from './files.mjs';
// A library's identity: a reused ID never confers the old library's state on new storage.
export function rootKey(root) {
  const { password, ...remote } = root.remote ? validateRemote(root.remote) : {};
  return createHash('sha256')
    .update(JSON.stringify([root.id, root.remote ? remote : root.path]))
    .digest('hex');
}
export function safePublicationName(name, id, alternate = false) {
  const ext = path.extname(name),
    suffix = alternate ? ' [' + id.slice(0, 12) + ']' : '';
  let stem =
    path
      .basename(name, ext)
      .replace(/[<>:"|?*]/g, '_')
      .replace(/^[. ]+|[. ]+$/g, '') || 'Contribution';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) stem = '_' + stem;
  const chars = [...stem];
  while (Buffer.byteLength(chars.join('') + suffix + ext) > 240) chars.pop();
  return chars.join('') + suffix + ext;
}
// One library: a folder in the container (a mounted one for network storage
// and host folders). Browsing works without write permission.
export class LibraryFilesystem {
  constructor(root, writable = canWrite(root)) {
    if (!root?.enabled) throw Error('Library unavailable');
    Object.assign(this, { root, writable, key: rootKey(root) });
  }
  path(relative) {
    return itemPath(this.root, relative);
  }
  directory(relative, page) {
    return listMountedDirectory(this.root, relative, page);
  }
  check() {
    if (!this.writable) throw Error('This library is read-only');
  }

  createFolder(relative, name) {
    this.check();
    assertLibraryItemPath(name);
    if (
      name.includes('/') ||
      name.startsWith('.') ||
      name.trim() !== name ||
      name.endsWith('.') ||
      Buffer.byteLength(name) > 255
    )
      throw Error('Enter a folder name');
    return createFolder(this.path([relative, name].filter(Boolean).join('/')));
  }

  async renameFile(folder, name, newName) {
    this.check();
    for (const component of [name, newName]) {
      assertLibraryItemPath(component);
      if (component.includes('/')) throw Error('Enter a filename');
    }
    const at = (n) => this.path([folder, n].filter(Boolean).join('/'));
    await move(at(name), at(newName));
  }

  async renameBatch(folder, entries) {
    const results = [];
    for (const { name, newName } of entries) {
      try {
        await this.renameFile(folder, name, newName);
        results.push({ name, newName, ok: true });
      } catch (error) {
        results.push({ name, newName, ok: false, error: error.message });
      }
    }
    return { results };
  }
}
