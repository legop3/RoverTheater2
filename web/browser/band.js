// Dragging a rectangle from empty space selects the rows it touches.
import { useState } from 'react';
import { ROW, HEADER } from './table.jsx';

export function useBand({ scroller, grid, rows, selected, setSelected }) {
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
  return { band, bandStart };
}
