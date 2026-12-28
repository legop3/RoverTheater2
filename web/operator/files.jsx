// The operator's file manager over the one library tree (PLAN.md 1.4 Library
// item 7b): every library attached here, mount points and other
// installations' files in one list, with pending contributions of the open
// folder, search and filters, and uploads into any writable folder.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { isPendingName } from '../../server/storage/paths.mjs';
import { Button, Field, Input, Fail, api, post, bytes, libraryLabel } from '../ui.jsx';
import { AddStream } from '../library.jsx';
import { PendingReview } from './review.jsx';
import { useUploads, droppedFiles, pickedFiles } from '../uploads.js';
import { fold, within, join, parentOf, date } from '../browser/format.js';
import { Dialog, Facts } from '../browser/dialog.jsx';
import { FileManager } from '../browser/file-manager.jsx';
import { UploadTray } from '../browser/upload-tray.jsx';
import { useFolder, usePages } from '../browser/folder.js';
import { useWindowDrop } from '../browser/window-drop.jsx';

const PAGE = 2000;
// Libraries whose mount contains a tree folder, with the folder's path inside each.
function covering(roots, path) {
  return roots
    .filter((r) => r.enabled && within(r.mount || '', path))
    .map((root) => ({ root, relative: path.slice((root.mount || '').length).replace(/^\//, '') }));
}
// The one writable library new files go into: the deepest mount containing the folder.
function backing(roots, path) {
  const list = covering(roots, path);
  const depth = Math.max(-1, ...list.map(({ root }) => (root.mount || '').length));
  const writable = list.filter(({ root }) => (root.mount || '').length === depth && root.writable);
  return writable.length === 1 ? writable[0] : null;
}
const directory = (root, relative, extra = {}, options) =>
  api(
    'library/directory?' + new URLSearchParams({ root: root.id, path: relative, ...extra }),
    options,
  );
// Entries and subfolders of a tree folder on other installations or only in the cache.
const elsewhere = (path, options) =>
  api('library/elsewhere?' + new URLSearchParams({ path }), options);

// One step of listing a tree folder: what is elsewhere first, then each
// library's pages in turn. The cursor is [library index, after].
const folderPages = (here, path) => async (cursor, signal) => {
  if (!cursor) {
    const away = await elsewhere(path, { signal }).catch(() => ({ folders: [], items: [] }));
    return {
      items: [
        ...away.folders.map((name) => ({ away: true, directory: true, name })),
        ...away.items.map((x) => ({ ...x, away: true })),
      ],
      next: here.length ? [0, ''] : null,
    };
  }
  const [i, after] = cursor,
    { root, relative } = here[i];
  const following = (more) => (more ? [i, more] : i + 1 < here.length ? [i + 1, ''] : null);
  try {
    const p = await directory(
      root,
      relative,
      { limit: PAGE, ...(after ? { after } : {}) },
      { signal },
    );
    return { items: p.items.map((item) => ({ ...item, root, relative })), next: following(p.next) };
  } catch (e) {
    if (signal.aborted) throw e;
    return { items: [{ failed: root, error: e.message }], next: following(null) };
  }
};
// Every page of one library folder.
async function allItems(root, relative) {
  let items = [],
    after = '';
  do {
    const p = await directory(root, relative, { limit: PAGE, ...(after ? { after } : {}) });
    items = items.concat(p.items);
    after = p.next;
  } while (after);
  return items;
}
// Subfolder names of a tree folder: every library's folders there, mounts below it and folders elsewhere.
async function subfolders(roots, path) {
  const names = new Map();
  await elsewhere(path).then(
    (x) => x.folders.forEach((name) => names.set(fold(name), name)),
    () => {},
  );
  await Promise.all(
    covering(roots, path).map(({ root, relative }) =>
      allItems(root, relative).then(
        (items) => items.filter((i) => i.directory).forEach((i) => names.set(fold(i.name), i.name)),
        () => {},
      ),
    ),
  );
  for (const r of roots)
    if (r.enabled && r.mount && within(path, r.mount) && fold(r.mount) !== fold(path)) {
      const name = r.mount.slice(path ? path.length + 1 : 0).split('/')[0];
      names.set(fold(name), name);
    }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

// Choose a destination folder.
function MoveDialog({ list, entries, from, close, move }) {
  const [target, setTarget] = useState(from);
  const [names, setNames] = useState(null);
  useEffect(() => {
    setNames(null);
    list(target).then(setNames, () => setNames([]));
  }, [target]);
  return (
    <Dialog
      title={'Move ' + (entries.length === 1 ? entries[0].name : entries.length + ' items')}
      close={close}
    >
      <nav aria-label="Destination folder" className="text-sm flex flex-col gap-1">
        <div className="flex flex-wrap gap-1 items-center">
          <Button
            aria-label="Parent folder"
            disabled={!target}
            onClick={() => setTarget(parentOf(target))}
          >
            ↑
          </Button>
          <strong className="break-all">{target || 'Top level'}</strong>
        </div>
        <div className="flex flex-col max-h-60 overflow-auto">
          {names === null ? (
            <span className="text-slate-400">Loading…</span>
          ) : !names.length ? (
            <span className="text-slate-400">No subfolders.</span>
          ) : (
            names.map((name) => (
              <button
                key={name}
                type="button"
                className="text-left px-1 rounded hover:bg-neutral-800"
                onClick={() => setTarget(join(target, name))}
              >
                {name}
              </button>
            ))
          )}
        </div>
      </nav>
      <p className="text-xs text-slate-400 mt-2">
        Files moved to another library are copied and verified first. Folders move only within their
        library.
      </p>
      <div className="flex gap-2 mt-2">
        <Button disabled={fold(target) === fold(from)} onClick={() => move(entries, target)}>
          Move here
        </Button>
        <Button onClick={close}>Cancel</Button>
      </div>
    </Dialog>
  );
}

function RenameDialog({ entries, close, rename }) {
  const [names, setNames] = useState(() => Object.fromEntries(entries.map((e) => [e.key, e.name])));
  const [prefix, setPrefix] = useState('');
  const changed = entries.some((e) => prefix + names[e.key] !== e.name);
  return (
    <Dialog title={'Rename ' + entries.length + ' files'} close={close}>
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          rename(entries.map((x) => ({ entry: x, name: prefix + names[x.key] })));
        }}
      >
        <Field label="Add prefix">
          <Input value={prefix} onChange={setPrefix} />
        </Field>
        {entries.map((x) => (
          <div key={x.key}>
            <Field label={x.name}>
              <Input
                required
                value={names[x.key]}
                onChange={(v) => setNames({ ...names, [x.key]: v })}
              />
            </Field>
            <p className="text-xs text-slate-400">
              → {prefix}
              {names[x.key]}
            </p>
          </div>
        ))}
        <div className="flex gap-2">
          <Button type="submit" disabled={!changed}>
            Rename
          </Button>
          <Button onClick={close}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}

function DeleteDialog({ entries, close, remove }) {
  return (
    <Dialog title="Move to trash" close={close}>
      <p>
        Move {entries.length === 1 ? entries[0].name : entries.length + ' items'} to private trash?
        Folders go with everything in them. The bytes stay on disk and can be restored from
        Activity.
      </p>
      <ul className="text-sm my-2 max-h-40 overflow-auto">
        {entries.map((e) => (
          <li key={e.key} className="break-all">
            {e.name}
            {e.directory ? '/' : ''}
          </li>
        ))}
      </ul>
      <div className="flex gap-2">
        <Button autoFocus onClick={() => remove(entries)}>
          Move to trash
        </Button>
        <Button onClick={close}>Cancel</Button>
      </div>
    </Dialog>
  );
}

function NewFolderDialog({ close, create }) {
  const [name, setName] = useState('');
  return (
    <Dialog title="New folder" close={close}>
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          create(name);
        }}
      >
        <Field label="Folder name">
          <Input autoFocus required value={name} onChange={setName} />
        </Field>
        <div className="flex gap-2">
          <Button type="submit" disabled={!name.trim()}>
            Create folder
          </Button>
          <Button onClick={close}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}

const FILTERS = [
  ['all', 'All media'],
  ['duplicates', 'Verified duplicates'],
  ['here', 'On this installation'],
  ['stored', 'Stored network copies'],
  ['network', 'Shared library'],
  ['streams', 'Streams'],
];
// Every page of a catalog search below a folder.
const searchPages = (path, q, filter) => async (offset, signal) => {
  const p = await api(
    'library?' + new URLSearchParams({ q, filter, path, offset: offset || 0, limit: PAGE }),
    { signal },
  );
  const next = (offset || 0) + PAGE;
  return { items: p.items, checking: p.checking, next: next < p.total ? next : null };
};

export function Files({ c, s }) {
  // Writability is found by each scan, so it comes from the live status.
  const live = new Map((s?.library.roots || []).map((r) => [r.id, r.writable]));
  const roots = c.roots.map((r) => ({ ...r, writable: live.get(r.id) === true }));
  const [path, open] = useFolder();
  const [query, setQuery] = useState(''),
    [filter, setFilter] = useState('all');
  const [tick, setTick] = useState(0);
  const [error, setError] = useState(''),
    [busy, setBusy] = useState('');
  const [dialog, setDialog] = useState(null);
  const [preview, setPreview] = useState(null);
  const [reveal, setReveal] = useState(null);
  const [clip, setClip] = useState(null);
  // The one folder MRR replays are saved in (PLAN.md 1.6).
  const [replays, setReplays] = useState(c.replayFolder);
  const replayHere = (folder) =>
    post('library/replay-folder', { path: folder }).then(
      (r) => setReplays(r.replayFolder),
      (e) => setError(e.message),
    );
  const here = covering(roots, path);
  const librariesKey = JSON.stringify(roots.map((r) => [r.id, r.mount, r.enabled, r.writable]));
  const [listing, reloadListing] = usePages(folderPages(here, path), [path, librariesKey]);
  const searching = !!query.trim() || filter !== 'all';
  const [found, reloadFound] = usePages(
    searching ? searchPages(path, query.trim(), filter) : async () => ({ items: [], next: null }),
    [searching, path, query.trim(), filter],
  );
  const reload = () => {
    reloadListing();
    reloadFound();
    setTick((n) => n + 1);
  };
  // The folder and the tree are listed again every 15 s while the page is open.
  useEffect(() => {
    const timer = setInterval(
      () => document.visibilityState === 'visible' && (reloadListing(), setTick((n) => n + 1)),
      15000,
    );
    return () => clearInterval(timer);
  }, [path, librariesKey]);
  useEffect(() => {
    setError('');
    setPreview(null);
    setQuery('');
    setFilter('all');
  }, [path]);
  // Each file publishes when it has arrived; the listing then shows it.
  const uploads = useUploads('/api/files', {
    reviewed: false,
    onArrived: () => setTimeout(reload, 1500),
  });
  const picker = useRef(null);

  // Folders from every library here, mounts below and folders elsewhere; then files.
  const folders = new Map();
  const addFolder = (name, extra = {}) => {
    const k = 'd:' + fold(name);
    const entry = folders.get(k) || {
      key: k,
      name,
      at: path,
      directory: true,
      holders: [],
      notes: [],
      modified: null,
    };
    if (extra.holder) entry.holders.push(extra.holder);
    if (extra.note && !entry.notes.includes(extra.note)) entry.notes.push(extra.note);
    if (extra.modified && (!entry.modified || extra.modified > entry.modified))
      entry.modified = extra.modified;
    folders.set(k, entry);
  };
  const failures = listing.items.filter((x) => x.failed);
  const local = listing.items.filter((x) => x.root);
  for (const item of local)
    if (item.directory)
      addFolder(item.name, {
        holder: { root: item.root, relative: item.relative },
        modified: item.modified,
      });
  for (const r of roots)
    if (r.enabled && r.mount && within(path, r.mount) && fold(r.mount) !== fold(path))
      addFolder(r.mount.slice(path ? path.length + 1 : 0).split('/')[0], {
        note: 'library ' + libraryLabel(r),
      });
  for (const x of listing.items) if (x.away && x.directory) addFolder(x.name);
  if (replays !== null)
    for (const f of folders.values())
      if (fold(join(path, f.name)) === fold(replays)) f.notes.push('replays');
  const several = new Set(local.map((x) => x.root.id)).size > 1;
  for (const f of folders.values())
    f.where = several ? f.holders.map((h) => libraryLabel(h.root)).join(', ') : '';
  // Uploads waiting for approval are listed above the files, not among them.
  const files = local
    .filter((i) => !i.directory && !isPendingName(i.name))
    .map((item) => ({
      key: 'f:' + item.root.id + ':' + item.name,
      name: item.name,
      at: path,
      size: item.size,
      modified: item.modified,
      root: item.root,
      relative: item.relative,
      where: libraryLabel(item.root),
    }))
    // Files on other installations or only in the cache: read-only.
    .concat(
      listing.items
        .filter((x) => x.away && !x.directory)
        .map((x) => ({
          key: 'x:' + x.name + ':' + (x.cid || x.size) + ':' + x.where,
          name: x.name,
          size: x.size,
          where: x.where,
          item: x.item,
          elsewhere: true,
        })),
    );
  const strip = (name) => (path ? name.slice(path.length + 1) : name);
  const entries = searching
    ? found.items.map((x) => ({
        key: 's:' + x.id,
        id: x.id,
        name: strip(x.name),
        path: x.name,
        size: x.size,
        found: true,
        state: x.state,
        where: x.location + (x.onlineCopies > 0 ? ' · ' + x.onlineCopies + ' copies' : ''),
        notes: x.duplicate ? ['CID ' + x.duplicate.slice(-12)] : [],
      }))
    : [...folders.values(), ...files];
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

  // Upload files from the computer into a tree folder. Each file publishes when it has arrived.
  function upload(destination, items) {
    if (!items.length) return;
    if (!backing(roots, destination))
      return setError(
        'No single writable library at ' + (destination || 'Top level') + ' to upload into',
      );
    uploads.add({ destination, folder: destination || 'Top level' }, items);
  }
  const overlay = useWindowDrop(
    path,
    (folder) => noLibrary(folder) || '',
    (folder, transfer) =>
      droppedFiles(transfer).then(
        (items) => upload(folder, items),
        (e) => setError(e.message),
      ),
  );

  // The menu for each kind of target (PLAN.md 1.4 Library item 7b).
  const menu = ({ kind, chosen, edit }) => {
    const one = chosen.length === 1 ? chosen[0] : null;
    if (kind === 'space')
      return [
        {
          id: 'folder',
          label: 'New folder',
          disabled: noLibrary(path),
          run: () => setDialog({ kind: 'folder' }),
        },
        {
          id: 'upload',
          label: 'Upload files',
          disabled: noLibrary(path),
          run: () => picker.current?.click(),
        },
        {
          id: 'stream',
          label: 'Add stream',
          disabled: noLibrary(path),
          run: () => setDialog({ kind: 'stream' }),
        },
        {
          id: 'paste',
          label: 'Paste',
          shortcut: 'Ctrl+V',
          disabled: !clip && 'Nothing cut or copied',
          run: () => {
            place(clip.items, path, clip.op === 'copy');
            setClip(null);
          },
        },
        '-',
        { id: 'duplicates', label: 'Find duplicates', run: () => setFilter('duplicates') },
        {
          id: 'rescan',
          label: 'Rescan folders',
          run: () =>
            api('rescan', { method: 'POST', body: '{}' }).catch((e) => setError(e.message)),
        },
        { id: 'refresh', label: 'Refresh', run: reload },
      ];
    if (chosen.every((e) => e.found))
      return one
        ? [
            {
              id: 'reveal',
              label: 'Open folder',
              shortcut: 'Enter',
              run: () => {
                open(parentOf(one.path));
                setReveal(one.path.split('/').pop());
              },
            },
            {
              id: 'preview',
              label: 'Preview',
              disabled: !one.id.startsWith('local:') && 'Only files here preview from search',
              run: () => setPreview(one.key),
            },
          ]
        : [];
    const locked = readOnly(chosen);
    const files = chosen.every((e) => !e.directory);
    return [
      ...(one
        ? [
            one.directory
              ? {
                  id: 'open',
                  label: 'Open',
                  shortcut: 'Enter',
                  run: () => open(join(path, one.name)),
                }
              : {
                  id: 'preview',
                  label: 'Preview',
                  shortcut: 'Enter',
                  run: () => setPreview(one.key),
                },
          ]
        : []),
      {
        id: 'rename',
        label: one ? 'Rename' : 'Rename ' + chosen.length + ' files',
        shortcut: 'F2',
        disabled:
          locked ||
          (!one &&
            !(files && new Set(chosen.map((e) => e.root.id)).size === 1) &&
            'Rename several files of one library at once'),
        run: () => (one ? edit(one) : setDialog({ kind: 'rename', items: chosen })),
      },
      {
        id: 'move',
        label: 'Move to…',
        disabled: locked,
        run: () => setDialog({ kind: 'move', items: chosen }),
      },
      {
        id: 'delete',
        label: 'Delete',
        shortcut: 'Delete',
        disabled: locked,
        run: () => setDialog({ kind: 'delete', items: chosen }),
      },
      '-',
      {
        id: 'cut',
        label: 'Cut',
        shortcut: 'Ctrl+X',
        menuOnly: true,
        disabled: locked,
        run: () => setClip({ op: 'cut', items: chosen }),
      },
      {
        id: 'copy',
        label: 'Copy',
        shortcut: 'Ctrl+C',
        menuOnly: true,
        disabled:
          !chosen.every((e) => e.elsewhere) &&
          'Only files on other installations or in the cache copy',
        run: () => setClip({ op: 'copy', items: chosen }),
      },
      {
        id: 'copy-here',
        label: 'Copy here',
        disabled: !chosen.every((e) => e.elsewhere)
          ? 'Only files on other installations or in the cache copy'
          : noLibrary(path),
        run: () => copy(chosen, path),
      },
      ...(one?.directory
        ? [
            {
              id: 'paste',
              label: 'Paste into folder',
              menuOnly: true,
              disabled: !clip && 'Nothing cut or copied',
              run: () => {
                place(clip.items, join(path, one.name), clip.op === 'copy');
                setClip(null);
              },
            },
            fold(replays ?? '\0') === fold(join(path, one.name))
              ? { id: 'replays', label: 'Stop saving replays here', run: () => replayHere(null) }
              : {
                  id: 'replays',
                  label: 'Save MRR replays here',
                  run: () => replayHere(join(path, one.name)),
                },
          ]
        : []),
    ];
  };

  const details = (chosen) => {
    const one = chosen.length === 1 ? chosen[0] : null,
      note = readOnly(chosen);
    if (!one)
      return (
        <div className="flex flex-col gap-3">
          <p>
            {chosen.length} items selected · {bytes(chosen.reduce((n, e) => n + (e.size || 0), 0))}
          </p>
          {note && <p className="text-xs text-amber-300">{note}</p>}
        </div>
      );
    const source = one.found
      ? one.id.startsWith('local:') && { id: one.id }
      : !one.directory &&
        (one.elsewhere
          ? { entry: JSON.stringify(one.item) }
          : { root: one.root.id, path: join(one.relative, one.name) });
    return (
      <div className="flex flex-col gap-3">
        <Facts
          rows={[
            ['Name', one.name.split('/').pop()],
            ['Path', one.path || join(path, one.name)],
            ['Size', !one.directory && bytes(one.size)],
            ['Modified', date(one.modified)],
            ['State', one.state],
            [
              'Where',
              one.directory && !one.holders.length
                ? 'Mount point or elsewhere'
                : one.directory
                  ? one.holders.map((h) => libraryLabel(h.root)).join(', ')
                  : one.where,
            ],
          ]}
        />
        {source &&
          (preview === one.key ? (
            <video
              className="w-full"
              controls
              autoPlay
              preload="metadata"
              aria-label={'Preview ' + one.name}
              src={'/api/library/preview?' + new URLSearchParams(source)}
            />
          ) : (
            <Button onClick={() => setPreview(one.key)}>Preview</Button>
          ))}
        {note && <p className="text-xs text-amber-300">{note}</p>}
      </div>
    );
  };

  const list = useCallback((folder) => subfolders(roots, folder), [librariesKey]);
  const status =
    busy ||
    (searching
      ? found.done
        ? found.items.length + ' found'
        : 'Searching…'
      : listing.done
        ? entries.length + ' items'
        : 'Loading…');
  return (
    <>
      <FileManager
        id="operator"
        path={path}
        open={open}
        entries={entries}
        status={status}
        reveal={reveal}
        empty={
          searching
            ? found.done
              ? 'No matching media.'
              : 'Searching…'
            : !here.length
              ? 'Nothing attached here. Add a library in Library → Libraries.'
              : listing.done
                ? 'Folder is empty.'
                : 'Loading…'
        }
        menu={menu}
        activate={(e) =>
          e.found ? (open(parentOf(e.path)), setReveal(e.path.split('/').pop())) : setPreview(e.key)
        }
        rename={rename}
        draggable={movable}
        drop={place}
        list={list}
        tick={tick}
        search={query}
        setSearch={setQuery}
        details={details}
        overlay={overlay}
        tray={<UploadTray uploads={uploads} />}
        tools={
          <>
            <select
              className="field-input py-1"
              aria-label="Show"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              {FILTERS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              aria-label="Upload files"
              onChange={(e) => {
                upload(path, pickedFiles(e.target));
                e.target.value = '';
              }}
            />
          </>
        }
        notice={
          <>
            {error && (
              <div className="w-full">
                <Fail>{error}</Fail>
              </div>
            )}
            {failures.map((x) => (
              <p key={x.failed.id} role="alert" className="w-full text-amber-300 text-sm break-all">
                {libraryLabel(x.failed)}: {x.error}
              </p>
            ))}
            {filter === 'duplicates' && found.checking > 0 && (
              <p role="status" className="w-full text-sm">
                Comparing {found.checking} files of the same size…
              </p>
            )}
            {!searching && (
              <div className="w-full">
                <PendingReview folder={path} />
              </div>
            )}
          </>
        }
      />
      {dialog?.kind === 'move' && (
        <MoveDialog
          list={list}
          entries={dialog.items}
          from={path}
          close={() => setDialog(null)}
          move={move}
        />
      )}
      {dialog?.kind === 'rename' && (
        <RenameDialog entries={dialog.items} close={() => setDialog(null)} rename={renameMany} />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteDialog entries={dialog.items} close={() => setDialog(null)} remove={remove} />
      )}
      {dialog?.kind === 'folder' && (
        <NewFolderDialog close={() => setDialog(null)} create={createFolder} />
      )}
      {dialog?.kind === 'stream' && (
        <Dialog title="Add stream" close={() => setDialog(null)}>
          <AddStream busy={!!busy} add={addStream} />
        </Dialog>
      )}
    </>
  );
}
