// Uploads. Each file arrives in one plain HTTP PUT. Its bytes are staged in
// the library behind its folder, checked as media, then published into the
// folder: under its own name for the operator, and with the pending marker
// for contributors (server/storage/paths.mjs), which approval removes.
// Nothing about an upload is kept once its request ends.
import { randomUUID } from 'node:crypto';
import { contributionFilename, checkUpload } from './manifest.mjs';
import { treePath } from '../library/tree.mjs';
import { assertLibraryItemPath, isStreamName, pendingName } from '../storage/paths.mjs';
import { stagedFile, appendBlock, blocks, publishStaged } from '../jobs/primitives.mjs';

const operatorFolder = (value) => value === '' ? '' : assertLibraryItemPath(value);
// A contributor's name for announcements: one short line, or none.
const contributorName = (value) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 40) : '';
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
  // published at once.
  async receive(body, { folder = '', path, by }, size, operator = false) {
    const limits = operator ? { enabled: true, destinations: [{ path: operatorFolder(folder), subfolders: true }] }
      : this.owner.limits();
    if (!limits.enabled) throw failure(403, 'Contributions are disabled');
    let relative;
    try { relative = checkUpload({ folder, path, size }, limits); }
    catch (e) { throw failure(400, e.message); }
    if (this.active.size >= UPLOADS) throw failure(503, 'Too many uploads at once. Try again shortly.');
    const id = randomUUID(), entry = { name: treePath(folder, relative), size, received: 0 };
    this.active.set(id, entry);
    let stage;
    try {
      let resolved;
      try { resolved = await this.owner.publications.resolve(folder, operator); }
      catch (e) { throw failure(503, e.message); }
      const { adapter, info } = resolved;
      if (size > info.free) throw failure(507, 'Insufficient space in the contribution library');
      const parts = relative.split('/'), name = contributionFilename(parts.pop());
      const target = [resolved.relative, ...parts].filter(Boolean).join('/');
      const signal = this.owner.controller.signal;
      stage = { identity: info.identity, token: randomUUID(), fileIdentity: null, adapter };
      const call = stagedFile(adapter, stage, signal);
      stage.fileIdentity = (await call('pending-create')).identity;
      const cut = blocks(size, async (bytes, offset) => {
        const reservation = await this.owner.storage.reservePublication(() => adapter.info(info.identity), bytes.length, { signal });
        try {
          const written = await appendBlock(call, bytes, offset, size, reservation.minimum);
          if (written.size !== offset + bytes.length) throw Error('Unexpected library acknowledgement');
        } finally { reservation.release(); }
        entry.received = offset + bytes.length;
      });
      for await (const chunk of body.iterator({ destroyOnReturn: false })) {
        if (chunk.length > size) throw failure(400, 'More bytes than the file size');
        await cut.push(chunk);
      }
      try { cut.end(); } catch { throw failure(400, 'Upload incomplete'); }
      let verified;
      try { verified = await call('pending-inspect', isStreamName(name) ? { stream: true } : {}); }
      catch (e) { throw /media|stream file/i.test(e.message) ? failure(400, e.message) : e; }
      if (verified.size !== size || verified.identity !== stage.fileIdentity) throw Error('Uploaded file changed');
      const parent = await call('pending-folder', { folder: target, createFrom: 0 });
      try {
        await publishStaged(call, { name: operator ? name : pendingName(name), folder: target,
          parent: parent.identity, digest: verified.hash, size });
      } catch (e) {
        throw e.code === 'EEXIST' ? failure(409, 'A file with this name is already there') : e;
      }
      if (!operator) this.owner.announcements?.arrived(contributorName(by) || null, treePath(folder, parts.join('/')), name);
    } finally {
      // The staged copy goes in every case: after publishing, the file is in its folder.
      if (stage?.fileIdentity) await stagedFile(stage.adapter, stage)('pending-clean').catch(() => {});
      this.active.delete(id);
    }
    this.owner.refreshLibrary().catch(() => {});
  }

  // Uploads in progress, for the Activity view.
  uploading() {
    return [...this.active].map(([id, x]) => ({ id, ...x }));
  }
}
