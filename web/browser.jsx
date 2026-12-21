// The one library browser, shared by the operator file manager and the public
// page: a folder tree, a sortable file table with selection, and a details
// panel. Each page supplies its own data and actions.
import React, { useEffect, useState } from 'react';

export const fold = (v) => v.normalize('NFC').toLowerCase();
export const within = (folder, path) => !folder || fold(path) === fold(folder) || fold(path).startsWith(fold(folder) + '/');
export const parentOf = (p) => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
export const date = (iso) => iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
const join = (...parts) => parts.filter(Boolean).join('/');

export const Icon = ({ folder }) => <svg aria-hidden="true" viewBox="0 0 16 16" className={'inline w-4 h-4 mr-1 align-[-2px] ' + (folder ? 'text-amber-300' : 'text-slate-400')} fill="currentColor">
  {folder ? <path d="M1 3.5A1.5 1.5 0 0 1 2.5 2h3.6l1.5 1.5h5.9A1.5 1.5 0 0 1 15 5v7.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 12.5z" />
    : <path d="M3 1.5A1.5 1.5 0 0 1 4.5 0h5L14 4.5v10A1.5 1.5 0 0 1 12.5 16h-8A1.5 1.5 0 0 1 3 14.5zM9 1v4h4z" />}
</svg>;

// A drop target: dragover allows the drop, drop hands over the folder and the transfer.
export const dropTarget = (path, onDrop, internal) => ({
  onDragOver: (e) => { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = internal && e.dataTransfer.types.includes(internal) ? 'move' : 'copy'; },
  onDrop: (e) => { e.preventDefault(); e.stopPropagation(); onDrop(path, e.dataTransfer); },
});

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
      style={{ paddingLeft: depth * 12 }} {...(drop ? dropTarget(path, drop) : {})}>
      <button type="button" aria-label={(open ? 'Collapse ' : 'Expand ') + (name || 'Library')} className="w-4 text-slate-400"
        onClick={() => setOpen(!open)}>{open ? '▾' : '▸'}</button>
      <button type="button" className="flex-1 text-left truncate py-0.5" aria-current={active ? 'true' : undefined}
        onClick={() => select(path)}>{name || 'Library'}{mark?.(path)}</button>
    </div>
    {open && children && <ul>{children.map((child) => <TreeNode key={child} list={list} path={join(path, child)} name={child}
      depth={depth + 1} current={current} select={select} drop={drop} tick={tick} mark={mark} />)}</ul>}
  </li>;
}

export function FolderTree({ list, current, select, drop, tick, mark, label = 'Folders' }) {
  return <nav aria-label={label} className="text-sm max-h-[70vh] overflow-auto">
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
export function FileTable({ entries, columns, sort, setSort, selection, activate, rowProps = () => ({}), background = {}, children }) {
  return <div className="min-h-48" {...background} onClick={(e) => e.target === e.currentTarget && selection.clear()}>
    <table className="w-full text-sm select-none" aria-label="Files">
      <thead><tr className="text-left text-slate-400">
        {columns.map(([k, label]) => <th key={k} className={k === 'name' ? '' : 'whitespace-nowrap'}>
          <button type="button" onClick={() => setSort({ key: k, dir: sort.key === k ? -sort.dir : 1 })}>
            {label}{sort.key === k ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}</button></th>)}
      </tr></thead>
      <tbody>{entries.map((e) => <tr key={e.key} aria-selected={selection.selected.has(e.key)} data-name={e.name}
        className={'border-t border-neutral-800 cursor-default ' + (selection.selected.has(e.key) ? 'bg-sky-900/60' : 'hover:bg-neutral-800')}
        onClick={(ev) => selection.click(ev, e)} onDoubleClick={() => activate(e)} {...rowProps(e)}>
        {columns.map(([k, , render], i) => <td key={k} className={i === 0 ? 'py-1 break-all' : 'whitespace-nowrap text-slate-300'}>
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

export const Panes = ({ tree, main, details }) =>
  <div className="grid gap-2 lg:grid-cols-[minmax(12rem,16rem)_1fr_minmax(16rem,20rem)] items-start">{tree}{main}{details}</div>;
