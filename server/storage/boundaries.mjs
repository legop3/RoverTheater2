// Storage ownership boundaries are independent of credentials and storage IDs.
// A connection token identifies access, not the directory that access reaches.
import { storageBoundary } from './remote.mjs';
const contains = (a, b) => a === b || b.startsWith(a === '/' ? '/' : a + '/');
const intersects = (a, b) => contains(a, b) || contains(b, a);
export function assertConfiguredStorageBoundaries(roots, cache) {
  // Each file belongs to exactly one library.
  const boundaries = roots.map(storageBoundary);
  for (let i = 0; i < roots.length; i++)
    for (let j = i + 1; j < roots.length; j++) {
      const a = boundaries[i],
        b = boundaries[j];
      if (a.space === b.space && intersects(a.folder, b.folder))
        throw Error(
          'Attached libraries must not overlap. Mount one folder and organize inside it.',
        );
    }
  const c = storageBoundary(cache);
  for (const root of roots) {
    const library = storageBoundary(root);
    if (library.space === c.space && intersects(library.folder, c.folder))
      throw Error('Attached libraries and the cache must not overlap');
  }
}
