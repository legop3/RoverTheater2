// The list's keys: moving and extending the selection, the menu, the parent
// folder, search, the keys that run menu items, and typing a name to reach it.
import { useRef } from 'react';
import { fold, parentOf } from './format.js';
import { CONTROL_KEYS, KEYS } from './keys.js';
import { ROW } from './table.jsx';

export function useKeyboard({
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
}) {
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

  return function keyDown(e) {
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
  };
}
