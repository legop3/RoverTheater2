// A list of subfolders to open.
import React from 'react';
import { Icon } from '../../browser/icon.jsx';

export const Folders = ({ names, open }) => (
  <div className="max-h-64 overflow-auto my-2 surface">
    {names.map((name) => (
      <button
        type="button"
        key={name}
        className="block w-full text-left px-2 py-1 hover:bg-neutral-700"
        onClick={() => open(name)}
      >
        <Icon folder />
        {name}
      </button>
    ))}
    {!names.length && <p className="text-sm p-2 text-slate-400">No subfolders.</p>}
  </div>
);
