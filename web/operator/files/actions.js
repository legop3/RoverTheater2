// What the Files page does to items: move, copy here, delete, rename, new
// folders and streams, and what a drop or paste means; each reports its
// failures and reloads the listing.
import { post } from '../../ui.jsx';
import { fold, within, join } from '../../browser/format.js';
import { backing } from './listing.js';

export function fileActions({ roots, path, setBusy, setError, setDialog, setReveal, reload }) {
  const target = backing(roots, path);
  async function run(label, work) {
    setBusy(label);
    setError('');
    try {
      return await work();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy('');
      reload();
    }
  }
  // Run one request per item, collecting the failures.
  const each = async (list, step) => {
    const failed = [];
    for (const e of list)
      try {
        await step(e);
      } catch (error) {
        failed.push(e.name + ': ' + error.message);
      }
    if (failed.length) throw Error(failed.join(' · '));
  };
  // What can be done with each item.
  const movable = (e) =>
    !e.found &&
    (e.elsewhere
      ? false
      : e.directory
        ? e.holders.length === 1 && e.holders[0].root.writable
        : !!e.root?.writable);
  const sourceOf = (e) => (e.directory ? e.holders[0] : { root: e.root, relative: e.relative });
  const readOnly = (list) =>
    !list.length || list.every(movable)
      ? false
      : list.some((e) => e.found)
        ? 'Open the folder to change it.'
        : list.some((e) => e.elsewhere)
          ? 'On another installation or in the cache: copy it here to change it.'
          : list.some((e) => e.directory && e.holders.length !== 1)
            ? 'Read-only: this folder is in several libraries or is a mount point.'
            : 'Read-only: see the library in Library → Libraries for why.';
  const noLibrary = (folder) =>
    backing(roots, folder) ? false : 'No single writable library at ' + (folder || 'Top level');

  const move = (list, destination) => {
    setDialog(null);
    return run('Moving', () =>
      each(list, async (e) => {
        const { root, relative } = sourceOf(e),
          goal = backing(roots, destination);
        if (!goal) throw Error('No single writable library at ' + (destination || 'Top level'));
        if (e.directory && within(join(e.at, e.name), destination))
          throw Error('Choose a folder outside ' + e.name);
        await post('library/operations', {
          root: root.id,
          action: 'move',
          source: join(relative, e.name),
          destination: join(goal.relative, e.name),
          ...(goal.root.id !== root.id ? { targetRoot: goal.root.id } : {}),
        });
      }),
    );
  };
  // Files from another installation or the cache copy into a library here, in the background.
  const copy = (list, destination) =>
    run('Copying', () =>
      each(list, async (e) => {
        const goal = backing(roots, destination);
        if (!goal) throw Error('No single writable library at ' + (destination || 'Top level'));
        await post('library/operations', {
          action: 'copy',
          root: goal.root.id,
          entry: e.item,
          destination: join(goal.relative, e.name),
        });
      }),
    );
  const remove = (list) => {
    setDialog(null);
    return run('Deleting', () =>
      each(list, async (e) => {
        const { root, relative } = sourceOf(e),
          source = join(relative, e.name);
        await post('library/operations', { root: root.id, action: 'trash', source });
      }),
    );
  };
  const rename = (entry, name) =>
    run('Renaming', async () => {
      const { root, relative } = sourceOf(entry);
      await post('library/rename', {
        root: root.id,
        path: relative,
        name: entry.name,
        newName: name,
      });
      setReveal(name);
    });
  const renameMany = (changes) => {
    setDialog(null);
    return run('Renaming', async () => {
      const todo = changes.filter(({ entry, name }) => name !== entry.name);
      if (!todo.length) return;
      const { root, relative } = sourceOf(todo[0].entry);
      const result = await post('library/rename-batch', {
        root: root.id,
        path: relative,
        entries: todo.map(({ entry, name }) => ({ name: entry.name, newName: name })),
      });
      const failed = result.results.filter((x) => !x.ok);
      if (failed.length) throw Error(failed.map((x) => x.name + ': ' + x.error).join(' · '));
    });
  };
  const createFolder = (name) => {
    setDialog(null);
    return run('Creating folder', async () => {
      await post('library/directory', { root: target.root.id, path: target.relative, name });
      setReveal(name);
    });
  };
  const addStream = (url, name) =>
    run('Adding stream', async () => {
      await post('library/stream', { root: target.root.id, path: target.relative, url, name });
      setDialog(null);
      return true;
    }).then((ok) => ok === true);
  // Dropped or pasted items: from elsewhere they copy; here they move (a copy within the library is not offered).
  const place = (list, destination, copying) => {
    if (list.every((e) => e.elsewhere)) return copy(list, destination);
    if (copying)
      return setError('Files here can be moved, not copied. Drag without Ctrl to move them.');
    // Cut items stay in their folder (at) after the open folder changes.
    if (
      list.some(
        (e) => fold(join(e.at, e.name)) === fold(destination) || fold(e.at) === fold(destination),
      )
    )
      return;
    return move(list, destination);
  };
  return {
    movable,
    readOnly,
    noLibrary,
    move,
    copy,
    remove,
    rename,
    renameMany,
    createFolder,
    addStream,
    place,
  };
}
