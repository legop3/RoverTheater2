// The public catalog: a folder or a search page by page, the tree's folders,
// and the contribution folder each library folder uploads into.
import { fold, within } from '../browser/format.js';

export const NAME = 'rt2-name';

const catalog = async (params, signal) => {
  const response = await fetch('/catalog?' + new URLSearchParams(params), { signal });
  if (!response.ok) throw Error('Library unavailable');
  return response.json();
};
// Every page of a folder or a search: folders come with the first.
export const page = (path, q) => async (offset, signal) => {
  const data = await catalog({ path, q, offset: offset || 0 }, signal);
  const next = (offset || 0) + data.pageSize;
  return { folders: data.folders, items: data.items, next: next < data.total ? next : null };
};
export const listFolders = async (path) => (await catalog({ path })).folders;

// The contribution folder a library folder uploads into, and the path below it.
export function uploadTarget(destinations, path) {
  const d =
    destinations.find((x) => fold(x.path) === fold(path)) ||
    destinations.find((x) => within(x.path, path));
  return d && { destination: d.path, prefix: path.slice(d.path.length).replace(/^\//, '') };
}
