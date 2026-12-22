// Every change to a library (PLAN.md 2.4). A new file is staged in the
// library's reserved pending folder, appended in blocks, checked, then
// published under its final name with link(), which never replaces a name.
// Folders are opened one name at a time without following links, relative to
// the open parent through /proc/self/fd, so a link or a swapped folder never
// redirects a write. Owners and permissions are not checked: storage may show
// them otherwise (NFS root squash, SMB fixed modes), and a write it refuses
// fails on its own.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { MEDIA } from './local.mjs';

const DIR = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A folder's settings: numbered versions in the reserved namespace.
const SETTINGS = /^\.rovertheater2-folder-([0-9]{1,15})\.json$/;
const PENDING = '.rovertheater2-pending', TRASH = '.rovertheater2-trash';
const STREAM_FILE_LIMIT = 4096, BLOCK_LIMIT = 8 * 1024 * 1024;
const PROBE = ['-v', 'error', '-protocol_whitelist', 'file,pipe',
  '-format_whitelist', 'mov,matroska,webm,avi,mpeg,mpegts,flv,asf,ogg,mp3,flac,wav,aac,mp4,m4a,3gp,3g2,mj2',
  '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name', '-of', 'json', '/proc/self/fd/3'];
const B = { bigint: true };

const at = (dir, name) => '/proc/self/fd/' + dir.fd + (name ? '/' + name : '');
const identity = (s) => s.dev + ':' + s.ino;
const revision = (s) => identity(s) + ':' + s.ctimeNs;
const fold = (name) => name.normalize('NFC').toLowerCase();
const exists = (message) => Object.assign(Error(message), { code: 'EEXIST' });
const unsafe = (name) => /[\\/\x00-\x1f]/.test(name) || Buffer.byteLength(name) > 255;
// A library entry's own name: no reserved, hidden or trailing-space names.
const entryName = (name) => !(typeof name !== 'string' || !name || name.startsWith('.') || name.trim() !== name ||
  name.endsWith('.') || unsafe(name));

async function conflicts(dir, name, except) {
  for await (const e of await fs.opendir(at(dir))) if (e.name !== except && fold(e.name) === fold(name)) return true;
  return false;
}

async function digestOf(file) {
  const hash = createHash('sha256');
  for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
  return hash.digest('hex');
}

// Open folder below dir, one name at a time. From index createFrom on, a
// missing folder is created, unless only the spelling differs from a name there.
async function openFolder(dir, folder, createFrom = null) {
  const parts = folder ? folder.split('/') : [];
  if (parts.some((p) => !p || p.startsWith('.') || unsafe(p))) throw Error('Invalid publication folder');
  // The descriptor's own /proc link is followed; each name below it is not.
  let handle = await fs.open(at(dir), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const [index, part] of parts.entries()) {
      if (createFrom !== null && index >= createFrom) {
        if (await conflicts(handle, part, part)) throw exists('Publication folder spelling conflicts with an existing name');
        try {
          await fs.mkdir(at(handle, part), 0o755);
          await handle.sync();
        } catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
      const next = await fs.open(at(handle, part), DIR);
      await handle.close();
      handle = next;
    }
    return handle;
  } catch (e) {
    await handle.close();
    throw e;
  }
}

async function openRoot(path) {
  if (path !== MEDIA && !path.startsWith(MEDIA + '/')) throw Error('Library folder must be under ' + MEDIA);
  const base = await fs.open(MEDIA, DIR);
  try { return await openFolder(base, path.slice(MEDIA.length + 1)); } finally { await base.close(); }
}

async function openReserved(root, name, create) {
  if (create) {
    try {
      await fs.mkdir(at(root, name), 0o700);
      await root.sync();
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  return fs.open(at(root, name), DIR);
}

async function entry(root, relative) {
  const slash = relative.lastIndexOf('/'), name = relative.slice(slash + 1);
  if (relative.startsWith('/') || !entryName(name)) throw Error('Invalid library entry');
  return [await openFolder(root, slash < 0 ? '' : relative.slice(0, slash)), name];
}

async function entryInfo(dir, name) {
  const s = await fs.lstat(at(dir, name), B);
  if (!s.isFile() && !s.isDirectory()) throw Error('Select a regular file or folder');
  return { item: identity(s), revision: revision(s), size: Number(s.size), mtime: Number(s.mtimeNs / 1000000n),
    directory: s.isDirectory() };
}

// Move without replacing a name. A file moves by link, which fails on an
// existing name, then unlink; a folder moves by rename after its new name is
// found absent, so a race can at worst replace a new empty folder.
async function exclusiveRename(src, old, dest, name) {
  if ((await fs.lstat(at(src, old))).isFile()) {
    await fs.link(at(src, old), at(dest, name));
    await fs.unlink(at(src, old));
    return;
  }
  const taken = await fs.lstat(at(dest, name)).then(() => true, (e) => { if (e.code === 'ENOENT') return false; throw e; });
  if (taken) throw exists('A file or folder already has that name');
  await fs.rename(at(src, old), at(dest, name));
}

async function renameNoReplace(src, old, dest, name) {
  try {
    await exclusiveRename(src, old, dest, name);
  } catch (e) {
    // A case-insensitive server (SMB) finds the new name of a case-only
    // rename: it is the same file. Go through a hidden name instead.
    if (e.code !== 'EEXIST') throw e;
    const [a, b] = await Promise.all([fs.lstat(at(src, old), B), fs.lstat(at(dest, name), B).catch(() => null)]);
    if (!b || identity(a) !== identity(b)) throw e;
    const hidden = '.rovertheater2-rename-' + randomBytes(8).toString('hex');
    await exclusiveRename(src, old, src, hidden);
    try {
      await exclusiveRename(src, hidden, dest, name);
    } catch (again) {
      await exclusiveRename(src, hidden, src, old);
      throw again;
    }
  }
}

async function renameFile(root, { folder = '', name, newName, version }) {
  if (!entryName(name) || !entryName(newName)) throw Error('Invalid library filename');
  const parent = await openFolder(root, folder);
  try {
    const current = async () => revision(await parent.stat(B));
    if (await current() !== version) throw Error('Folder changed. Refresh before renaming.');
    const before = await fs.lstat(at(parent, name), B);
    if (!before.isFile()) throw Error('Select a regular file');
    if (await conflicts(parent, newName, name)) throw exists('A file or folder already has that name');
    if (name !== newName) {
      await renameNoReplace(parent, name, parent, newName);
      await parent.sync();
    }
    return { identity: identity(before), size: Number(before.size), mtime: Number(before.mtimeNs / 1000000n),
      name: newName, version: await current() };
  } finally { await parent.close(); }
}

// Trash, restore or move one entry. The caller's journal owns the trash token,
// so no path it is given can name an internal file, and no retry replaces anything.
async function relocate(root, op, p) {
  if (!['trash', 'restore', 'move'].includes(p.action) || !TOKEN.test(p.token || '')) throw Error('Invalid library operation');
  const [src, old] = p.action === 'restore' ? [await openReserved(root, TRASH, false), p.token] : await entry(root, p.source);
  try {
    if (op === 'library-plan') {
      if (p.version !== revision(await src.stat(B))) throw Error('Folder changed. Refresh before continuing.');
      const item = { ...await entryInfo(src, old), sourceParent: identity(await src.stat(B)) };
      if (p.action === 'move') {
        const [target] = await entry(root, p.destination);
        try { item.targetParent = identity(await target.stat(B)); } finally { await target.close(); }
      }
      return item;
    }
    const [dest, name] = p.action === 'trash' ? [await openReserved(root, TRASH, true), p.token] : await entry(root, p.destination);
    try {
      if (p.action !== 'restore' && identity(await src.stat(B)) !== p.sourceParent) throw Error('Source folder changed');
      if (p.action !== 'trash' && identity(await dest.stat(B)) !== p.targetParent) throw Error('Target folder changed');
      let before;
      try {
        before = await entryInfo(src, old);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        // Moved before the job could record it.
        const result = await entryInfo(dest, name);
        if (result.item !== p.item) throw Error('Cannot confirm the previous move');
        return result;
      }
      if (before.item !== p.item || before.revision !== p.revision) throw Error('Source changed. Refresh before continuing.');
      if (await conflicts(dest, name)) throw exists('A file or folder already has that name');
      if (p.digest && p.action === 'trash') {
        const file = await fs.open(at(src, old), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (await digestOf(file) !== p.digest) throw Error('Source changed. Rescan before renaming.');
        } finally { await file.close(); }
      }
      if (JSON.stringify(await entryInfo(src, old)) !== JSON.stringify(before)) throw Error('Source changed during move');
      await renameNoReplace(src, old, dest, name);
      await dest.sync();
      await src.sync();
      const result = await entryInfo(dest, name);
      if (result.item !== before.item) throw Error('Moved item identity changed. Inspect the destination.');
      return result;
    } finally { await dest.close(); }
  } finally { await src.close(); }
}

function probe(file) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffprobe', PROBE, { stdio: ['ignore', 'pipe', 'ignore', file.fd], timeout: 20000 });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.once('error', reject);
    child.once('close', (code) => {
      let media = null;
      try { media = code ? null : JSON.parse(out); } catch {}
      if (!media?.streams?.some((x) => ['audio', 'video'].includes(x.codec_type)))
        reject(Error('File does not contain supported media'));
      else resolve(media);
    });
  });
}

// A stream file: small UTF-8 text naming exactly one http(s) link.
async function streamLink(file, size) {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(STREAM_FILE_LIMIT + 1), 0, STREAM_FILE_LIMIT + 1, 0);
  const data = buffer.subarray(0, bytesRead);
  let urls = [];
  try {
    urls = new TextDecoder('utf-8', { fatal: true }).decode(data).split(/\r?\n/).map((x) => x.trim())
      .filter((x) => x && !x.startsWith('#'));
  } catch {}
  if (bytesRead > STREAM_FILE_LIMIT || bytesRead !== size || urls.length !== 1 || !/^https?:\/\/\S+$/i.test(urls[0]))
    throw Error('File is not a stream file');
  return { hash: createHash('sha256').update(data).digest('hex'), media: { stream: urls[0] } };
}

async function append(dir, file, st, p, bytes) {
  if (st.nlink !== 1n) throw Error('Published pending file cannot be modified');
  const { offset, total } = p, minimum = p.minimum ?? 0, size = Number(st.size);
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > BLOCK_LIMIT || ![offset, total, minimum].every(Number.isSafeInteger) ||
      offset < 0 || offset > size || size > total || offset + bytes.length > total || minimum < 0)
    throw Error('Invalid upload block');
  const free = await fs.statfs(at(dir));
  if (free.bavail * free.bsize < bytes.length + minimum) throw Error('Insufficient space in contribution library');
  // Bytes beyond the recorded offset were never acknowledged; an interruption
  // after the write and before the caller recorded it can leave them here.
  await file.truncate(offset);
  try {
    for (let done = 0; done < bytes.length;) {
      const { bytesWritten } = await file.write(bytes, done, bytes.length - done, offset + done);
      if (!bytesWritten) throw Error('Incomplete library write');
      done += bytesWritten;
    }
    await file.sync();
  } catch (e) {
    await file.truncate(offset);
    throw e;
  }
  return { identity: identity(st), size: offset + bytes.length };
}

async function publish(root, dir, file, st, p) {
  const name = p.name;
  if (!SETTINGS.test(name || '') && (!name || name.startsWith('.') || unsafe(name))) throw Error('Invalid contribution filename');
  if (Number(st.size) !== p.size) throw Error('Pending size changed');
  const hash = await digestOf(file);
  if (hash !== p.digest) throw Error('Pending checksum mismatch');
  const parent = await openFolder(root, p.folder || '');
  try {
    if (identity(await parent.stat(B)) !== p.parentIdentity) throw Error('Publication folder changed');
    if (await conflicts(parent, name, name)) throw exists('Publication filename collision');
    const linked = async () => identity(await fs.lstat(at(parent, name), B)) === identity(st);
    try {
      await fs.link(at(dir, p.token), at(parent, name));
    } catch (e) {
      // Published before, and the caller did not record it.
      if (e.code !== 'EEXIST' || !await linked()) throw e;
    }
    // The staged name was replaced between the check and the link.
    if (!await linked()) {
      await fs.unlink(at(parent, name));
      throw Error('Pending file identity changed');
    }
    const settings = SETTINGS.exec(name);
    if (settings) {
      // A new settings version replaces the older ones.
      for await (const e of await fs.opendir(at(parent))) {
        const m = SETTINGS.exec(e.name);
        if (m && Number(m[1]) < Number(settings[1])) await fs.unlink(at(parent, e.name));
      }
    }
    await parent.sync();
    return { identity: identity(st), size: Number(st.size), hash };
  } finally { await parent.close(); }
}

// One staged file, named by a token the caller's journal owns.
async function pending(root, op, p, bytes) {
  if (!TOKEN.test(p.token || '')) throw Error('Invalid pending file token');
  const create = op === 'pending-create';
  const dir = await openReserved(root, PENDING, create);
  try {
    let file;
    try {
      file = await fs.open(at(dir, p.token), FILE | (create ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
    } catch (e) {
      // An interruption may leave the empty file before its identity was
      // recorded; it is reused only while it is still empty and unpublished.
      if (create && e.code === 'EEXIST') file = await fs.open(at(dir, p.token), FILE);
      else if (op === 'pending-clean' && e.code === 'ENOENT') return {};
      else throw e;
    }
    try {
      const st = await file.stat(B);
      if (!st.isFile()) throw Error('Invalid pending file');
      if (create) {
        if (st.nlink !== 1n || st.size) throw exists('Staging file already in use');
        await file.sync();
        await dir.sync();
        return { identity: identity(st), size: 0 };
      }
      if (identity(st) !== p.fileIdentity) throw Error('Pending file identity changed');
      switch (op) {
        case 'pending-stat': return { identity: identity(st), size: Number(st.size) };
        case 'pending-append': return await append(dir, file, st, p, bytes);
        case 'pending-publish': return await publish(root, dir, file, st, p);
        case 'pending-inspect': return { identity: identity(st), size: Number(st.size),
          ...p.stream ? await streamLink(file, Number(st.size)) : { media: await probe(file), hash: await digestOf(file) } };
        case 'pending-clean':
          await fs.unlink(at(dir, p.token));
          await dir.sync();
          return {};
      }
      throw Error('Unknown pending file operation');
    } finally { await file.close(); }
  } finally { await dir.close(); }
}

// One operation on the library at rootPath. p.identity, when given, must still
// be the library's folder. bytes is the block for pending-append.
export async function libraryOperation(rootPath, op, p = {}, { signal, bytes } = {}) {
  signal?.throwIfAborted();
  const root = await openRoot(rootPath);
  try {
    const st = await root.stat(B);
    if (p.identity && identity(st) !== p.identity) throw Error('Contribution destination folder or drive changed');
    if (op === 'pub-info') {
      const free = await fs.statfs(at(root));
      const writable = await fs.access(at(root), constants.W_OK | constants.X_OK).then(() => true, () => false);
      return { identity: identity(st), device: Number(st.dev), free: free.bavail * free.bsize, writable };
    }
    if (op === 'rename-library-file') return await renameFile(root, p);
    if (!p.identity) throw Error('Missing destination identity');
    if (op === 'library-plan' || op === 'library-relocate') return await relocate(root, op, p);
    if (op === 'pending-folder') {
      const parent = await openFolder(root, p.folder || '', Number(p.createFrom));
      try { return { identity: identity(await parent.stat(B)) }; } finally { await parent.close(); }
    }
    if (op.startsWith('pending-')) return await pending(root, op, p, bytes);
    throw Error('Unknown publication operation');
  } finally { await root.close(); }
}
