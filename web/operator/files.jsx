// The operator's file manager over the one library tree, filling the window:
// a folder tree, a sortable file list with multi-select, drag and drop and a
// right-click menu, pending contributions of the open folder, a details panel
// with folder settings, search below the open folder, and uploads into any
// writable folder by picking or dropping files anywhere on the page.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { isPendingName } from '../../server/storage/paths.mjs';
import { Button, Card, Check, Field, Input, Fail, api, post, bytes, libraryLabel } from '../ui.jsx';
import { FolderPath, SearchInput, Pager, AddStream, join } from '../library.jsx';
import { PendingReview } from './review.jsx';
import { useUploads, droppedFiles, pickedFiles } from '../uploads.js';
import { fold, within, parentOf, date, dropTarget as dropOnto, FolderTree, useSelection, sortEntries, FileTable, Facts, Explorer, UploadTray, useWindowDrop } from '../browser.jsx';

// The server allows writes only on libraries whose storage can be changed.
const canChange = (r) => r.writable;
const INTERNAL = 'application/x-rt2-library';
const dropTarget = (path, onDrop) => dropOnto(path, onDrop, INTERNAL);

// Libraries whose mount contains a tree folder, with the folder's path inside each.
function covering(roots, path) {
  return roots.filter((r) => r.enabled && within(r.mount || '', path))
    .map((root) => ({ root, relative: path.slice((root.mount || '').length).replace(/^\//, '') }));
}
// The one writable library new files go into: the deepest mount containing the folder.
function backing(roots, path) {
  const list = covering(roots, path);
  const depth = Math.max(-1, ...list.map(({ root }) => (root.mount || '').length));
  const writable = list.filter(({ root }) => (root.mount || '').length === depth && root.writable);
  return writable.length === 1 ? writable[0] : null;
}
const page = (root, relative, extra = {}, options) =>
  api('library/directory?' + new URLSearchParams({ root: root.id, path: relative, ...extra }), options);
// Each change needs the folder's current version; ask again before every step.
const versionOf = async (root, relative) => (await page(root, relative, { limit: 1 })).version;

// Entries and subfolders of a tree folder on other installations or only in the cache.
const elsewhere = (path, options) => api('library/elsewhere?' + new URLSearchParams({ path }), options);

// Subfolder names of a tree folder: every library's folders there, mounts below it and folders elsewhere.
async function subfolders(roots, path) {
  const names = new Map();
  await elsewhere(path).then((x) => x.folders.forEach((name) => names.set(fold(name), name)), () => {});
  await Promise.all(covering(roots, path).map(({ root, relative }) => page(root, relative, { limit: 200 })
    .then((p) => p.items.filter((i) => i.directory).forEach((i) => names.set(fold(i.name), i.name)), () => {})));
  for (const r of roots) if (r.enabled && r.mount && within(path, r.mount) && fold(r.mount) !== fold(path)) {
    const name = r.mount.slice(path ? path.length + 1 : 0).split('/')[0];
    names.set(fold(name), name);
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

// The tree over every library's folders, refreshed when the libraries change.
function LibraryTree({ roots, ...props }) {
  const list = useCallback((path) => subfolders(roots, path), [JSON.stringify(roots.map((r) => [r.id, r.mount, r.enabled]))]);
  return <FolderTree list={list} {...props} />;
}

function Dialog({ title, close, children }) {
  useEffect(() => {
    const key = (e) => e.key === 'Escape' && close();
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-2" onMouseDown={(e) => e.target === e.currentTarget && close()}>
    <div role="dialog" aria-modal="true" aria-label={title} className="w-full max-w-xl max-h-[90vh] overflow-auto">
      <Card title={title} actions={<Button aria-label="Close dialog" onClick={close}>✕</Button>}>{children}</Card>
    </div>
  </div>;
}

// Folder settings for one folder, saved in the folder itself. Unset values
// inherit from the nearest parent.
const INHERITED = [['publicList', 'Listed publicly', false], ['publicDownload', 'Public download', false]];
function FolderSettings({ path, known = [] }) {
  // A save answers with every folder's settings. They show until the status
  // agrees; a status that started before the save is older.
  const [saved, setSaved] = useState(null), [error, setError] = useState('');
  useEffect(() => { if (JSON.stringify(known) === JSON.stringify(saved)) setSaved(null); }, [JSON.stringify(known)]);
  useEffect(() => { if (!saved) return; const t = setTimeout(() => setSaved(null), 15000); return () => clearTimeout(t); }, [saved]);
  const folders = saved || known;
  const { path: _, ...own } = folders.find((f) => fold(f.path) === fold(path)) || {};
  const inherited = (key, fallback) => {
    if (!path) return fallback;
    for (let p = parentOf(path); ; p = parentOf(p)) {
      const value = folders.find((f) => fold(f.path) === fold(p))?.[key];
      if (value !== undefined) return value;
      if (!p) return fallback;
    }
  };
  const change = (patch) => {
    const settings = { ...own, ...patch };
    for (const k of Object.keys(settings)) if (settings[k] === undefined) delete settings[k];
    post('library/folder-settings', { path, settings }).then((r) => { setSaved(r.folders); setError(''); }, (e) => setError(e.message));
  };
  return <section aria-label="Folder settings" className="flex flex-col gap-2">
    <h3 className="font-semibold">Folder settings · {path || 'Library'}</h3>
    {INHERITED.map(([key, label, fallback]) => <Field key={key} label={label}>
      <select className="field-input" value={own[key] === undefined ? '' : String(own[key])}
        onChange={(e) => change({ [key]: e.target.value === '' ? undefined : e.target.value === 'true' })}>
        <option value="">Inherit ({inherited(key, fallback) ? 'yes' : 'no'})</option>
        <option value="true">Yes</option><option value="false">No</option>
      </select>
    </Field>)}
    <Field label="Accepts contributions">
      <select className="field-input" value={own.contributions || 'off'}
        onChange={(e) => change({ contributions: e.target.value === 'off' ? undefined : e.target.value })}>
        <option value="off">No</option><option value="files">Files</option><option value="folders">Files and proposed subfolders</option>
      </select>
    </Field>
    <Check label="Save MRR replays here" value={!!own.replays} onChange={(on) => change({ replays: on || undefined })} />
    {error && <Fail>{error}</Fail>}
    <p className="text-xs text-slate-400">Settings are saved in the folder, so they need a writable library that has it.</p>
  </section>;
}

// Choose a destination folder in the tree.
function MoveDialog({ roots, entries, from, close, move }) {
  const [target, setTarget] = useState(from);
  return <Dialog title={'Move ' + (entries.length === 1 ? entries[0].name : entries.length + ' items')} close={close}>
    <LibraryTree roots={roots} current={target} select={setTarget} tick={0} label="Destination folder" />
    <p className="text-sm mt-2">To: <strong>{target || 'Library'}</strong></p>
    <p className="text-xs text-slate-400">Files moved to another library are copied and verified first. Folders move only within their library.</p>
    <div className="flex gap-2 mt-2">
      <Button disabled={fold(target) === fold(from)} onClick={() => move(entries, target)}>Move here</Button>
      <Button onClick={close}>Cancel</Button>
    </div>
  </Dialog>;
}

function RenameDialog({ entries, close, rename }) {
  const [names, setNames] = useState(() => Object.fromEntries(entries.map((e) => [e.key, e.name])));
  const [prefix, setPrefix] = useState('');
  const single = entries.length === 1;
  const changed = entries.some((e) => prefix + names[e.key] !== e.name);
  return <Dialog title={single ? 'Rename' : 'Rename ' + entries.length + ' files'} close={close}>
    <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); rename(entries.map((x) => ({ entry: x, name: prefix + names[x.key] }))); }}>
      {!single && <Field label="Add prefix"><Input value={prefix} onChange={setPrefix} /></Field>}
      {entries.map((x) => <div key={x.key}>
        <Field label={single ? 'New name' : x.name}><Input required autoFocus={single} value={names[x.key]}
          onChange={(v) => setNames({ ...names, [x.key]: v })} /></Field>
        {!single && <p className="text-xs text-slate-400">→ {prefix}{names[x.key]}</p>}
      </div>)}
      <div className="flex gap-2"><Button type="submit" disabled={!changed}>Rename</Button><Button onClick={close}>Cancel</Button></div>
    </form>
  </Dialog>;
}

function DeleteDialog({ entries, close, remove }) {
  return <Dialog title="Move to trash" close={close}>
    <p>Move {entries.length === 1 ? entries[0].name : entries.length + ' items'} to private trash? Folders go with everything in them.
      The bytes stay on disk and can be restored from Activity.</p>
    <ul className="text-sm my-2 max-h-40 overflow-auto">{entries.map((e) => <li key={e.key} className="break-all">{e.name}{e.directory ? '/' : ''}</li>)}</ul>
    <div className="flex gap-2"><Button onClick={() => remove(entries)}>Move to trash</Button><Button onClick={close}>Cancel</Button></div>
  </Dialog>;
}

function NewFolderDialog({ close, create }) {
  const [name, setName] = useState('');
  return <Dialog title="New folder" close={close}>
    <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); create(name); }}>
      <Field label="Folder name"><Input autoFocus required value={name} onChange={setName} /></Field>
      <div className="flex gap-2"><Button type="submit" disabled={!name.trim()}>Create folder</Button><Button onClick={close}>Cancel</Button></div>
    </form>
  </Dialog>;
}

function ContextMenu({ menu, close }) {
  useEffect(() => {
    const away = () => close();
    window.addEventListener('click', away);
    window.addEventListener('keydown', away);
    return () => { window.removeEventListener('click', away); window.removeEventListener('keydown', away); };
  }, []);
  return <ul role="menu" className="fixed z-40 min-w-40 rounded border border-neutral-600 bg-neutral-900 py-1 text-sm shadow-lg"
    style={{ left: Math.min(menu.x, window.innerWidth - 220), top: Math.min(menu.y, window.innerHeight - 30 * menu.items.length - 40) }}>
    {menu.items.map(([label, run, enabled]) => <li key={label}><button type="button" role="menuitem" disabled={!enabled}
      className="w-full text-left px-3 py-1 hover:bg-neutral-700 disabled:opacity-40 disabled:hover:bg-transparent"
      onClick={() => { close(); run(); }}>{label}</button></li>)}
    {menu.note && <li className="px-3 py-1 text-xs text-slate-400 max-w-56">{menu.note}</li>}
  </ul>;
}

const FILTERS = [['all', 'All media'], ['duplicates', 'Verified duplicates'], ['here', 'On this installation'],
  ['stored', 'Stored network copies'], ['network', 'Shared library'], ['streams', 'Streams']];

// Catalog search below the open folder; each result opens its folder.
function SearchResults({ path, query, filter, open, setError }) {
  const [offset, setOffset] = useState(0);
  const [sort, setSort] = useState('auto');
  const [data, setData] = useState(null);
  const [preview, setPreview] = useState(null);
  useEffect(() => setOffset(0), [path, query, filter, sort]);
  useEffect(() => {
    let live = true;
    const load = () => api('library?' + new URLSearchParams({ q: query, filter, offset, sort, path }))
      .then((x) => live && setData(x), (e) => live && setError(e.message));
    const timer = setTimeout(load, 200), poll = setInterval(load, 5000);
    return () => { live = false; clearTimeout(timer); clearInterval(poll); };
  }, [path, query, filter, offset, sort]);
  const strip = (name) => path ? name.slice(path.length + 1) : name;
  return <div className="flex flex-col gap-2">
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span role="status">{data ? data.total + ' found' : 'Searching…'}{path ? ' in ' + path : ''}</span>
      <select className="field-input" aria-label="Sort results" value={sort} onChange={(e) => setSort(e.target.value)}>
        <option value="auto">Best match</option><option value="name">Name A–Z</option><option value="size">Largest first</option>
      </select>
    </div>
    {filter === 'duplicates' && data?.scan && <p role="status" className="text-sm">
      Duplicate scan {data.scan.state} · {data.scan.checked} of {data.scan.total} equal-size candidates checked · {data.scan.skipped} skipped
      {data.scan.error && ' · ' + data.scan.error}</p>}
    <table className="w-full text-sm">
      <thead><tr className="text-left text-slate-400"><th>Name</th><th>Size</th><th>Location</th><th>State</th><th /></tr></thead>
      <tbody>{data?.items.map((x) => <React.Fragment key={x.id}>
        <tr className="border-t border-neutral-800 align-top" onDoubleClick={() => open(parentOf(x.name), x.name)}>
          <td className="break-all py-1">{strip(x.name)}
            {x.duplicate && <span className="text-xs text-slate-400" title={x.duplicate}> · SHA-256 {x.duplicate.slice(0, 12)}</span>}</td>
          <td className="whitespace-nowrap">{bytes(x.size)}</td>
          <td>{x.location}{x.onlineCopies > 0 ? ' · ' + x.onlineCopies + ' copies' : ''}</td>
          <td className="text-green-300">{x.state}</td>
          <td className="whitespace-nowrap">
            {x.id.startsWith('local:') && <Button aria-label={'Preview ' + x.name} onClick={() => setPreview(preview === x.id ? null : x.id)}>Preview</Button>}
            <Button aria-label={'Open folder of ' + x.name} onClick={() => open(parentOf(x.name), x.name)}>Open folder</Button>
          </td>
        </tr>
        {preview === x.id && <tr><td colSpan={5}><video className="w-full max-h-80" controls autoPlay preload="metadata"
          aria-label={'Preview ' + x.name} src={'/api/library/preview?id=' + encodeURIComponent(x.id)} /></td></tr>}
      </React.Fragment>)}</tbody>
    </table>
    {data?.total === 0 && <p className="text-sm text-slate-400">No matching media.</p>}
    <Pager offset={offset} pageSize={100} total={data?.total || 0} setOffset={setOffset} />
  </div>;
}

export function FileManager({ c, s }) {
  // Writability is found by each scan, so it comes from the live status.
  const live = new Map((s?.library.roots || []).map((r) => [r.id, r.writable]));
  const roots = c.roots.map((r) => ({ ...r, writable: live.get(r.id) === true }));
  const [path, setPath] = useState('');
  const [listings, setListings] = useState({});
  const [away, setAway] = useState({ folders: [], items: [] });
  const [tick, setTick] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [sort, setSort] = useState({ key: 'name', dir: 1 });
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [menu, setMenu] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [preview, setPreview] = useState(false);
  const [pendingFocus, setPendingFocus] = useState(null);
  const [settings, setSettings] = useState(false);
  // Each file publishes when it has arrived; the listing then shows it.
  const uploads = useUploads('/api/files', { reviewed: false, onArrived: () => setTimeout(reload, 1500) });
  const dragging = useRef(null);
  const picker = useRef(null);
  const here = covering(roots, path);
  const key = JSON.stringify(here.map(({ root, relative }) => [root.id, relative]));

  // List the folder again after each change and every 10 s, keeping what is
  // shown until the new page arrives. A library paged further is left alone.
  const shown = useRef({});
  shown.current = listings;
  useEffect(() => { setListings({}); setAway({ folders: [], items: [] }); }, [key, path]);
  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      for (const { root, relative } of here) if (!shown.current[root.id]?.extended)
        page(root, relative, { limit: 200 }, { signal: controller.signal })
          .then((p) => setListings((x) => ({ ...x, [root.id]: p })))
          .catch((e) => !controller.signal.aborted && setListings((x) => ({ ...x, [root.id]: { error: e.message, items: [] } })));
      elsewhere(path, { signal: controller.signal }).then(setAway, () => {});
    };
    load();
    const timer = setInterval(load, 10000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [key, path, tick]);

  const open = (next, focus = null) => {
    setPath(next); selection.clear(); setError(''); setPreview(false); setQuery(''); setFilter('all'); setSettings(false);
    setPendingFocus(focus);
  };
  const reload = () => setTick((n) => n + 1);
  async function run(label, work) {
    setBusy(label); setError('');
    try { return await work(); } catch (e) { setError(e.message); } finally {
      setBusy('');
      setListings((x) => Object.fromEntries(Object.entries(x).map(([id, l]) => [id, { ...l, extended: false }])));
      reload();
    }
  }
  const more = async (root, relative) => {
    const p = listings[root.id];
    try {
      const next = await page(root, relative, { after: p.next, version: p.version, limit: 200 });
      setListings((x) => ({ ...x, [root.id]: { ...next, items: [...p.items, ...next.items], extended: true } }));
    } catch (e) { setError(e.message); }
  };

  // Folders from every library here, mounts below and folders proposed by pending uploads; then files.
  const folderMap = new Map();
  const addFolder = (name, extra = {}) => {
    const k = 'd:' + fold(name);
    const entry = folderMap.get(k) || { key: k, name, directory: true, holders: [], notes: new Set(), modified: null };
    if (extra.holder) entry.holders.push(extra.holder);
    if (extra.note) entry.notes.add(extra.note);
    if (extra.modified && (!entry.modified || extra.modified > entry.modified)) entry.modified = extra.modified;
    folderMap.set(k, entry);
  };
  for (const { root, relative } of here) for (const item of listings[root.id]?.items || [])
    if (item.directory) addFolder(item.name, { holder: { root, relative }, modified: item.modified });
  for (const r of roots) if (r.enabled && r.mount && within(path, r.mount) && fold(r.mount) !== fold(path))
    addFolder(r.mount.slice(path ? path.length + 1 : 0).split('/')[0], { note: 'library ' + libraryLabel(r) });
  for (const name of away.folders) addFolder(name);
  const several = here.filter(({ root }) => listings[root.id] && !listings[root.id].error).length > 1;
  // Uploads waiting for approval are listed above the files, not among them.
  const files = here.flatMap(({ root, relative }) => (listings[root.id]?.items || []).filter((i) => !i.directory && !isPendingName(i.name))
    .map((item) => ({ key: 'f:' + root.id + ':' + item.name, name: item.name, size: item.size, modified: item.modified, root, relative })))
    // Files on other installations or only in the cache: read-only.
    .concat(away.items.map((x) => ({ key: 'x:' + x.name + ':' + (x.cid || x.size) + ':' + x.where, name: x.name, size: x.size,
      where: x.where, item: x.item, elsewhere: true })));
  const where = (e) => e.elsewhere ? e.where : e.directory ? (several ? e.holders.map((h) => libraryLabel(h.root)).join(', ') : '') : libraryLabel(e.root);
  const value = (e) => sort.key === 'size' ? e.size ?? -1 : sort.key === 'modified' ? e.modified || ''
    : sort.key === 'library' ? where(e) : e.name.toLowerCase();
  const entries = sortEntries([...folderMap.values(), ...files], sort, value);
  const selection = useSelection(entries);
  const { selected, chosen } = selection;
  const target = backing(roots, path);
  const listed = here.some(({ root }) => listings[root.id] && !listings[root.id].error);
  const loading = here.some(({ root }) => !listings[root.id]);

  useEffect(() => {
    if (!pendingFocus) return;
    const name = pendingFocus.slice(pendingFocus.lastIndexOf('/') + 1);
    const match = files.find((f) => fold(f.name) === fold(name));
    if (match) { selection.only(match.key); setPendingFocus(null); }
  }, [listings]);

  // What can be done with the selection.
  const movable = (e) => e.elsewhere ? false : e.directory ? e.holders.length === 1 && canChange(e.holders[0].root) : canChange(e.root);
  const one = chosen.length === 1 ? chosen[0] : null;
  const can = {
    open: one?.directory,
    preview: one && !one.directory,
    rename: chosen.length > 0 && chosen.every(movable) && (chosen.length === 1 || (chosen.every((e) => !e.directory) && new Set(chosen.map((e) => e.root.id)).size === 1)),
    move: chosen.length > 0 && chosen.every(movable),
    remove: chosen.length > 0 && chosen.every(movable),
    copy: chosen.length > 0 && chosen.every((e) => e.elsewhere) && !!backing(roots, path),
  };
  const sourceOf = (e) => e.directory ? { root: e.holders[0].root, relative: e.holders[0].relative } : { root: e.root, relative: e.relative };

  const activate = (entry) => entry.directory ? open(join(path, entry.name)) : (selection.only(entry.key), setPreview(true));

  async function move(list, destination) {
    setDialog(null);
    await run('Moving', async () => {
      const failures = [];
      for (const e of list) {
        const { root, relative } = sourceOf(e);
        const goal = backing(roots, destination);
        try {
          if (!goal) throw Error('No single writable library at ' + (destination || 'Library'));
          if (e.directory && goal.root.id !== root.id) throw Error('Folders move within their library');
          if (within(join(path, e.name), destination) && e.directory) throw Error('Choose a folder outside ' + e.name);
          await post('library/operations', { root: root.id, version: await versionOf(root, relative), action: 'move',
            source: join(relative, e.name), destination: join(goal.relative, e.name),
            ...(goal.root.id !== root.id ? { targetRoot: goal.root.id } : {}) });
        } catch (error) { failures.push(e.name + ': ' + error.message); }
      }
      selection.clear();
      if (failures.length) throw Error(failures.join(' · '));
    });
  }
  // Files from another installation or the cache copy into a library here, in the background.
  async function copy(list, destination) {
    await run('Copying', async () => {
      const goal = backing(roots, destination), failures = [];
      for (const e of list) {
        try {
          if (!goal) throw Error('No single writable library at ' + (destination || 'Library'));
          await post('library/operations', { action: 'copy', root: goal.root.id, entry: e.item, destination: join(goal.relative, e.name) });
        } catch (error) { failures.push(e.name + ': ' + error.message); }
      }
      selection.clear();
      if (failures.length) throw Error(failures.join(' · '));
    });
  }
  async function remove(list) {
    setDialog(null);
    await run('Deleting', async () => {
      const failures = [];
      for (const e of list) {
        const { root, relative } = sourceOf(e);
        const source = join(relative, e.name);
        try { await post('library/operations', { root: root.id, version: await versionOf(root, relative), action: 'trash', source, confirmation: source }); }
        catch (error) { failures.push(e.name + ': ' + error.message); }
      }
      selection.clear();
      if (failures.length) throw Error(failures.join(' · '));
    });
  }
  async function rename(changes) {
    setDialog(null);
    await run('Renaming', async () => {
      const todo = changes.filter(({ entry, name }) => name !== entry.name);
      if (!todo.length) return;
      const [{ entry }] = todo;
      const { root, relative } = sourceOf(entry);
      if (entry.directory) {
        await post('library/operations', { root: root.id, version: await versionOf(root, relative), action: 'move',
          source: join(relative, entry.name), destination: join(relative, todo[0].name) });
      } else if (todo.length === 1) {
        await post('library/rename', { root: root.id, path: relative, name: entry.name, newName: todo[0].name, version: await versionOf(root, relative) });
      } else {
        const result = await post('library/rename-batch', { root: root.id, path: relative, version: await versionOf(root, relative),
          entries: todo.map(({ entry: e, name }) => ({ name: e.name, newName: name })) });
        const failed = result.results.filter((x) => !x.ok);
        if (failed.length) throw Error(failed.map((x) => x.name + ': ' + x.error).join(' · '));
      }
      selection.clear();
    });
  }
  async function createFolder(name) {
    setDialog(null);
    await run('Creating folder', async () => {
      await post('library/directory', { root: target.root.id, path: target.relative, name, version: await versionOf(target.root, target.relative) });
    });
  }
  async function addStream(url, name) {
    return run('Adding stream', async () => {
      await post('library/stream', { root: target.root.id, path: target.relative, url, name });
      setDialog(null);
      return true;
    }).then((ok) => ok === true);
  }

  // Upload files from the computer into a tree folder. Each file publishes when it has arrived.
  function upload(destination, items) {
    if (!items.length) return;
    if (!backing(roots, destination)) return setError('No single writable library at ' + (destination || 'Library') + ' to upload into');
    uploads.add({ destination, folder: destination || 'Library' }, items);
  }
  // Files from the computer dropped anywhere upload into the folder under the pointer.
  const overlay = useWindowDrop(path, (folder) => backing(roots, folder) ? ''
    : 'No single writable library at ' + (folder || 'Library'),
  (folder, transfer) => droppedFiles(transfer).then((items) => upload(folder, items), (e) => setError(e.message)));
  // Library items dropped onto a folder move there; files from elsewhere copy there.
  const drop = (destination) => {
    const list = dragging.current;
    dragging.current = null;
    if (list?.every((e) => e.elsewhere)) copy(list, destination);
    else if (list && list.every((e) => fold(join(path, e.name)) !== fold(destination)) && fold(destination) !== fold(path)) move(list, destination);
  };

  const actions = [
    one?.directory ? ['Open', () => open(join(path, one.name)), true] : ['Preview', () => setPreview(true), !!can.preview],
    [chosen.length > 1 ? 'Rename ' + chosen.length + ' files' : 'Rename', () => setDialog('rename'), can.rename],
    ['Move to…', () => setDialog('move'), can.move],
    ['Delete', () => setDialog('delete'), can.remove],
    ['Copy here', () => copy(chosen, path), can.copy],
  ];
  const folderActions = [
    ['New folder', () => setDialog('folder'), !!target],
    ['Upload files', () => picker.current?.click(), !!target],
    ['Add stream', () => setDialog('stream'), !!target],
    ['Refresh', reload, true],
  ];
  // Why changes are unavailable, when they are.
  const readOnly = (list) => !list.length || list.every(movable) ? ''
    : list.some((e) => e.elsewhere) ? 'On another installation or in the cache: copy it here to change it.'
    : list.some((e) => e.directory && e.holders.length !== 1) ? 'Read-only: this folder is in several libraries or is a mount point.'
    : 'Read-only: see the library in Library → Libraries for why.';
  const note = chosen.length ? readOnly(chosen) : !target && here.length
    ? 'No single writable library here.' : '';
  const contextMenu = (e, entry) => {
    e.preventDefault();
    if (entry && !selected.has(entry.key)) selection.only(entry.key);
    setMenu({ x: e.clientX, y: e.clientY, entry: !!entry });
  };
  // The menu is built when shown, from the selection it applies to.
  const menuItems = menu ? (menu.entry ? actions : folderActions) : [];
  const menuNote = menu ? (menu.entry ? readOnly(chosen) : !target ? note : '') : '';
  const searching = !!query.trim() || filter !== 'all';
  const scan = async () => {
    try { await post('library/duplicates', {}); setFilter('duplicates'); } catch (e) { setError(e.message); }
  };

  const columns = [
    ['name', 'Name', (e) => <>{e.name}{[...(e.notes || [])].map((n) => <span key={n} className="text-xs text-slate-400"> · {n}</span>)}</>],
    ['size', 'Size', (e) => e.directory ? '' : bytes(e.size)],
    ['modified', 'Modified', (e) => date(e.modified)],
    ['library', 'Where', (e) => <span className="text-xs text-slate-400">{where(e)}</span>],
  ];
  const rowProps = (e) => ({
    onContextMenu: (ev) => { ev.stopPropagation(); contextMenu(ev, e); },
    draggable: movable(e) || !!e.elsewhere,
    onDragStart: (ev) => {
      const list = selected.has(e.key) ? chosen : [e];
      if (!selected.has(e.key)) selection.only(e.key);
      dragging.current = list;
      ev.dataTransfer.setData(INTERNAL, list.map((x) => x.name).join('\n'));
      ev.dataTransfer.effectAllowed = 'move';
    },
    onDragEnd: () => { dragging.current = null; },
    ...(e.directory ? dropTarget(join(path, e.name), drop) : {}),
  });

  const details = (chosen.length > 0 || settings) && <div className="flex flex-col gap-3">
    {chosen.length > 1 ? <p>{chosen.length} items selected · {bytes(chosen.reduce((n, e) => n + (e.size || 0), 0))}</p>
      : one ? <Facts rows={[['Name', one.name], ['Path', join(path, one.name)], ['Size', !one.directory && bytes(one.size)],
        ['Modified', date(one.modified)], ['Where', one.directory && !one.holders.length ? 'Mount point or elsewhere' : one.directory ? one.holders.map((h) => libraryLabel(h.root)).join(', ') : where(one)]]} />
      : <p className="font-semibold break-all">{path || 'Library'}</p>}
    {one && !one.directory && (preview
      ? <video className="w-full" controls autoPlay preload="metadata" aria-label={'Preview ' + one.name}
        src={'/api/library/preview?' + new URLSearchParams(one.elsewhere ? { entry: JSON.stringify(one.item) } : { root: one.root.id, path: join(one.relative, one.name) })} />
      : <Button onClick={() => setPreview(true)}>Preview</Button>)}
    {note && <p className="text-xs text-amber-300">{note}</p>}
    {(!chosen.length || one?.directory) && <FolderSettings key={one?.directory ? join(path, one.name) : path} path={one?.directory ? join(path, one.name) : path}
      known={s?.library.folders} />}
  </div>;
  const toolbar = <>
    <Button aria-label="Up one folder" disabled={!path} onClick={() => open(parentOf(path))}>↑</Button>
    <div className="min-w-0 mr-auto"><FolderPath path={path} open={open} /></div>
    <div className="w-full sm:w-64"><SearchInput value={query} onChange={setQuery} placeholder={'Search ' + (path || 'the library')} /></div>
    <select className="field-input py-1" aria-label="Show" value={filter} onChange={(e) => setFilter(e.target.value)}>
      {FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
    <div role="group" aria-label="File actions" className="w-full flex flex-wrap items-center gap-1">
      {folderActions.map(([label, f, enabled]) => <Button key={label} disabled={!enabled || !!busy} onClick={f}>{label}</Button>)}
      <span className="mx-1 h-5 border-l border-neutral-600" />
      {[['Rename', can.rename], ['Move to…', can.move], ['Delete', can.remove]].map(([label, ok]) =>
        <Button key={label} disabled={!ok || !!busy} onClick={() => setDialog({ Rename: 'rename', 'Move to…': 'move', Delete: 'delete' }[label])}>{label}</Button>)}
      <Button disabled={!can.copy || !!busy} onClick={() => copy(chosen, path)}>Copy here</Button>
      <span className="mx-1 h-5 border-l border-neutral-600" />
      <Button aria-pressed={settings} onClick={() => { selection.clear(); setSettings(!settings); }}>Folder settings</Button>
      <Button onClick={scan}>Find duplicates</Button>
      <Button onClick={() => api('rescan', { method: 'POST', body: '{}' }).catch((e) => setError(e.message))}>Rescan folders</Button>
      <span className="ml-auto text-sm text-slate-400" role="status">{busy || (searching ? '' : loading ? 'Loading…' : entries.length + ' items')}</span>
    </div>
    <input ref={picker} type="file" multiple hidden aria-label="Upload files" onChange={(e) => {
      upload(path, pickedFiles(e.target));
      e.target.value = '';
    }} />
    {error && <div className="w-full"><Fail>{error}</Fail></div>}
    {here.filter(({ root }) => listings[root.id]?.error && (fold(root.mount || '') === fold(path) || !listed)).map(({ root }) =>
      <p key={root.id} role="alert" className="w-full text-amber-300 text-sm break-all">{libraryLabel(root)}: {listings[root.id].error}</p>)}
  </>;

  return <>
    <Explorer toolbar={toolbar} overlay={overlay} tray={<UploadTray uploads={uploads} />}
      details={details} close={() => { selection.clear(); setSettings(false); }}
      tree={<LibraryTree roots={roots} current={path} select={open} drop={(p) => dropTarget(p, drop)} tick={tick} />}
      list={searching ? <div className="p-2"><SearchResults path={path} query={query.trim()} filter={filter} open={open} setError={setError} /></div> : <>
        <PendingReview folder={path} />
        <FileTable entries={entries} columns={columns} sort={sort} setSort={setSort} selection={{ ...selection, click: (ev, e) => { selection.click(ev, e); setPreview(false); setSettings(false); } }}
          activate={activate} rowProps={rowProps} folder={(e) => join(path, e.name)} background={{ onContextMenu: (e) => contextMenu(e, null) }}>
          {here.filter(({ root }) => listings[root.id]?.next).map(({ root, relative }) =>
            <Button key={root.id} disabled={!!busy} onClick={() => more(root, relative)}>More from {libraryLabel(root)}</Button>)}
          {!here.length && !entries.length && <p className="text-sm p-2">Nothing attached here. Add a library in Library → Libraries.</p>}
          {here.length > 0 && !entries.length && <p className="text-sm p-2 text-slate-400">{loading ? 'Loading…' : 'Folder is empty.'}</p>}
        </FileTable>
      </>} />

    {menu && <ContextMenu menu={{ ...menu, items: menuItems, note: menuNote }} close={() => setMenu(null)} />}
    {dialog === 'move' && <MoveDialog roots={roots} entries={chosen} from={path} close={() => setDialog(null)} move={move} />}
    {dialog === 'rename' && <RenameDialog entries={chosen} close={() => setDialog(null)} rename={rename} />}
    {dialog === 'delete' && <DeleteDialog entries={chosen} close={() => setDialog(null)} remove={remove} />}
    {dialog === 'folder' && <NewFolderDialog close={() => setDialog(null)} create={createFolder} />}
    {dialog === 'stream' && <Dialog title="Add stream" close={() => setDialog(null)}><AddStream busy={!!busy} add={addStream} /></Dialog>}
  </>;
}
