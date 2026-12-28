// The open folder's path, each part a link and a drop target.

import React from 'react';
import { dropProps } from './drag.js';

export function Breadcrumb({ path, open, drop }) {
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
