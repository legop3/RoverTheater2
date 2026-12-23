// Changes to library folders (PLAN.md step 61). Every library is a folder in
// the container, so a change is an ordinary file call. None replaces a file.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const TRASH = '.rovertheater2-trash';
const taken = () =>
  Object.assign(Error('A file or folder already has that name'), { code: 'EEXIST', status: 409 });
async function free(target) {
  if (await fs.lstat(target).catch(() => null)) throw taken();
}

// The first of name, name (2), name (3)… not taken in its folder.
export async function freeName(target) {
  const ext = path.extname(target),
    stem = target.slice(0, target.length - ext.length);
  for (let n = 1; ; n++) {
    const name = n === 1 ? target : stem + ' (' + n + ')' + ext;
    if (
      !(await fs.lstat(name).then(
        () => true,
        () => false,
      ))
    )
      return name;
  }
}

// Rename without replacing. Between drives it copies, then removes the source.
export async function move(from, to) {
  // A case-only rename on storage that ignores case (SMB) goes through a temporary name.
  if (from !== to && from.toLowerCase() === to.toLowerCase()) {
    const temporary = from + '.' + randomUUID() + '.renaming';
    await fs.rename(from, temporary);
    return fs.rename(temporary, to);
  }
  await free(to);
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.rename(from, to);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fs.cp(from, to, {
      recursive: true,
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
    });
    await fs.rm(from, { recursive: true });
  }
}

// Write chunks into a hidden .part file beside target, renamed when complete.
// size, when given, must be the number of bytes received.
export async function writeFile(target, chunks, size = null) {
  await free(target);
  const folder = path.dirname(target),
    made = await fs.mkdir(folder, { recursive: true });
  const part = path.join(folder, '.' + randomUUID() + '.part');
  try {
    const file = await fs.open(part, 'wx');
    let written = 0;
    try {
      for await (const chunk of chunks) {
        written += chunk.length;
        if (size !== null && written > size)
          throw Object.assign(Error('More bytes than the file size'), { status: 400 });
        await file.write(chunk);
      }
    } finally {
      await file.close();
    }
    if (size !== null && written !== size)
      throw Object.assign(Error('Upload incomplete'), { status: 400 });
    await move(part, target);
  } catch (e) {
    // Folders made for a file that never arrived go again, if still empty.
    await fs.rm(part, { force: true });
    if (made)
      for (let d = folder; d.length >= made.length; d = path.dirname(d))
        await fs.rmdir(d).catch(() => {});
    throw e;
  }
}

export async function createFolder(target) {
  await free(target);
  await fs.mkdir(target, { recursive: true });
}

// Move an item into its library's hidden trash; returns where it is there.
export async function trash(rootPath, source) {
  const trashed = path.join(TRASH, randomUUID(), path.basename(source));
  await move(source, path.join(rootPath, trashed));
  return trashed;
}

export async function restore(rootPath, trashed, target) {
  await move(path.join(rootPath, trashed), target);
  await fs.rmdir(path.dirname(path.join(rootPath, trashed))).catch(() => {});
}

// The writable check: create and remove one hidden file. Media is never touched.
export async function writeTest(rootPath) {
  const file = path.join(rootPath, '.rovertheater2-check-' + randomUUID());
  await fs.writeFile(file, '');
  await fs.rm(file);
}
