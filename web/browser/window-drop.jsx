import React, { useState, useRef, useEffect } from 'react';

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
