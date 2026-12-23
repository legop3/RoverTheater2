// The one library file manager, shared by the operator Files page and the
// public page (PLAN.md 1.4 Library item 7b). TanStack Table holds column sort
// and widths, TanStack Virtual renders only the rows on screen, react-arborist
// draws the folder tree and Radix the context menu and dialogs. Keyboard,
// selection, inline rename, drag and drop and the folder in the URL live here;
// each page supplies its entries, a menu model and what each action does.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as ContextMenu from '@radix-ui/react-context-menu';
import * as RadixDialog from '@radix-ui/react-dialog';
import {
  useTable,
  tableFeatures,
  rowSortingFeature,
  columnSizingFeature,
  columnResizingFeature,
} from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Tree } from 'react-arborist';
import { Button, Card, Input } from './ui.jsx';

export const fold = (v) => v.normalize('NFC').toLowerCase();
export const within = (folder, path) =>
  !folder || fold(path) === fold(folder) || fold(path).startsWith(fold(folder) + '/');
export const parentOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
export const date = (iso) =>
  iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
export const join = (...parts) => parts.filter(Boolean).join('/');
const bytes = (n) =>
  n == null
    ? ''
    : n >= 1e9
      ? (n / 1e9).toFixed(2) + ' GB'
      : n >= 1e6
        ? (n / 1e6).toFixed(1) + ' MB'
        : n >= 1e3
          ? Math.round(n / 1e3) + ' kB'
          : n + ' B';

export const Icon = ({ folder }) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 16 16"
    className={
      'inline shrink-0 w-4 h-4 mr-1 align-[-2px] ' + (folder ? 'text-amber-300' : 'text-slate-400')
    }
    fill="currentColor"
  >
    {folder ? (
      <path d="M1 3.5A1.5 1.5 0 0 1 2.5 2h3.6l1.5 1.5h5.9A1.5 1.5 0 0 1 15 5v7.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 12.5z" />
    ) : (
      <path d="M3 1.5A1.5 1.5 0 0 1 4.5 0h5L14 4.5v10A1.5 1.5 0 0 1 12.5 16h-8A1.5 1.5 0 0 1 3 14.5zM9 1v4h4z" />
    )}
  </svg>
);

// The open folder, kept in the page's address (?folder=), so reload, the
// browser's back and forward buttons and a pasted link return to it.
export function useFolder() {
  const read = () => new URLSearchParams(location.search).get('folder') || '';
  const [path, setPath] = useState(read);
  useEffect(() => {
    const back = () => setPath(read());
    addEventListener('popstate', back);
    return () => removeEventListener('popstate', back);
  }, []);
  const open = useCallback((next) => {
    if (next === read()) return setPath(next);
    const url = new URL(location.href);
    if (next) url.searchParams.set('folder', next);
    else url.searchParams.delete('folder');
    history.pushState(null, '', url);
    setPath(next);
  }, []);
  return [path, open];
}

// Every page of a paged listing. page(cursor) resolves to { items, next }; a
// newer call (or unmount) stops an older one. A new listing shows each page as
// it arrives; a reload of the same one keeps what is shown until it is whole.
export function usePages(load, deps) {
  const [state, setState] = useState({ items: [], done: false, error: '' });
  const [tick, setTick] = useState(0);
  const shown = useRef(null);
  useEffect(() => {
    const controller = new AbortController(),
      key = JSON.stringify(deps),
      fresh = shown.current !== key;
    shown.current = key;
    if (fresh) setState({ items: [], done: false, error: '' });
    (async () => {
      let items = [],
        cursor = null;
      // Typing in search waits for a pause.
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (controller.signal.aborted) return;
      try {
        do {
          const page = await load(cursor, controller.signal);
          items = items.concat(page.items);
          cursor = page.next;
          if (!controller.signal.aborted && (fresh || !cursor))
            setState({ ...page, items, done: !cursor, error: '' });
        } while (cursor && !controller.signal.aborted);
      } catch (e) {
        if (!controller.signal.aborted) setState((s) => ({ ...s, done: true, error: e.message }));
      }
    })();
    return () => controller.abort();
  }, [...deps, tick]);
  return [state, () => setTick((n) => n + 1)];
}

// A modal dialog. Escape, the close button and a click outside close it.
export function Dialog({ title, close, children }) {
  return (
    <RadixDialog.Root open onOpenChange={(open) => !open && close()}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
        <RadixDialog.Content
          aria-describedby={undefined}
          className="fixed z-50 left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[min(36rem,calc(100vw-1rem))] max-h-[90vh] overflow-auto"
        >
          <RadixDialog.Title className="sr-only">{title}</RadixDialog.Title>
          <Card
            title={title}
            actions={
              <RadixDialog.Close asChild>
                <Button aria-label="Close dialog">✕</Button>
              </RadixDialog.Close>
            }
          >
            {children}
          </Card>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

// Name/value pairs for the details panel; empty values are left out.
export const Facts = ({ rows }) => (
  <dl className="grid grid-cols-[auto_1fr] gap-x-2 break-all">
    {rows
      .filter(([, v]) => v)
      .map(([k, v]) => (
        <React.Fragment key={k}>
          <dt className="text-slate-400">{k}</dt>
          <dd>{v}</dd>
        </React.Fragment>
      ))}
  </dl>
);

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
    const folder = (e) =>
      e.target.closest?.('[data-folder]')?.dataset.folder ?? latest.current.current;
    const enter = (e) => {
      if (files(e)) {
        depth++;
        setOver(folder(e));
      }
    };
    const move = (e) => {
      if (!files(e)) return;
      e.preventDefault();
      const f = folder(e);
      e.dataTransfer.dropEffect = latest.current.check(f) ? 'none' : 'copy';
      setOver(f);
    };
    const leave = (e) => {
      if (files(e) && --depth <= 0) {
        depth = 0;
        setOver(null);
      }
    };
    const dropped = (e) => {
      if (!files(e)) return;
      e.preventDefault();
      depth = 0;
      setOver(null);
      const f = folder(e);
      if (!latest.current.check(f)) latest.current.drop(f, e.dataTransfer);
    };
    addEventListener('dragenter', enter);
    addEventListener('dragover', move);
    addEventListener('dragleave', leave);
    addEventListener('drop', dropped);
    return () => {
      removeEventListener('dragenter', enter);
      removeEventListener('dragover', move);
      removeEventListener('dragleave', leave);
      removeEventListener('drop', dropped);
    };
  }, []);
  if (over === null) return null;
  const refused = check(over);
  return (
    <div
      role="status"
      className={
        'fixed inset-2 z-40 pointer-events-none border-4 border-dashed rounded flex items-end justify-center p-6 ' +
        (refused ? 'border-amber-400/80 bg-amber-950/20' : 'border-sky-400/80 bg-sky-950/30')
      }
    >
      <span
        className={
          'px-3 py-2 rounded text-lg font-semibold ' +
          (refused ? 'bg-amber-900 text-amber-100' : 'bg-sky-900 text-sky-50')
        }
      >
        {refused || 'Upload to ' + (over || 'Top level')}
      </span>
    </div>
  );
}

const clock = (s) =>
  !Number.isFinite(s)
    ? ''
    : s >= 3600
      ? Math.floor(s / 3600) + ' h ' + Math.round((s % 3600) / 60) + ' min'
      : s >= 60
        ? Math.round(s / 60) + ' min'
        : Math.ceil(s) + ' s';
const LABEL = {
  queued: 'Queued',
  waiting: 'Waiting for approval',
  added: 'Added',
  failed: 'Failed',
};

// The upload tray along the bottom: a summary with the actions, and the files.
export function UploadTray({ uploads: u }) {
  const [open, setOpen] = useState(true);
  if (!u.files.length) return null;
  const going = u.files.filter((f) => ['queued', 'uploading'].includes(f.state));
  const failed = u.files.filter((f) => f.state === 'failed').length;
  const rate = going.reduce((n, f) => n + f.speed, 0),
    left = going.reduce((n, f) => n + f.size - f.sent, 0);
  const done = u.files.filter((f) => ['waiting', 'added'].includes(f.state)).length;
  const summary = [
    going.length && 'Uploading ' + going.length + (going.length === 1 ? ' file' : ' files'),
    going.length && rate > 0 && bytes(rate) + '/s',
    going.length && rate > 0 && clock(left / rate) + ' left',
    done && done + ' done',
    failed && failed + ' failed',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <section
      aria-label="Your uploads"
      className="border-t border-neutral-700 bg-neutral-900 text-sm"
    >
      <div className="flex flex-wrap items-center gap-2 px-2 py-1">
        <button
          type="button"
          className="text-slate-400"
          aria-expanded={open}
          aria-label={open ? 'Hide uploads' : 'Show uploads'}
          onClick={() => setOpen(!open)}
        >
          {open ? '▾' : '▸'}
        </button>
        <strong className="mr-auto">{summary}</strong>
        {u.active && (
          <button type="button" className="button-dark px-2" onClick={u.cancel}>
            Cancel
          </button>
        )}
        {failed > 0 && (
          <button type="button" className="button-dark px-2" onClick={u.retry}>
            Retry
          </button>
        )}
        {done > 0 && (
          <button type="button" className="button-dark px-2" onClick={u.clear}>
            Clear finished
          </button>
        )}
      </div>
      {open && (
        <ul className="max-h-[30vh] overflow-auto divide-y divide-neutral-800 px-2 pb-1">
          {u.files.map((f) => (
            <li key={f.id} className="py-1 grid grid-cols-[1fr_auto] gap-x-3 items-center">
              <span className="truncate" title={join(f.folder, f.path)}>
                {f.path}
                <span className="text-slate-500">
                  {' '}
                  · {f.folder || 'Top level'} · {bytes(f.size)}
                </span>
              </span>
              <span
                className={
                  'whitespace-nowrap text-right ' +
                  (f.state === 'failed'
                    ? 'text-amber-300'
                    : ['waiting', 'added'].includes(f.state)
                      ? 'text-green-300'
                      : 'text-slate-300')
                }
              >
                {f.state === 'uploading'
                  ? Math.floor((100 * f.sent) / f.size) +
                    '%' +
                    (f.speed ? ' · ' + bytes(f.speed) + '/s' : '')
                  : LABEL[f.state]}
              </span>
              {['uploading', 'queued'].includes(f.state) && (
                <div
                  role="progressbar"
                  aria-label={'Uploaded bytes for ' + f.path}
                  aria-valuenow={f.sent}
                  aria-valuemax={f.size}
                  className="col-span-2 h-1 bg-neutral-700 rounded overflow-hidden"
                >
                  <div
                    className="h-full bg-sky-500"
                    style={{ width: (100 * f.sent) / f.size + '%' }}
                  />
                </div>
              )}
              {f.error && (
                <span className="col-span-2 text-xs text-amber-300 break-words">{f.error}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// Items dragged inside the page. Files from the computer pass through to the
// window (useWindowDrop). Dropping copies with Ctrl held or when every item
// is elsewhere; otherwise it moves.
const INTERNAL = 'application/x-rt2-items';
let dragged = null;
function dropProps(path, drop) {
  if (!drop) return { 'data-folder': path };
  const copy = (e) => e.ctrlKey || e.metaKey || dragged.every((x) => x.elsewhere);
  return {
    'data-folder': path,
    onDragOver: (e) => {
      if (!dragged || !e.dataTransfer.types.includes(INTERNAL)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = copy(e) ? 'copy' : 'move';
    },
    onDrop: (e) => {
      if (!dragged || !e.dataTransfer.types.includes(INTERNAL)) return;
      e.preventDefault();
      e.stopPropagation();
      const items = dragged,
        copying = copy(e);
      dragged = null;
      drop(items, path, copying);
    },
  };
}

function Breadcrumb({ path, open, drop }) {
  const parts = path.split('/').filter(Boolean);
  const crumb = (label, to, last) => (
    <button
      type="button"
      onClick={() => open(to)}
      aria-current={last ? 'page' : undefined}
      {...dropProps(to, drop)}
      className={
        'px-1 rounded hover:bg-neutral-800 break-all text-left ' +
        (last ? 'font-semibold' : 'text-slate-300')
      }
    >
      {label}
    </button>
  );
  return (
    <nav aria-label="Folder path" className="flex flex-wrap items-center gap-0.5 text-sm">
      {crumb('Top level', '', !parts.length)}
      {parts.map((name, i) => (
        <React.Fragment key={i}>
          <span className="text-slate-500">›</span>
          {crumb(name, parts.slice(0, i + 1).join('/'), i === parts.length - 1)}
        </React.Fragment>
      ))}
    </nav>
  );
}

// The element's size, kept current.
function useSize() {
  const ref = useRef(null),
    [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([e]) =>
      setSize({ width: e.contentRect.width, height: e.contentRect.height }),
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

// The folder tree. list(path) resolves to a folder's subfolder names; folders
// load when first opened and the open folder's branch is always shown.
const treeId = (path) => '/' + path;
function FolderTree({ path, open, list, tick, drop, mark }) {
  const [loaded, setLoaded] = useState(() => new Map());
  const [ref, size] = useSize();
  const tree = useRef(null);
  const load = useCallback(
    (folder) =>
      list(folder).then(
        (names) => setLoaded((m) => new Map(m).set(folder, names)),
        () => {},
      ),
    [list],
  );
  // Reload what is open when the libraries change or after a change.
  useEffect(() => {
    setLoaded(new Map());
  }, [list]);
  useEffect(() => {
    for (const folder of loaded.keys()) load(folder);
  }, [tick]);
  // Opening a folder lists it and its ancestors again, so the tree can open and show it.
  useEffect(() => {
    for (const folder of [
      '',
      ...path
        .split('/')
        .filter(Boolean)
        .map((_, i, a) => a.slice(0, i + 1).join('/')),
    ])
      load(folder);
  }, [path, load]);
  const data = useMemo(() => {
    const node = (folder, name) => ({
      id: treeId(folder),
      path: folder,
      name,
      children: (loaded.get(folder) || []).map((child) => node(join(folder, child), child)),
    });
    return [node('', 'Top level')];
  }, [loaded]);
  useEffect(() => {
    const t = tree.current,
      id = treeId(path);
    if (!t) return;
    // The tree finds only shown nodes, so select once the opened branch is drawn.
    t.openParents(id);
    t.open(treeId(''));
    t.open(id);
    const frame = requestAnimationFrame(() => {
      t.select(id, { focus: false });
      t.scrollTo(id);
    });
    return () => cancelAnimationFrame(frame);
  }, [path, data, size.height > 0]);
  return (
    <div ref={ref} className="h-full text-sm" aria-label="Folders" role="navigation">
      {size.height > 0 && (
        <Tree
          ref={tree}
          data={data}
          width={size.width}
          height={size.height}
          rowHeight={26}
          indent={14}
          disableDrag
          disableDrop
          disableEdit
          disableMultiSelection
          openByDefault={false}
          aria-label="Folder tree"
          onToggle={(id) => {
            const node = tree.current?.get(id);
            if (node?.isOpen && !loaded.has(node.data.path)) load(node.data.path);
          }}
          onActivate={(node) => open(node.data.path)}
        >
          {({ node, style }) => (
            <div
              style={style}
              {...dropProps(node.data.path, drop)}
              className={
                'flex items-center gap-1 rounded px-1 cursor-default ' +
                (node.isSelected ? 'bg-sky-900/60' : 'hover:bg-neutral-800')
              }
            >
              <button
                type="button"
                tabIndex={-1}
                aria-label={(node.isOpen ? 'Collapse ' : 'Expand ') + node.data.name}
                className="w-4 text-slate-400"
                onClick={(e) => {
                  e.stopPropagation();
                  node.toggle();
                }}
              >
                {node.isOpen ? '▾' : '▸'}
              </button>
              <span className="truncate">
                {node.data.name}
                {mark?.(node.data.path)}
              </span>
            </div>
          )}
        </Tree>
      )}
    </div>
  );
}

const ROW = 28,
  HEADER = 28;
const features = tableFeatures({ rowSortingFeature, columnSizingFeature, columnResizingFeature });
const COLUMNS = [
  { id: 'name', header: 'Name', accessorFn: (e) => e.name, size: 420, minSize: 140 },
  { id: 'size', header: 'Size', accessorFn: (e) => e.size, size: 100, minSize: 60 },
  { id: 'modified', header: 'Modified', accessorFn: (e) => e.modified, size: 180, minSize: 80 },
  { id: 'where', header: 'Where', accessorFn: (e) => e.where, size: 220, minSize: 80 },
];
// Folders first, then files, each by the sorted column; with no sort, as given.
function ordered(entries, sorting) {
  const [sort] = sorting;
  if (!sort) return entries;
  const value = (e) =>
    sort.id === 'size'
      ? (e.size ?? -1)
      : sort.id === 'modified'
        ? e.modified || ''
        : sort.id === 'where'
          ? fold(e.where || '')
          : fold(e.name);
  const compare = (a, b) =>
    (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : a.name.localeCompare(b.name)) *
    (sort.desc ? -1 : 1);
  return [
    ...entries.filter((e) => e.directory).sort(compare),
    ...entries.filter((e) => !e.directory).sort(compare),
  ];
}
// Sort and column widths, remembered by the browser.
function useRemembered(key, initial) {
  const [value, setValue] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? initial;
    } catch {
      return initial;
    }
  });
  const set = (updater) =>
    setValue((old) => {
      const next = typeof updater === 'function' ? updater(old) : updater;
      localStorage.setItem(key, JSON.stringify(next));
      return next;
    });
  return [value, set];
}

// Fill the window from this element's top down.
function useFill() {
  const ref = useRef(null),
    [height, setHeight] = useState(null);
  useLayoutEffect(() => {
    const fit = () =>
      ref.current &&
      setHeight(Math.max(320, innerHeight - ref.current.getBoundingClientRect().top - scrollY - 4));
    fit();
    addEventListener('resize', fit);
    return () => removeEventListener('resize', fit);
  }, []);
  return [ref, height];
}

// The kind of target a menu is for.
const kindOf = (chosen) =>
  !chosen.length
    ? 'space'
    : chosen.length > 1
      ? 'several'
      : chosen[0].directory
        ? 'folder'
        : 'file';
const KEYS = { F2: 'rename', Delete: 'delete' };
const CONTROL_KEYS = { c: 'copy', x: 'cut', v: 'paste' };

// One menu item: { id, label, run, disabled: false or the reason, shortcut }.
const MenuItems = ({ items }) =>
  items.map((item, i) =>
    item === '-' ? (
      <ContextMenu.Separator key={'-' + i} className="my-1 border-t border-neutral-700" />
    ) : (
      <ContextMenu.Item
        key={item.id}
        disabled={!!item.disabled}
        title={item.disabled || undefined}
        onSelect={() => item.run()}
        className="flex gap-4 justify-between px-3 py-1 outline-none cursor-default data-[highlighted]:bg-neutral-700 data-[disabled]:opacity-40"
      >
        <span>{item.label}</span>
        {item.shortcut && <span className="text-xs text-slate-400">{item.shortcut}</span>}
      </ContextMenu.Item>
    ),
  );

/*
  The file manager. Props:
  - id: names what the browser remembers (sort, column widths).
  - path, open(path): the open folder (useFolder).
  - entries: [{ key, name, directory, size, modified, where, notes, ghost, elsewhere, ... }].
  - status: text for the status line; empty: text when there is nothing.
  - menu({ kind, chosen, edit }): the menu items for a target, in order ('-' separates).
    edit(entry) starts renaming it in place.
  - activate(entry): Enter or double-click on a file (a folder opens).
  - rename(entry, name): an in-place rename; draggable(entry); drop(items, folder, copy).
  - list(path): subfolder names for the tree; mark(path): a note after a tree folder.
  - search, setSearch: the search box. details(chosen), tools, notice, tray, overlay.
  - reveal: a name to select once it is listed.
*/
export function FileManager({
  id,
  path,
  open,
  entries,
  status,
  empty,
  menu,
  activate,
  rename,
  draggable = () => false,
  drop,
  list,
  tick,
  mark,
  search,
  setSearch,
  details,
  tools,
  notice,
  tray,
  overlay,
  reveal,
}) {
  const [sorting, setSorting] = useRemembered('rt2-sort-' + id, [{ id: 'name', desc: false }]);
  const [columnSizing, setColumnSizing] = useRemembered('rt2-columns-' + id, {});
  // A search lists best matches first until a column is chosen.
  const [searchSort, setSearchSort] = useState([]);
  const searching = !!search?.trim();
  const rows = useMemo(
    () => ordered(entries, searching ? searchSort : sorting),
    [entries, sorting, searchSort, searching],
  );
  const table = useTable({
    features,
    columns: COLUMNS,
    data: rows,
    getRowId: (e) => e.key,
    manualSorting: true,
    enableMultiSort: false,
    enableSortingRemoval: false,
    columnResizeMode: 'onChange',
    state: { sorting: searching ? searchSort : sorting, columnSizing },
    onSortingChange: searching ? setSearchSort : setSorting,
    onColumnSizingChange: setColumnSizing,
  });
  const width = table.getTotalSize();

  // Selection: the selected keys, the anchor of a Shift range and the focused row.
  const [selected, setSelected] = useState(() => new Set());
  const [anchor, setAnchor] = useState(null),
    [focus, setFocus] = useState(0);
  const [editing, setEditing] = useState(null);
  const index = useMemo(() => new Map(rows.map((e, i) => [e.key, i])), [rows]);
  const chosen = rows.filter((e) => selected.has(e.key));
  useEffect(() => {
    setSelected(new Set());
    setAnchor(null);
    setFocus(0);
    setEditing(null);
  }, [path, searching]);
  const select = (keys, at = null) => {
    setSelected(new Set(keys));
    if (at !== null) setAnchor(rows[at]?.key ?? null);
  };
  const range = (from, to) =>
    rows.slice(Math.min(from, to), Math.max(from, to) + 1).map((e) => e.key);

  const scroller = useRef(null),
    grid = useRef(null),
    searchBox = useRef(null);
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW,
    overscan: 12,
    scrollPaddingStart: HEADER,
  });
  const go = (i, extend = false) => {
    if (!rows.length) return;
    i = Math.max(0, Math.min(rows.length - 1, i));
    setFocus(i);
    virtual.scrollToIndex(i);
    if (extend && anchor !== null && index.has(anchor))
      setSelected(new Set(range(index.get(anchor), i)));
    else select([rows[i].key], i);
  };

  const revealed = useRef(null);
  useEffect(() => {
    if (!reveal || searching || revealed.current === path + '/' + reveal) return;
    const i = rows.findIndex((e) => fold(e.name) === fold(reveal));
    if (i < 0) return;
    revealed.current = path + '/' + reveal;
    select([rows[i].key], i);
    setFocus(i);
    virtual.scrollToIndex(i);
  }, [reveal, rows, searching]);

  const edit = (entry) => {
    setEditing(entry.key);
    setFocus(index.get(entry.key) ?? focus);
  };
  const items = (target) => menu({ kind: kindOf(target), chosen: target, edit });
  const runItem = (wanted) => {
    const item = items(chosen).find((x) => x !== '-' && x.id === wanted);
    if (item && !item.disabled) {
      item.run();
      return true;
    }
    return false;
  };
  const enter = (entry) => (entry.directory ? open(join(path, entry.name)) : activate?.(entry));

  // Typing a name's first letters moves to it.
  const typed = useRef({ text: '', at: 0 });
  function typeAhead(key) {
    const now = Date.now();
    typed.current = {
      text: (now - typed.current.at < 800 ? typed.current.text : '') + fold(key),
      at: now,
    };
    const text = typed.current.text,
      start = text.length === 1 ? focus + 1 : focus;
    for (let n = 0; n < rows.length; n++) {
      const i = (start + n) % rows.length;
      if (fold(rows[i].name.split('/').pop()).startsWith(text)) return go(i);
    }
  }

  function keyDown(e) {
    if (e.target.closest('input,textarea,select,[role=menu],[role=dialog]')) {
      if (e.key === 'Escape' && e.target === searchBox.current && search) setSearch('');
      return;
    }
    const control = e.ctrlKey || e.metaKey;
    const page = Math.max(1, Math.floor((scroller.current?.clientHeight || 300) / ROW) - 1);
    const moves = {
      ArrowDown: focus + 1,
      ArrowUp: focus - 1,
      Home: 0,
      End: rows.length - 1,
      PageDown: focus + page,
      PageUp: focus - page,
    };
    if (e.key in moves && !e.altKey) {
      e.preventDefault();
      return go(moves[e.key], e.shiftKey);
    }
    // Shift+F10 and the menu key open the menu at the focused row.
    if ((e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu') {
      e.preventDefault();
      const at = (document.getElementById('row-' + focus) || grid.current).getBoundingClientRect();
      grid.current.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: at.left + 24,
          clientY: at.top + at.height / 2,
        }),
      );
      return;
    }
    if ((e.key === 'Backspace' && !control) || (e.key === 'ArrowUp' && e.altKey)) {
      e.preventDefault();
      if (path) open(parentOf(path));
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const entry = rows[focus];
      if (entry) enter(entry);
      return;
    }
    if (e.key === 'Escape') {
      setSelected(new Set());
      return;
    }
    if (control && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      return setSelected(new Set(rows.map((x) => x.key)));
    }
    if ((control && e.key.toLowerCase() === 'f') || e.key === '/') {
      e.preventDefault();
      return searchBox.current?.focus();
    }
    const wanted = control ? CONTROL_KEYS[e.key.toLowerCase()] : KEYS[e.key];
    if (wanted) {
      if (runItem(wanted)) e.preventDefault();
      return;
    }
    if (e.key.length === 1 && !control && !e.altKey && e.key !== ' ') typeAhead(e.key);
  }

  function click(e, i) {
    const entry = rows[i];
    setFocus(i);
    grid.current?.focus({ preventScroll: true });
    if (e.shiftKey && anchor !== null && index.has(anchor))
      setSelected(new Set(range(index.get(anchor), i)));
    else if (e.ctrlKey || e.metaKey) {
      const next = new Set(selected);
      next.has(entry.key) ? next.delete(entry.key) : next.add(entry.key);
      setSelected(next);
      setAnchor(entry.key);
    } else select([entry.key], i);
  }

  // Dragging a rectangle from empty space selects the rows it touches.
  const [band, setBand] = useState(null);
  function bandStart(e) {
    if (
      e.button !== 0 ||
      e.pointerType === 'touch' ||
      e.target.closest('[role=row],[role=columnheader]')
    )
      return;
    const box = scroller.current.getBoundingClientRect();
    const at = (ev) => ({
      x: ev.clientX - box.left + scroller.current.scrollLeft,
      y: ev.clientY - box.top + scroller.current.scrollTop,
    });
    const start = at(e),
      base = e.ctrlKey || e.metaKey ? new Set(selected) : new Set();
    grid.current?.focus({ preventScroll: true });
    setSelected(base);
    const move = (ev) => {
      const now = at(ev);
      setBand({
        x: Math.min(start.x, now.x),
        y: Math.min(start.y, now.y),
        w: Math.abs(now.x - start.x),
        h: Math.abs(now.y - start.y),
      });
      const top = Math.floor((Math.min(start.y, now.y) - HEADER) / ROW),
        bottom = Math.floor((Math.max(start.y, now.y) - HEADER) / ROW);
      const keys = new Set(base);
      for (let i = Math.max(0, top); i <= Math.min(rows.length - 1, bottom); i++)
        keys.add(rows[i].key);
      setSelected(keys);
    };
    const up = () => {
      setBand(null);
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  }

  // A right-click selects the row under it first; one on empty space clears.
  const pressRow = (e, i) => {
    if ((e.button === 2 || e.pointerType === 'touch') && !selected.has(rows[i].key))
      select([rows[i].key], i);
    if (e.button === 2) setFocus(i);
  };
  const [menuFor, setMenuFor] = useState([]);

  const startDrag = (e, entry) => {
    const list = selected.has(entry.key) ? chosen : [entry];
    if (!selected.has(entry.key)) select([entry.key], index.get(entry.key));
    dragged = list;
    e.dataTransfer.setData(INTERNAL, list.map((x) => x.name).join('\n'));
    e.dataTransfer.effectAllowed = 'copyMove';
  };

  // The toolbar: the open folder's actions, then the selection's.
  const toolbar = [...items([]), ...(chosen.length ? items(chosen) : [])].filter(
    (x, i, all) => x !== '-' && !x.menuOnly && all.findIndex((y) => y.id === x.id) === i,
  );
  const focused = rows[focus];
  const [fill, height] = useFill();
  return (
    <div
      ref={fill}
      className="flex flex-col min-h-0 border border-neutral-700 bg-neutral-950"
      style={{ height: height ?? '80vh' }}
      onKeyDown={keyDown}
    >
      <div
        role="toolbar"
        aria-label="Folder"
        className="flex flex-wrap items-center gap-1 px-2 py-1 border-b border-neutral-700"
      >
        <Button aria-label="Back" onClick={() => history.back()}>
          ←
        </Button>
        <Button aria-label="Forward" onClick={() => history.forward()}>
          →
        </Button>
        <Button aria-label="Up one folder" disabled={!path} onClick={() => open(parentOf(path))}>
          ↑
        </Button>
        <div className="min-w-0 mr-auto">
          <Breadcrumb path={path} open={open} drop={drop} />
        </div>
        {setSearch && (
          <div className="w-full sm:w-64">
            <Input
              ref={searchBox}
              type="search"
              className="field-input w-full px-2 py-1"
              maxLength={200}
              aria-label={'Search ' + (path || 'the library')}
              placeholder={'Search ' + (path || 'the library')}
              value={search}
              onChange={setSearch}
            />
          </div>
        )}
        {tools}
        {/* One line, so selecting never moves the list. */}
        <div className="w-full flex items-center gap-2">
          <div
            role="group"
            aria-label="File actions"
            className="flex flex-nowrap items-center gap-1 min-w-0 overflow-x-auto [&>button]:shrink-0"
          >
            {toolbar.map((item) => (
              <Button
                key={item.id}
                disabled={!!item.disabled}
                title={item.disabled || item.title || item.shortcut || undefined}
                onClick={() => item.run()}
              >
                {item.label}
              </Button>
            ))}
          </div>
          <span className="ml-auto shrink-0 text-sm text-slate-400" role="status">
            {status}
          </span>
        </div>
        {notice}
      </div>
      <div className="flex flex-1 min-h-0">
        {list && (
          <aside className="hidden md:block w-64 shrink-0 border-r border-neutral-700 p-1">
            <FolderTree path={path} open={open} list={list} tick={tick} drop={drop} mark={mark} />
          </aside>
        )}
        <ContextMenu.Root modal={false} onOpenChange={(o) => o && setMenuFor(chosen)}>
          <ContextMenu.Trigger asChild>
            <section
              ref={scroller}
              aria-label="Contents"
              className="relative flex-1 min-w-0 overflow-auto select-none"
              onPointerDown={(e) => {
                if (e.button === 2 && !e.target.closest('[role=row]')) setSelected(new Set());
                bandStart(e);
              }}
            >
              <div
                ref={grid}
                role="grid"
                aria-label="Files"
                aria-multiselectable="true"
                aria-rowcount={rows.length + 1}
                tabIndex={0}
                aria-activedescendant={focused ? 'row-' + focus : undefined}
                className="outline-none focus-visible:ring-1 ring-sky-600"
                style={{
                  width: Math.max(width, 0),
                  minWidth: '100%',
                  height: HEADER + virtual.getTotalSize() + ROW * 2,
                }}
              >
                {table.getHeaderGroups().map((group) => (
                  <div
                    key={group.id}
                    role="row"
                    aria-rowindex={1}
                    className="sticky top-0 z-10 flex bg-neutral-950 text-slate-400 text-sm border-b border-neutral-800"
                    style={{ height: HEADER }}
                  >
                    {group.headers.map((header) => {
                      const sorted = header.column.getIsSorted();
                      return (
                        <div
                          key={header.id}
                          role="columnheader"
                          aria-sort={
                            sorted ? (sorted === 'asc' ? 'ascending' : 'descending') : 'none'
                          }
                          className="relative flex items-center px-2 shrink-0"
                          style={{ width: header.getSize() }}
                        >
                          <button
                            type="button"
                            className="truncate text-left flex-1"
                            onClick={header.column.getToggleSortingHandler()}
                          >
                            {header.column.columnDef.header}
                            {sorted ? (sorted === 'asc' ? ' ▲' : ' ▼') : ''}
                          </button>
                          <div
                            role="separator"
                            aria-orientation="vertical"
                            aria-label={'Resize ' + header.column.columnDef.header}
                            onMouseDown={header.getResizeHandler()}
                            onTouchStart={header.getResizeHandler()}
                            onDoubleClick={() => header.column.resetSize()}
                            className={
                              'absolute right-0 top-1 bottom-1 w-1.5 cursor-col-resize ' +
                              (header.column.getIsResizing()
                                ? 'bg-sky-500'
                                : 'hover:bg-neutral-600')
                            }
                          />
                        </div>
                      );
                    })}
                  </div>
                ))}
                {virtual.getVirtualItems().map((v) => {
                  const entry = rows[v.index],
                    on = selected.has(entry.key);
                  return (
                    <div
                      key={entry.key}
                      id={'row-' + v.index}
                      role="row"
                      aria-rowindex={v.index + 2}
                      aria-selected={on}
                      data-name={entry.name}
                      draggable={
                        !entry.ghost &&
                        editing !== entry.key &&
                        (draggable(entry) || !!entry.elsewhere)
                      }
                      onDragStart={(e) => startDrag(e, entry)}
                      onDragEnd={() => {
                        dragged = null;
                      }}
                      {...(entry.directory && !searching
                        ? dropProps(join(path, entry.name), drop)
                        : {})}
                      onPointerDown={(e) => pressRow(e, v.index)}
                      onClick={(e) => click(e, v.index)}
                      onDoubleClick={() => enter(entry)}
                      className={
                        'absolute left-0 flex items-center text-sm cursor-default border-b border-neutral-900 ' +
                        (on ? 'bg-sky-900/60' : 'hover:bg-neutral-800') +
                        (v.index === focus
                          ? ' outline outline-1 -outline-offset-1 outline-sky-700/70'
                          : '')
                      }
                      style={{
                        top: HEADER + v.start,
                        height: ROW,
                        width: Math.max(width, scroller.current?.clientWidth || 0),
                      }}
                    >
                      {table.getHeaderGroups()[0].headers.map((header) => (
                        <div
                          key={header.id}
                          role="gridcell"
                          className={
                            'px-2 shrink-0 truncate ' +
                            (header.id === 'name' ? '' : 'text-slate-300')
                          }
                          style={{ width: header.getSize() }}
                        >
                          {header.id === 'name' ? (
                            <NameCell
                              entry={entry}
                              editing={editing === entry.key}
                              done={(name) => {
                                setEditing(null);
                                grid.current?.focus({ preventScroll: true });
                                if (name && name !== entry.name) rename(entry, name);
                              }}
                            />
                          ) : header.id === 'size' ? (
                            entry.directory ? (
                              ''
                            ) : (
                              bytes(entry.size)
                            )
                          ) : header.id === 'modified' ? (
                            date(entry.modified)
                          ) : (
                            <span className="text-xs text-slate-400">{entry.where}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  );
                })}
                {!rows.length && (
                  <p className="absolute text-sm p-2 text-slate-400" style={{ top: HEADER }}>
                    {empty}
                  </p>
                )}
              </div>
              {band && (
                <div
                  className="absolute border border-sky-400 bg-sky-500/20 pointer-events-none"
                  style={{ left: band.x, top: band.y, width: band.w, height: band.h }}
                />
              )}
            </section>
          </ContextMenu.Trigger>
          <ContextMenu.Portal>
            <ContextMenu.Content
              className="z-40 min-w-48 rounded border border-neutral-600 bg-neutral-900 py-1 text-sm shadow-lg"
              onCloseAutoFocus={(e) => {
                e.preventDefault();
                grid.current?.focus({ preventScroll: true });
              }}
            >
              <MenuItems items={items(menuFor)} />
            </ContextMenu.Content>
          </ContextMenu.Portal>
        </ContextMenu.Root>
        {chosen.length > 0 && details && (
          <aside
            id="details"
            aria-label="Details"
            className="fixed inset-x-0 bottom-0 max-h-[55vh] z-30 bg-neutral-900 border-t border-neutral-600
        lg:static lg:max-h-none lg:z-auto lg:bg-transparent lg:border-t-0 lg:border-l lg:border-neutral-700 lg:w-80 shrink-0 overflow-auto p-2 text-sm"
          >
            <button
              type="button"
              className="lg:hidden float-right text-slate-400 px-1"
              aria-label="Close details"
              onClick={() => setSelected(new Set())}
            >
              ✕
            </button>
            {details(chosen)}
          </aside>
        )}
      </div>
      {tray}
      {overlay}
    </div>
  );
}

// The name, with its notes, or the in-place rename field: Enter or leaving it
// saves, Escape cancels, and the name is selected without its extension.
function NameCell({ entry, editing, done }) {
  const [value, setValue] = useState(entry.name);
  const field = useRef(null),
    finished = useRef(false);
  const finish = (name) => {
    if (!finished.current) {
      finished.current = true;
      done(name);
    }
  };
  useEffect(() => {
    if (!editing) return;
    finished.current = false;
    setValue(entry.name);
    const input = field.current,
      dot = entry.directory ? -1 : entry.name.lastIndexOf('.');
    input.focus();
    input.setSelectionRange(0, dot > 0 ? dot : entry.name.length);
  }, [editing]);
  if (editing)
    return (
      <input
        ref={field}
        aria-label={'New name for ' + entry.name}
        className="field-input w-full px-1 py-0 text-sm"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => finish(value.trim())}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            finish(value.trim());
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            finish(null);
          }
        }}
      />
    );
  return (
    <span className={entry.ghost ? 'italic text-slate-400' : ''}>
      <Icon folder={entry.directory} />
      {entry.name}
      {(entry.notes || []).map((n) => (
        <span key={n} className={'text-xs ' + (entry.ghost ? 'text-amber-300' : 'text-slate-400')}>
          {' '}
          · {n}
        </span>
      ))}
    </span>
  );
}
