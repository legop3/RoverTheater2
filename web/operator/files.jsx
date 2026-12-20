// The operator's file manager over the one library tree: a folder tree, a
// sortable file list with multi-select, drag and drop and a right-click menu,
// a details panel with folder settings and pending contributions, search
// below the open folder, and uploads into any writable folder.
import React, { useEffect, useRef, useState } from 'react';
import { supportsLibraryWrites } from '../../server/storage/paths.mjs';
import { Button, Card, Check, Field, Input, api, post, bytes, libraryLabel } from '../ui.jsx';
import { FolderPath, SearchInput, Pager, AddStream, join } from '../library.jsx';
import { PendingReview } from './review.jsx';
import { sendBatch, droppedFiles, newToken } from '../uploader.js';

const fold = (v) => v.normalize('NFC').toLowerCase();
const within = (folder, path) => !folder || fold(path) === fold(folder) || fold(path).startsWith(fold(folder) + '/');
const parentOf = (p) => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
const canChange = (r) => r.writable && supportsLibraryWrites(r);
const date = (iso) => iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
const INTERNAL = 'application/x-rt2-library';
const Icon = ({ folder }) => <svg aria-hidden="true" viewBox="0 0 16 16" className={'inline w-4 h-4 mr-1 align-[-2px] ' + (folder ? 'text-amber-300' : 'text-slate-400')} fill="currentColor">
  {folder ? <path d="M1 3.5A1.5 1.5 0 0 1 2.5 2h3.6l1.5 1.5h5.9A1.5 1.5 0 0 1 15 5v7.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 12.5z" />
    : <path d="M3 1.5A1.5 1.5 0 0 1 4.5 0h5L14 4.5v10A1.5 1.5 0 0 1 12.5 16h-8A1.5 1.5 0 0 1 3 14.5zM9 1v4h4z" />}
</svg>;

// Libraries whose mount contains a tree folder, with the folder's path inside each.
function covering(roots, path) {
  return roots.filter((r) => r.enabled && within(r.mount || '', path))
    .map((root) => ({ root, relative: path.slice((root.mount || '').length).replace(/^\//, '') }));
}
// The one writable library new files go into: the deepest mount containing the folder.
function backing(roots, path) {
  const list = covering(roots, path);
  const depth = Math.max(-1, ...list.map(({ root }) => (root.mount || '').length));
  const writable = list.filter(({ root }) => (root.mount || '').length === depth && root.writable && supportsLibraryWrites(root));
  return writable.length === 1 ? writable[0] : null;
}
const page = (root, relative, extra = {}, options) =>
  api('library/directory?' + new URLSearchParams({ root: root.id, path: relative, ...extra }), options);
// Each change needs the folder's current version; ask again before every step.
const versionOf = async (root, relative) => (await page(root, relative, { limit: 1 })).version;

// Subfolder names of a tree folder: every library's folders there and mounts below it.
async function subfolders(roots, path) {
  const names = new Map();
  await Promise.all(covering(roots, path).map(({ root, relative }) => page(root, relative, { limit: 200 })
    .then((p) => p.items.filter((i) => i.directory).forEach((i) => names.set(fold(i.name), i.name)), () => {})));
  for (const r of roots) if (r.enabled && r.mount && within(path, r.mount) && fold(r.mount) !== fold(path)) {
    const name = r.mount.slice(path ? path.length + 1 : 0).split('/')[0];
    names.set(fold(name), name);
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

// A drop target for moving library items and uploading files from the computer.
function dropTarget(path, onDrop) {
  return {
    onDragOver: (e) => { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = e.dataTransfer.types.includes(INTERNAL) ? 'move' : 'copy'; },
    onDrop: (e) => { e.preventDefault(); e.stopPropagation(); onDrop(path, e.dataTransfer); },
  };
}

function TreeNode({ roots, path, name, depth, current, select, drop, tick }) {
  const [open, setOpen] = useState(depth === 0 || within(path, current));
  const [children, setChildren] = useState(null);
  useEffect(() => { if (open || within(path, current)) setOpen(true); }, [current]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    subfolders(roots, path).then((names) => live && setChildren(names));
    return () => { live = false; };
  }, [open, tick, JSON.stringify(roots.map((r) => [r.id, r.mount, r.enabled]))]);
  const active = fold(path) === fold(current);
  return <li>
    <div className={'flex items-center gap-1 rounded px-1 ' + (active ? 'bg-sky-900/60' : 'hover:bg-neutral-800')}
      style={{ paddingLeft: depth * 12 }} {...(drop ? dropTarget(path, drop) : {})}>
      <button type="button" aria-label={(open ? 'Collapse ' : 'Expand ') + (name || 'Library')} className="w-4 text-slate-400"
        onClick={() => setOpen(!open)}>{open ? '▾' : '▸'}</button>
      <button type="button" className="flex-1 text-left truncate py-0.5" aria-current={active ? 'true' : undefined}
        onClick={() => select(path)}>{name || 'Library'}</button>
    </div>
    {open && children && <ul>{children.map((child) => <TreeNode key={child} roots={roots} path={join(path, child)} name={child}
      depth={depth + 1} current={current} select={select} drop={drop} tick={tick} />)}</ul>}
  </li>;
}

export function FolderTree({ roots, current, select, drop, tick, label = 'Folders' }) {
  return <nav aria-label={label} className="text-sm max-h-[70vh] overflow-auto">
    <ul><TreeNode roots={roots} path="" name="" depth={0} current={current} select={select} drop={drop} tick={tick} /></ul>
  </nav>;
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

// Folder settings for one folder. Unset values inherit from the nearest parent.
const INHERITED = [['shared', 'Shared with peers', true], ['publicList', 'Listed publicly', false], ['publicDownload', 'Public download', false]];
function FolderSettings({ path, folders, edit }) {
  const own = folders.find((f) => fold(f.path) === fold(path)) || { path };
  const inherited = (key, fallback) => {
    if (!path) return fallback;
    for (let p = parentOf(path); ; p = parentOf(p)) {
      const value = folders.find((f) => fold(f.path) === fold(p))?.[key];
      if (value !== undefined) return value;
      if (!p) return fallback;
    }
  };
  // Only one folder receives replays; an entry with nothing set is dropped.
  const change = (patch) => {
    const next = { ...own, ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    const rest = folders.filter((f) => fold(f.path) !== fold(path)).map(({ replays, ...f }) => patch.replays ? f : { ...f, ...(replays ? { replays } : {}) });
    edit([...rest, ...(Object.keys(next).length > 1 ? [next] : [])]);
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
    <p className="text-xs text-slate-400">Contributions and replays need exactly one writable library at or above this folder. Save changes to apply.</p>
  </section>;
}

// Choose a destination folder in the tree.
function MoveDialog({ roots, entries, from, close, move }) {
  const [target, setTarget] = useState(from);
  return <Dialog title={'Move ' + (entries.length === 1 ? entries[0].name : entries.length + ' items')} close={close}>
    <FolderTree roots={roots} current={target} select={setTarget} tick={0} label="Destination folder" />
    <p className="text-sm mt-2">To: <strong>{target || 'Library'}</strong></p>
    <p className="text-xs text-slate-400">A file moved to another library is copied, verified, then its original goes to trash. Folders move within their library.</p>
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

const SORTS = [['name', 'Name'], ['size', 'Size'], ['modified', 'Modified'], ['library', 'Library']];
const FILTERS = [['all', 'All media'], ['duplicates', 'Verified duplicates'], ['here', 'On this installation'],
  ['stored', 'Stored network copies'], ['network', 'Shared library'], ['streams', 'Streams'], ['offline', 'Unavailable / approval needed']];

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
          <td className={x.available ? 'text-green-300' : 'text-amber-300'}>{x.state}</td>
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

export function FileManager({ c, set }) {
  const roots = c.roots;
  const [path, setPath] = useState('');
  const [listings, setListings] = useState({});
  const [tick, setTick] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [selected, setSelected] = useState(new Set());
  const [anchor, setAnchor] = useState(null);
  const [sort, setSort] = useState({ key: 'name', dir: 1 });
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [menu, setMenu] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [preview, setPreview] = useState(false);
  const [uploads, setUploads] = useState([]);
  const [pendingFocus, setPendingFocus] = useState(null);
  const dragging = useRef(null);
  const picker = useRef(null);
  const here = covering(roots, path);
  const key = JSON.stringify(here.map(({ root, relative }) => [root.id, relative]));

  // List the folder again after each change and every 10 s, keeping what is
  // shown until the new page arrives. A library paged further is left alone.
  const shown = useRef({});
  shown.current = listings;
  useEffect(() => setListings({}), [key]);
  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      for (const { root, relative } of here) if (!shown.current[root.id]?.extended)
        page(root, relative, { limit: 200 }, { signal: controller.signal })
          .then((p) => setListings((x) => ({ ...x, [root.id]: p })))
          .catch((e) => !controller.signal.aborted && setListings((x) => ({ ...x, [root.id]: { error: e.message, items: [] } })));
    };
    load();
    const timer = setInterval(load, 10000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [key, tick]);

  const open = (next, focus = null) => {
    setPath(next); setSelected(new Set()); setAnchor(null); setError(''); setPreview(false); setQuery(''); setFilter('all');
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
  const several = here.filter(({ root }) => listings[root.id] && !listings[root.id].error).length > 1;
  const files = here.flatMap(({ root, relative }) => (listings[root.id]?.items || []).filter((i) => !i.directory)
    .map((item) => ({ key: 'f:' + root.id + ':' + item.name, name: item.name, size: item.size, modified: item.modified, root, relative })));
  const value = (e) => sort.key === 'size' ? e.size ?? -1 : sort.key === 'modified' ? e.modified || ''
    : sort.key === 'library' ? (e.root ? libraryLabel(e.root) : '') : e.name.toLowerCase();
  const compare = (a, b) => (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : a.name.localeCompare(b.name)) * sort.dir;
  const entries = [...[...folderMap.values()].sort(compare), ...files.sort(compare)];
  const chosen = entries.filter((e) => selected.has(e.key));
  const target = backing(roots, path);
  const listed = here.some(({ root }) => listings[root.id] && !listings[root.id].error);

  useEffect(() => {
    if (!pendingFocus) return;
    const name = pendingFocus.slice(pendingFocus.lastIndexOf('/') + 1);
    const match = files.find((f) => fold(f.name) === fold(name));
    if (match) { setSelected(new Set([match.key])); setAnchor(match.key); setPendingFocus(null); }
  }, [listings]);

  // What can be done with the selection.
  const movable = (e) => e.directory ? e.holders.length === 1 && canChange(e.holders[0].root) : canChange(e.root);
  const one = chosen.length === 1 ? chosen[0] : null;
  const can = {
    open: one?.directory,
    preview: one && !one.directory,
    rename: chosen.length > 0 && chosen.every(movable) && (chosen.length === 1 || (chosen.every((e) => !e.directory) && new Set(chosen.map((e) => e.root.id)).size === 1)),
    move: chosen.length > 0 && chosen.every(movable),
    remove: chosen.length > 0 && chosen.every(movable),
  };
  const sourceOf = (e) => e.directory ? { root: e.holders[0].root, relative: e.holders[0].relative } : { root: e.root, relative: e.relative };

  function click(e, entry) {
    const index = entries.findIndex((x) => x.key === entry.key);
    if (e.shiftKey && anchor) {
      const from = entries.findIndex((x) => x.key === anchor);
      const [a, b] = from < index ? [from, index] : [index, from];
      setSelected(new Set(entries.slice(a, b + 1).map((x) => x.key)));
    } else if (e.ctrlKey || e.metaKey) {
      const next = new Set(selected);
      next.has(entry.key) ? next.delete(entry.key) : next.add(entry.key);
      setSelected(next); setAnchor(entry.key);
    } else { setSelected(new Set([entry.key])); setAnchor(entry.key); }
    setPreview(false);
  }
  const activate = (entry) => entry.directory ? open(join(path, entry.name)) : (setSelected(new Set([entry.key])), setPreview(true));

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
      setSelected(new Set());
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
      setSelected(new Set());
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
      setSelected(new Set());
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
  async function upload(destination, items) {
    if (!items.length) return;
    if (!backing(roots, destination)) return setError('No single writable library at ' + (destination || 'Library') + ' to upload into');
    const batch = { token: newToken(), destination, files: items.map(({ file, source }) => ({ path: source, size: file.size, source })) };
    const files = new Map(items.map(({ file, source }) => [source, file]));
    const rows = batch.files.map((f) => ({ id: batch.token + f.source, name: join(destination, f.source), size: f.size, sent: 0, result: '' }));
    setUploads((u) => [...rows, ...u].slice(0, 200));
    const update = (source, patch) => setUploads((u) => u.map((r) => r.id === batch.token + source ? { ...r, ...patch } : r));
    try {
      await sendBatch({ base: '/api/upload', batch, files, signal: new AbortController().signal,
        progress: (source, sent) => update(source, { sent }),
        done: (relative, state, failure) => {
          const row = batch.files.find((f) => f.path.normalize('NFC') === relative);
          if (row) update(row.source, { result: failure || 'Uploaded' });
        } });
    } catch (e) {
      setError(e.message);
      for (const f of batch.files) update(f.source, { result: e.message });
    }
    reload();
  }
  const fromComputer = async (destination, transfer) => {
    try { await upload(destination, await droppedFiles(transfer)); } catch (e) { setError(e.message); }
  };
  // Drop onto a folder: library items move there, files from the computer upload there.
  const drop = (destination, transfer) => {
    if (transfer.types.includes(INTERNAL) && dragging.current) {
      const list = dragging.current;
      dragging.current = null;
      if (list.every((e) => fold(join(path, e.name)) !== fold(destination)) && fold(destination) !== fold(path)) move(list, destination);
    } else if (transfer.files?.length) fromComputer(destination, transfer);
  };

  const actions = [
    one?.directory ? ['Open', () => open(join(path, one.name)), true] : ['Preview', () => setPreview(true), !!can.preview],
    [chosen.length > 1 ? 'Rename ' + chosen.length + ' files' : 'Rename', () => setDialog('rename'), can.rename],
    ['Move to…', () => setDialog('move'), can.move],
    ['Delete', () => setDialog('delete'), can.remove],
  ];
  const folderActions = [
    ['New folder', () => setDialog('folder'), !!target],
    ['Upload files', () => picker.current?.click(), !!target],
    ['Add stream', () => setDialog('stream'), !!target],
    ['Refresh', reload, true],
  ];
  // Why changes are unavailable, when they are.
  const readOnly = (list) => !list.length || list.every(movable) ? ''
    : list.some((e) => !supportsLibraryWrites(e.root || e.holders[0].root))
      ? 'This storage type is read-only here: only local, host, SMB and NFS libraries can be changed.'
      : 'Read-only library. Turn on Allow library writes in Attached libraries to change these files.';
  const note = chosen.length ? readOnly(chosen) : !target && here.length
    ? 'No single writable library here. Turn on Allow library writes in Attached libraries to add files.' : '';
  const contextMenu = (e, entry) => {
    e.preventDefault();
    if (entry && !selected.has(entry.key)) { setSelected(new Set([entry.key])); setAnchor(entry.key); }
    setMenu({ x: e.clientX, y: e.clientY, entry: !!entry });
  };
  // The menu is built when shown, from the selection it applies to.
  const menuItems = menu ? (menu.entry ? actions : folderActions) : [];
  const menuNote = menu ? (menu.entry ? readOnly(chosen) : !target ? note : '') : '';
  const searching = !!query.trim() || filter !== 'all';
  const scan = async () => {
    try { await post('library/duplicates', {}); setFilter('duplicates'); } catch (e) { setError(e.message); }
  };

  return <div className="grid gap-2 lg:grid-cols-[minmax(12rem,16rem)_1fr_minmax(16rem,20rem)] items-start">
    <Card title="Folders">
      <FolderTree roots={roots} current={path} select={open} drop={drop} tick={tick} />
    </Card>

    <Card title={path || 'Library'} meta={busy || (searching ? 'Search' : entries.length + ' items')}>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-1" role="toolbar" aria-label="File actions">
          <Button aria-label="Up one folder" disabled={!path} onClick={() => open(parentOf(path))}>↑</Button>
          {folderActions.map(([label, f, enabled]) => <Button key={label} disabled={!enabled || !!busy} onClick={f}>{label}</Button>)}
          <span className="mx-1 h-5 border-l border-neutral-600" />
          {[['Rename', can.rename], ['Move to…', can.move], ['Delete', can.remove]].map(([label, ok]) =>
            <Button key={label} disabled={!ok || !!busy} onClick={() => setDialog({ Rename: 'rename', 'Move to…': 'move', Delete: 'delete' }[label])}>{label}</Button>)}
          <input ref={picker} type="file" multiple hidden aria-label="Upload files" onChange={(e) => {
            upload(path, Array.from(e.target.files, (file) => ({ file, source: file.name })));
            e.target.value = '';
          }} />
        </div>
        <FolderPath path={path} open={open} />
        <div className="flex flex-wrap gap-2 items-center">
          <SearchInput value={query} onChange={setQuery} placeholder={'Search ' + (path || 'the library')} />
          <select className="field-input" aria-label="Show" value={filter} onChange={(e) => setFilter(e.target.value)}>
            {FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <Button onClick={scan}>Find duplicates</Button>
          <Button onClick={() => api('rescan', { method: 'POST', body: '{}' }).catch((e) => setError(e.message))}>Rescan folders</Button>
        </div>
        {error && <p role="alert" className="text-red-300 break-all text-sm">{error}</p>}
        {here.filter(({ root }) => listings[root.id]?.error && (fold(root.mount || '') === fold(path) || !listed)).map(({ root }) =>
          <p key={root.id} role="alert" className="text-amber-300 text-sm break-all">{libraryLabel(root)}: {listings[root.id].error}</p>)}
        {searching ? <SearchResults path={path} query={query.trim()} filter={filter} open={open} setError={setError} /> :
          <div className="min-h-48" onContextMenu={(e) => contextMenu(e, null)} {...dropTarget(path, (_, t) => t.files?.length && fromComputer(path, t))}
            onClick={(e) => e.target === e.currentTarget && setSelected(new Set())}>
            <table className="w-full text-sm select-none" aria-label="Files">
              <thead><tr className="text-left text-slate-400">
                {SORTS.map(([k, label]) => <th key={k} className={k === 'name' ? '' : 'whitespace-nowrap'}>
                  <button type="button" onClick={() => setSort({ key: k, dir: sort.key === k ? -sort.dir : 1 })}>
                    {label}{sort.key === k ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}</button></th>)}
              </tr></thead>
              <tbody>{entries.map((e) => <tr key={e.key} aria-selected={selected.has(e.key)} data-name={e.name}
                className={'border-t border-neutral-800 cursor-default ' + (selected.has(e.key) ? 'bg-sky-900/60' : 'hover:bg-neutral-800')}
                onClick={(ev) => click(ev, e)} onDoubleClick={() => activate(e)} onContextMenu={(ev) => { ev.stopPropagation(); contextMenu(ev, e); }}
                draggable={movable(e)} onDragStart={(ev) => {
                  const list = selected.has(e.key) ? chosen : [e];
                  if (!selected.has(e.key)) { setSelected(new Set([e.key])); setAnchor(e.key); }
                  dragging.current = list;
                  ev.dataTransfer.setData(INTERNAL, list.map((x) => x.name).join('\n'));
                  ev.dataTransfer.effectAllowed = 'move';
                }} onDragEnd={() => { dragging.current = null; }}
                {...(e.directory ? dropTarget(join(path, e.name), drop) : {})}>
                <td className="py-1 break-all"><Icon folder={e.directory} />{e.name}
                  {[...(e.notes || [])].map((n) => <span key={n} className="text-xs text-slate-400"> · {n}</span>)}</td>
                <td className="whitespace-nowrap">{e.directory ? '' : bytes(e.size)}</td>
                <td className="whitespace-nowrap">{date(e.modified)}</td>
                <td className="text-xs text-slate-400">{e.directory ? (several ? e.holders.map((h) => libraryLabel(h.root)).join(', ') : '') : libraryLabel(e.root)}</td>
              </tr>)}</tbody>
            </table>
            {here.filter(({ root }) => listings[root.id]?.next).map(({ root, relative }) =>
              <Button key={root.id} disabled={!!busy} onClick={() => more(root, relative)}>More from {libraryLabel(root)}</Button>)}
            {!here.length && !entries.length && <p className="text-sm p-2">No library is mounted here. Attach one in Attached libraries.</p>}
            {here.length > 0 && !entries.length && here.every(({ root }) => listings[root.id]) && <p className="text-sm p-2">Folder is empty.</p>}
            <p className="text-xs text-slate-400 mt-2">Click to select, Ctrl or Shift to select more, double-click to open, right-click for actions.
              Drag items onto a folder to move them; drop files from your computer to upload. Moves and deletions appear in Activity.</p>
          </div>}
        {uploads.length > 0 && <section aria-label="Uploads" className="text-sm">
          <div className="flex items-center gap-2"><h3 className="font-semibold">Uploads</h3>
            <Button onClick={() => setUploads((u) => u.filter((r) => !r.result))}>Clear finished</Button></div>
          <ul>{uploads.map((r) => <li key={r.id} className="flex flex-wrap items-center gap-2 break-all">
            <span className="flex-1">{r.name}</span>
            {r.result ? <span>{r.result}</span> : <progress aria-label={'Uploaded bytes for ' + r.name} max={r.size} value={r.sent} />}
          </li>)}</ul>
        </section>}
      </div>
    </Card>

    <Card title="Details">
      <div className="flex flex-col gap-3 text-sm">
        {chosen.length > 1 ? <p>{chosen.length} items selected · {bytes(chosen.reduce((n, e) => n + (e.size || 0), 0))}</p>
          : one ? <dl className="grid grid-cols-[auto_1fr] gap-x-2 break-all">
            <dt className="text-slate-400">Name</dt><dd>{one.name}</dd>
            <dt className="text-slate-400">Path</dt><dd>{join(path, one.name)}</dd>
            {!one.directory && <><dt className="text-slate-400">Size</dt><dd>{bytes(one.size)}</dd></>}
            {one.modified && <><dt className="text-slate-400">Modified</dt><dd>{date(one.modified)}</dd></>}
            <dt className="text-slate-400">Library</dt><dd>{one.directory ? one.holders.map((h) => libraryLabel(h.root)).join(', ') || 'Mount point' : libraryLabel(one.root)}</dd>
          </dl> : <p>{path || 'Library'} · {entries.length} items</p>}
        {one && !one.directory && (preview
          ? <video className="w-full" controls autoPlay preload="metadata" aria-label={'Preview ' + one.name}
            src={'/api/library/preview?' + new URLSearchParams({ root: one.root.id, path: join(one.relative, one.name) })} />
          : <Button onClick={() => setPreview(true)}>Preview</Button>)}
        {note && <p className="text-xs text-amber-300">{note}</p>}
        <FolderSettings key={one?.directory ? join(path, one.name) : path} path={one?.directory ? join(path, one.name) : path}
          folders={c.folders} edit={(folders) => set((x) => ({ ...x, folders }))} />
      </div>
    </Card>

    <div className="lg:col-span-3"><PendingReview folder={path} /></div>

    {menu && <ContextMenu menu={{ ...menu, items: menuItems, note: menuNote }} close={() => setMenu(null)} />}
    {dialog === 'move' && <MoveDialog roots={roots} entries={chosen} from={path} close={() => setDialog(null)} move={move} />}
    {dialog === 'rename' && <RenameDialog entries={chosen} close={() => setDialog(null)} rename={rename} />}
    {dialog === 'delete' && <DeleteDialog entries={chosen} close={() => setDialog(null)} remove={remove} />}
    {dialog === 'folder' && <NewFolderDialog close={() => setDialog(null)} create={createFolder} />}
    {dialog === 'stream' && <Dialog title="Add stream" close={() => setDialog(null)}><AddStream busy={!!busy} add={addStream} /></Dialog>}
  </div>;
}
