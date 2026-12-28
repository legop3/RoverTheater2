// The selection's details: beside the list on a wide screen, a sheet at the
// bottom on a narrow one.
import React from 'react';

export const Details = ({ children, close }) => (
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
      onClick={close}
    >
      ✕
    </button>
    {children}
  </aside>
);
