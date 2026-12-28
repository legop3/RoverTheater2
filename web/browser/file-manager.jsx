// The one library file manager, shared by the operator Files page and the
// public page (PLAN.md 1.4 Library item 7b). TanStack Table holds column sort
// and widths, TanStack Virtual renders only the rows on screen, react-arborist
// draws the folder tree and Radix the context menu and dialogs. Keyboard,
// selection, inline rename, drag and drop and the folder in the URL live here;
// each page supplies its entries, a menu model and what each action does.

import React, { useState, useRef } from 'react';
import * as ContextMenu from '@radix-ui/react-context-menu';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ROW, HEADER, kindOf, useFill } from './table.jsx';
import { join } from './format.js';
import { drag, dropProps } from './drag.js';
import { FolderTree } from './folder-tree.jsx';
import { MenuItems } from './menu.jsx';
import { useSelection } from './selection.js';
import { useKeyboard } from './keyboard.js';
import { useBand } from './band.js';
import { Toolbar } from './toolbar.jsx';
import { HeaderRows, FileRow } from './grid.jsx';
import { Details } from './details.jsx';
import { useFileTable, useNavigation, usePointer } from './hooks.js';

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
  const { rows, table, width, searching } = useFileTable(id, entries, search);
  const s = useSelection(rows, path, searching);
  const { selected, setSelected, focus, setFocus, editing, setEditing, index, chosen } = s;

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
  const go = useNavigation({ rows, virtual, selection: s, reveal, path, searching });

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
  const keyDown = useKeyboard({
    rows,
    focus,
    go,
    path,
    open,
    enter,
    search,
    setSearch,
    setSelected,
    runItem,
    scroller,
    grid,
    searchBox,
  });

  const { click, pressRow, startDrag } = usePointer({ rows, grid, selection: s });
  const { band, bandStart } = useBand({ scroller, grid, rows, selected, setSelected });

  const [menuFor, setMenuFor] = useState([]);

  // The toolbar: the open folder's actions, then the selection's.
  const actions = [...items([]), ...(chosen.length ? items(chosen) : [])].filter(
    (x, i, all) => x !== '-' && !x.menuOnly && all.findIndex((y) => y.id === x.id) === i,
  );
  const focused = rows[focus];
  const [fill, height] = useFill();
  const headers = table.getHeaderGroups()[0].headers;
  return (
    <div
      ref={fill}
      className="flex flex-col min-h-0 border border-neutral-700 bg-neutral-950"
      style={{ height: height ?? '80vh' }}
      onKeyDown={keyDown}
    >
      <Toolbar
        path={path}
        open={open}
        drop={drop}
        search={search}
        setSearch={setSearch}
        searchBox={searchBox}
        tools={tools}
        actions={actions}
        status={status}
        notice={notice}
      />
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
                <HeaderRows table={table} />
                {virtual.getVirtualItems().map((v) => {
                  const entry = rows[v.index];
                  return (
                    <FileRow
                      key={entry.key}
                      entry={entry}
                      i={v.index}
                      top={v.start}
                      on={selected.has(entry.key)}
                      focused={v.index === focus}
                      editing={editing === entry.key}
                      width={Math.max(width, scroller.current?.clientWidth || 0)}
                      headers={headers}
                      draggable={
                        !entry.ghost &&
                        editing !== entry.key &&
                        (draggable(entry) || !!entry.elsewhere)
                      }
                      target={
                        entry.directory && !searching ? dropProps(join(path, entry.name), drop) : {}
                      }
                      events={{
                        onDragStart: (e) => startDrag(e, entry),
                        onDragEnd: () => {
                          drag.items = null;
                        },
                        onPointerDown: (e) => pressRow(e, v.index),
                        onClick: (e) => click(e, v.index),
                        onDoubleClick: () => enter(entry),
                      }}
                      done={(name) => {
                        setEditing(null);
                        grid.current?.focus({ preventScroll: true });
                        if (name && name !== entry.name) rename(entry, name);
                      }}
                    />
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
          <Details close={() => setSelected(new Set())}>{details(chosen)}</Details>
        )}
      </div>
      {tray}
      {overlay}
    </div>
  );
}
