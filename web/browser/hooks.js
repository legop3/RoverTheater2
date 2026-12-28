// The file manager's table, moving through it, and the pointer on its rows.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTable } from '@tanstack/react-table';
import { useRemembered, ordered, features, COLUMNS } from './table.jsx';
import { fold } from './format.js';
import { drag, INTERNAL } from './drag.js';

// The rows in their order, with the table that sorts and sizes their columns.
export function useFileTable(id, entries, search) {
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
  return { rows, table, width, searching };
}

// Moving the focus to a row (extending the selection with Shift), and to an
// entry named to reveal once it is listed.
export function useNavigation({ rows, virtual, selection, reveal, path, searching }) {
  const { anchor, index, setFocus, setSelected, select, range } = selection;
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
  return go;
}

// Clicks with Shift and Ctrl, a press before a right-click, and starting a drag.
export function usePointer({ rows, grid, selection }) {
  const { selected, setSelected, anchor, setAnchor, setFocus, index, chosen, select, range } =
    selection;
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

  // A right-click selects the row under it first; one on empty space clears.
  const pressRow = (e, i) => {
    if ((e.button === 2 || e.pointerType === 'touch') && !selected.has(rows[i].key))
      select([rows[i].key], i);
    if (e.button === 2) setFocus(i);
  };

  const startDrag = (e, entry) => {
    const list = selected.has(entry.key) ? chosen : [entry];
    if (!selected.has(entry.key)) select([entry.key], index.get(entry.key));
    drag.items = list;
    e.dataTransfer.setData(INTERNAL, list.map((x) => x.name).join('\n'));
    e.dataTransfer.effectAllowed = 'copyMove';
  };
  return { click, pressRow, startDrag };
}
