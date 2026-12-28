import React, { useState, useRef, useEffect } from 'react';
import { Icon } from './icon.jsx';

// The name, with its notes, or the in-place rename field: Enter or leaving it
// saves, Escape cancels, and the name is selected without its extension.
export function NameCell({ entry, editing, done }) {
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
