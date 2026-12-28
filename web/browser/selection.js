// The list's selection: the selected keys, the anchor of a Shift range, the
// focused row and the row being renamed. A new folder or search clears it.
import { useEffect, useMemo, useState } from 'react';

export function useSelection(rows, path, searching) {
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
  return {
    selected,
    setSelected,
    anchor,
    setAnchor,
    focus,
    setFocus,
    editing,
    setEditing,
    index,
    chosen,
    select,
    range,
  };
}
