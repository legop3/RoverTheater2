// What every job that puts a new file into a library shares. The file is
// staged privately in the destination library, appended in blocks the library
// checks by digest, verified, then published under its final name. The
// destination is bound by identity when the work (or the folder setting)
// begins, so a swapped or missing drive never receives it.
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { LibraryFilesystem, rootKey } from '../storage/library.mjs';

const BLOCK = 4 * 1024 * 1024;
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// The identity of a library, captured to bind later work to it.
export async function bindLibrary(root) {
  const adapter = new LibraryFilesystem(root);
  return { key: adapter.key, identity: (await adapter.info()).identity };
}

// Open a bound library, only if it is still the same library.
export async function openBound(root, { key, identity }, message = 'Restore the original library to continue') {
  if (!root?.enabled || rootKey(root) !== key) throw Error(message);
  const adapter = new LibraryFilesystem(root), info = await adapter.info(identity);
  if (info.identity !== identity) throw Error(message);
  return { root, adapter, info };
}

// A binding saved with the settings, such as the replay or contribution library.
export const savedBinding = (db, name) => {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(name);
  return row ? JSON.parse(row.value) : null;
};
export const saveBinding = (db, name, value) =>
  db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(name, JSON.stringify(value));

// Calls on one staged file. stage is { identity, token, fileIdentity }, read at
// each call because pending-create fills in fileIdentity.
export const stagedFile = (adapter, stage, signal, check = () => {}) => (op, params = {}, options = {}) => {
  signal?.throwIfAborted();
  check();
  return adapter.call(op, { identity: stage.identity, token: stage.token, fileIdentity: stage.fileIdentity, ...params },
    { signal, ...options });
};

// Append one block; the library rejects it unless the digest matches.
export const appendBlock = (call, bytes, offset, total, minimum) =>
  call('pending-append', { length: bytes.length, total, offset, minimum, digest: sha256(bytes) },
    { source: Readable.from([bytes]), size: bytes.length });

// Cut a byte stream into write blocks. onBlock(bytes, offset) runs for each
// full block and for the last one; push waits for it, so one buffer suffices.
export function blocks(total, onBlock) {
  const block = Buffer.allocUnsafe(Math.max(1, Math.min(total, BLOCK)));
  let used = 0, offset = 0;
  return {
    async push(chunk) {
      for (let i = 0; i < chunk.length;) {
        const n = Math.min(chunk.length - i, block.length - used);
        block.set(chunk.subarray(i, i + n), used);
        i += n;
        used += n;
        if (used === block.length || offset + used === total) {
          await onBlock(block.subarray(0, used), offset);
          offset += used;
          used = 0;
        }
      }
    },
    end() {
      if (offset !== total || used) throw Error('Incomplete transfer');
    },
  };
}

export const publishStaged = (call, { name, folder, parent, digest, size }) =>
  call('pending-publish', { name, folder, parentIdentity: parent, digest, size });
