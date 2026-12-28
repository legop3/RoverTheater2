// Scanning one attached library, and telling whether two attach the same storage.

import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { within } from '../app/config.mjs';
import { assertLibraryRoot, storageLocation } from '../storage/remote.mjs';
import {
  assertLibraryPath,
  reservedLibraryPath,
  isMediaName,
  isPendingName,
} from '../storage/paths.mjs';
import { MEDIA } from '../storage/local.mjs';

// Media files below a library folder; symbolic links are not followed.
export async function scanRoot(root, base = MEDIA) {
  assertLibraryRoot(root);
  const actual = await fs.realpath(root.path),
    boundary = await fs.realpath(base);
  if (!within(boundary, actual)) throw Error('Root escapes media mount');
  assertLibraryPath(actual);
  const rows = [],
    pending = [];
  // Uploads waiting for approval are listed apart.
  async function visit(dir) {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink() || reservedLibraryPath(e.name)) continue;
      if (e.isDirectory()) await visit(full);
      else if (e.isFile() && (isMediaName(e.name) || isPendingName(e.name))) {
        const s = await fs.stat(full);
        if (s.size > 0)
          (isPendingName(e.name) ? pending : rows).push({
            relative: path.relative(actual, full),
            path: full,
            size: s.size,
            mtime: Math.trunc(s.mtimeMs),
          });
      }
    }
  }
  await visit(actual);
  const d = await fs.statfs(actual).catch(() => null);
  return {
    rows,
    pending,
    capacity: d ? d.blocks * d.bsize : null,
    free: d ? d.bavail * d.bsize : null,
  };
}

// Where a network library lives, as hashes of its location and of each folder
// enclosing it (its own first), so two installations can tell that they attach
// the same storage without saying where it is. Host folders never match.
export function locationHashes(remote) {
  const label = storageLocation(remote);
  if (!label) return [];
  const at = label.indexOf('://') + 3;
  const parts = label.slice(at).split('/').filter(Boolean);
  return parts
    .slice(1)
    .map((_, i) =>
      createHash('sha256')
        .update(label.slice(0, at) + parts.slice(0, i + 2).join('/'))
        .digest('hex'),
    )
    .reverse();
}

// A sender's hashes reach this library when one location encloses the other.
export const sameStorage = (own, sent) =>
  own.length > 0 && sent.length > 0 && (sent.includes(own[0]) || own.includes(sent[0]));
