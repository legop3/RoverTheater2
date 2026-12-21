// The one library browser, shared by the operator file manager and the public
// page: a window-filling layout with a toolbar, a folder tree, a sortable file
// table with selection, a details panel and an upload tray, and files dropped
// anywhere in the window. Each page supplies its own data and actions.
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

export const fold = (v) => v.normalize('NFC').toLowerCase();
export const within = (folder, path) => !folder || fold(path) === fold(folder) || fold(path).startsWith(fold(folder) + '/');
export const parentOf = (p) => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
export const date = (iso) => iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
const join = (...parts) => parts.filter(Boolean).join('/');

export const Icon = ({ folder }) => <svg aria-hidden="true" viewBox="0 0 16 16" className={'inline w-4 h-4 mr-1 align-[-2px] ' + (folder ? 'text-amber-300' : 'text-slate-400')} fill="currentColor">
  {folder ? <path d="M1 3.5A1.5 1.5 0 0 1 2.5 2h3.6l1.5 1.5h5.9A1.5 1.5 0 0 1 15 5v7.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 12.5z" />
    : <path d="M3 1.5A1.5 1.5 0 0 1 4.5 0h5L14 4.5v10A1.5 1.5 0 0 1 12.5 16h-8A1.5 1.5 0 0 1 3 14.5zM9 1v4h4z" />}
</svg>;

// A drop target for items dragged inside the page (of type internal). Files
// from the computer pass through to the window (useWindowDrop).
export const dropTarget = (path, onDrop, internal) => ({
  onDragOver: (e) => { if (!e.dataTransfer.types.includes(internal)) return; e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'move'; },
  onDrop: (e) => { if (!e.dataTransfer.types.includes(internal)) return; e.preventDefault(); e.stopPropagation(); onDrop(path, e.dataTransfer); },
});

// Files dragged from the computer anywhere over the window. The folder under
// the pointer (an element with data-folder), else the open one, receives them.
// check(folder) returns why it cannot, or ''. Returns the overlay to render.
export function useWindowDrop(current, check, drop) {
  const [over, setOver] = useState(null);
  const latest = useRef({ current, check, drop });
  latest.current = { current, check, drop };
  useEffect(() => {
    let depth = 0;
    const files = (e) => e.dataTransfer?.types.includes('Files');
    const folder = (e) => e.target.closest?.('[data-folder]')?.dataset.folder ?? latest.current.current;
    const enter = (e) => { if (files(e)) { depth++; setOver(folder(e)); } };
    const move = (e) => {
      if (!files(e)) return;
      e.preventDefault();
      const f = folder(e);
      e.dataTransfer.dropEffect = latest.current.check(f) ? 'none' : 'copy';
      setOver(f);
    };
    const leave = (e) => { if (files(e) && --depth <= 0) { depth = 0; setOver(null); } };
    const dropped = (e) => {
      if (!files(e)) return;
      e.preventDefault();
      depth = 0;
      setOver(null);
      const f = folder(e);
      if (!latest.current.check(f)) latest.current.drop(f, e.dataTransfer);
    };
    addEventListener('dragenter', enter); addEventListener('dragover', move);
    addEventListener('dragleave', leave); addEventListener('drop', dropped);
    return () => {
      removeEventListener('dragenter', enter); removeEventListener('dragover', move);
      removeEventListener('dragleave', leave); removeEventListener('drop', dropped);
    };
  }, []);
  if (over === null) return null;
  const refused = check(over);
  return <div role="status" className={'fixed inset-2 z-40 pointer-events-none border-4 border-dashed rounded flex items-end justify-center p-6 '
    + (refused ? 'border-amber-400/80 bg-amber-950/20' : 'border-sky-400/80 bg-sky-950/30')}>
    <span className={'px-3 py-2 rounded text-lg font-semibold ' + (refused ? 'bg-amber-900 text-amber-100' : 'bg-sky-900 text-sky-50')}>
      {refused || 'Upload to ' + (over || 'Top level')}</span>
  </div>;
}

// list(path) resolves to the subfolder names of a folder.
function TreeNode({ list, path, name, depth, current, select, drop, tick, mark }) {
  const [open, setOpen] = useState(depth === 0 || within(path, current));
  const [children, setChildren] = useState(null);
  useEffect(() => { if (open || within(path, current)) setOpen(true); }, [current]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    list(path).then((names) => live && setChildren(names), () => live && setChildren([]));
    return () => { live = false; };
  }, [open, tick, list]);
  const active = fold(path) === fold(current);
  return <li>
    <div className={'flex items-center gap-1 rounded px-1 ' + (active ? 'bg-sky-900/60' : 'hover:bg-neutral-800')}
      style={{ paddingLeft: depth * 12 }} data-folder={path} {...(drop ? drop(path) : {})}>
      <button type="button" aria-label={(open ? 'Collapse ' : 'Expand ') + (name || 'Library')} className="w-4 text-slate-400"
        onClick={() => setOpen(!open)}>{open ? '▾' : '▸'}</button>
      <button type="button" className="flex-1 text-left truncate py-0.5" aria-current={active ? 'true' : undefined}
        onClick={() => select(path)}>{name || 'Library'}{mark?.(path)}</button>
    </div>
    {open && children && <ul>{children.map((child) => <TreeNode key={child} list={list} path={join(path, child)} name={child}
      depth={depth + 1} current={current} select={select} drop={drop} tick={tick} mark={mark} />)}</ul>}
  </li>;
}

// drop(path), when given, returns the drop target props of a folder.
export function FolderTree({ list, current, select, drop, tick, mark, label = 'Folders' }) {
  return <nav aria-label={label} className="text-sm">
    <ul><TreeNode list={list} path="" name="" depth={0} current={current} select={select} drop={drop} tick={tick} mark={mark} /></ul>
  </nav>;
}

// Click, Ctrl-click and Shift-click selection over the shown entries.
export function useSelection(entries) {
  const [selected, setSelected] = useState(new Set());
  const [anchor, setAnchor] = useState(null);
  const only = (key) => { setSelected(new Set([key])); setAnchor(key); };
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
    } else only(entry.key);
  }
  const clear = () => { setSelected(new Set()); setAnchor(null); };
  return { selected, chosen: entries.filter((e) => selected.has(e.key)), click, only, clear };
}

// Sort folders first, then files, by a column's value.
export function sortEntries(entries, sort, value) {
  const v = (e) => value(e, sort.key);
  const compare = (a, b) => (v(a) < v(b) ? -1 : v(a) > v(b) ? 1 : a.name.localeCompare(b.name)) * sort.dir;
  return [...entries.filter((e) => e.directory).sort(compare), ...entries.filter((e) => !e.directory).sort(compare)];
}

// columns: [key, label, render(entry)]; the first column shows the icon and name.
// folder(entry) gives the tree path of a folder row, for drops onto it.
export function FileTable({ entries, columns, sort, setSort, selection, activate, folder, rowProps = () => ({}), background = {}, children }) {
  return <div className="min-h-full" {...background} onClick={(e) => e.target === e.currentTarget && selection.clear()}>
    <table className="w-full text-sm select-none" aria-label="Files">
      <thead className="sticky top-0 z-10 bg-neutral-950"><tr className="text-left text-slate-400">
        {columns.map(([k, label]) => <th key={k} className={'px-2 py-1 font-normal ' + (k === 'name' ? '' : 'whitespace-nowrap')}>
          <button type="button" onClick={() => setSort({ key: k, dir: sort.key === k ? -sort.dir : 1 })}>
            {label}{sort.key === k ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}</button></th>)}
      </tr></thead>
      <tbody>{entries.map((e) => <tr key={e.key} aria-selected={selection.selected.has(e.key)} data-name={e.name}
        data-folder={e.directory && folder ? folder(e) : undefined}
        className={'border-t border-neutral-800 cursor-default ' + (selection.selected.has(e.key) ? 'bg-sky-900/60' : 'hover:bg-neutral-800')}
        onClick={(ev) => selection.click(ev, e)} onDoubleClick={() => activate(e)} {...rowProps(e)}>
        {columns.map(([k, , render], i) => <td key={k} className={'px-2 ' + (i === 0 ? 'py-1 break-all' : 'whitespace-nowrap text-slate-300')}>
          {i === 0 && <Icon folder={e.directory} />}{render(e)}</td>)}
      </tr>)}</tbody>
    </table>
    {children}
  </div>;
}

// Name/value pairs for the details panel; empty values are left out.
export const Facts = ({ rows }) => <dl className="grid grid-cols-[auto_1fr] gap-x-2 break-all">
  {rows.filter(([, v]) => v).map(([k, v]) => <React.Fragment key={k}><dt className="text-slate-400">{k}</dt><dd>{v}</dd></React.Fragment>)}
</dl>;

// Fill the window from this element's top down.
function useFill() {
  const ref = useRef(null), [height, setHeight] = useState(null);
  useLayoutEffect(() => {
    const fit = () => ref.current && setHeight(Math.max(320, innerHeight - ref.current.getBoundingClientRect().top - scrollY - 4));
    fit();
    addEventListener('resize', fit);
    return () => removeEventListener('resize', fit);
  }, []);
  return [ref, height];
}

// The window-filling browser. details shows on the right on wide screens and
// over the bottom on narrow ones, where close dismisses it.
export function Explorer({ toolbar, tree, list, details, close, tray, overlay }) {
  const [ref, height] = useFill();
  return <div ref={ref} className="flex flex-col min-h-0 border border-neutral-700 bg-neutral-950" style={{ height: height ?? '80vh' }}>
    <div role="toolbar" aria-label="Folder" className="flex flex-wrap items-center gap-1 px-2 py-1 border-b border-neutral-700">{toolbar}</div>
    <div className="flex flex-1 min-h-0">
      <aside className="hidden md:block w-64 shrink-0 overflow-auto border-r border-neutral-700 p-1">{tree}</aside>
      <section aria-label="Contents" className="flex-1 min-w-0 overflow-auto">{list}</section>
      {details && <aside id="details" aria-label="Details" className="fixed inset-x-0 bottom-0 max-h-[55vh] z-30 bg-neutral-900 border-t border-neutral-600
        lg:static lg:max-h-none lg:z-auto lg:bg-transparent lg:border-t-0 lg:border-l lg:border-neutral-700 lg:w-80 shrink-0 overflow-auto p-2 text-sm">
        {close && <button type="button" className="lg:hidden float-right text-slate-400 px-1" aria-label="Close details" onClick={close}>✕</button>}
        {details}
      </aside>}
    </div>
    {tray}
    {overlay}
  </div>;
}

const size = (n) => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : (n / 1e6).toFixed(1) + ' MB';
const clock = (s) => !Number.isFinite(s) ? '' : s >= 3600 ? Math.floor(s / 3600) + ' h ' + Math.round(s % 3600 / 60) + ' min'
  : s >= 60 ? Math.round(s / 60) + ' min' : Math.ceil(s) + ' s';
const LABEL = { queued: 'Queued', paused: 'Paused', waiting: 'Waiting for approval', added: 'Added', failed: 'Failed' };

// The upload tray along the bottom: a summary with the actions, and the files.
export function UploadTray({ uploads: u }) {
  const [open, setOpen] = useState(true);
  if (!u.files.length) return null;
  const going = u.files.filter((f) => ['queued', 'uploading'].includes(f.state));
  const failed = u.files.filter((f) => f.state === 'failed').length, paused = u.files.some((f) => f.state === 'paused');
  const rate = going.reduce((n, f) => n + f.speed, 0), left = going.reduce((n, f) => n + f.size - f.sent, 0);
  const done = u.files.filter((f) => ['waiting', 'added'].includes(f.state)).length;
  const summary = [going.length && 'Uploading ' + going.length + (going.length === 1 ? ' file' : ' files'),
    going.length && rate > 0 && size(rate) + '/s', going.length && rate > 0 && clock(left / rate) + ' left',
    done && done + ' done', failed && failed + ' failed'].filter(Boolean).join(' · ') || (paused ? 'Paused' : '');
  return <section aria-label="Your uploads" className="border-t border-neutral-700 bg-neutral-900 text-sm">
    <div className="flex flex-wrap items-center gap-2 px-2 py-1">
      <button type="button" className="text-slate-400" aria-expanded={open} aria-label={open ? 'Hide uploads' : 'Show uploads'}
        onClick={() => setOpen(!open)}>{open ? '▾' : '▸'}</button>
      <strong className="mr-auto">{summary}</strong>
      {u.active && <button type="button" className="button-dark px-2" onClick={u.pause}>Pause</button>}
      {paused && <button type="button" className="button-dark px-2" onClick={u.resume}>Resume</button>}
      {failed > 0 && <button type="button" className="button-dark px-2" onClick={u.retry}>Retry</button>}
      {done > 0 && <button type="button" className="button-dark px-2" onClick={u.clear}>Clear finished</button>}
    </div>
    {open && <ul className="max-h-[30vh] overflow-auto divide-y divide-neutral-800 px-2 pb-1">{u.files.map((f) =>
      <li key={f.id} className="py-1 grid grid-cols-[1fr_auto] gap-x-3 items-center">
        <span className="truncate" title={join(f.folder, f.path)}>{f.path}<span className="text-slate-500"> · {f.folder || 'Top level'} · {size(f.size)}</span></span>
        <span className={'whitespace-nowrap text-right ' + (f.state === 'failed' ? 'text-amber-300' : ['waiting', 'added'].includes(f.state) ? 'text-green-300' : 'text-slate-300')}>
          {f.state === 'uploading' ? Math.floor(100 * f.sent / f.size) + '%' + (f.speed ? ' · ' + size(f.speed) + '/s' : '') : LABEL[f.state]}</span>
        {['uploading', 'paused', 'queued'].includes(f.state) && <div role="progressbar" aria-label={'Uploaded bytes for ' + f.path}
          aria-valuenow={f.sent} aria-valuemax={f.size} className="col-span-2 h-1 bg-neutral-700 rounded overflow-hidden">
          <div className="h-full bg-sky-500" style={{ width: (100 * f.sent / f.size) + '%' }} /></div>}
        {f.error && <span className="col-span-2 text-xs text-amber-300 break-words">{f.error}</span>}
      </li>)}</ul>}
  </section>;
}
