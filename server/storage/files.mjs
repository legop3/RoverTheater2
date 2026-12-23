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

// A deleted item waits in its library's hidden trash, in a folder of its own
// named "<ms>-<random>" beside a .from file holding where it was.
export async function trash(rootPath, source, relative) {
  const folder = path.join(rootPath, TRASH, Date.now() + '-' + randomUUID().slice(0, 8));
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, '.from'), relative);
  await move(source, path.join(folder, path.basename(source)));
}

// Every item in a library's trash: { name, relative, at }.
export async function trashed(rootPath) {
  const names = await fs.readdir(path.join(rootPath, TRASH)).catch(() => []);
  const items = await Promise.all(
    names.map(async (name) => {
      const relative = await fs
        .readFile(path.join(rootPath, TRASH, name, '.from'), 'utf8')
        .catch(() => null);
      return relative && { name, relative, at: parseInt(name) };
    }),
  );
  return items.filter(Boolean);
}

export async function restore(rootPath, name, relative, target) {
  const folder = path.join(rootPath, TRASH, name);
  await move(path.join(folder, path.basename(relative)), target);
  await fs.rm(folder, { recursive: true });
}

// The writable check: create and remove one hidden file. Media is never touched.
export async function writeTest(rootPath) {
  const file = path.join(rootPath, '.rovertheater2-check-' + randomUUID());
  await fs.writeFile(file, '');
  await fs.rm(file);
}
