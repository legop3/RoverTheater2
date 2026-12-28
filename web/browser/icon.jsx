import React from 'react';
export const Icon = ({ folder }) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 16 16"
    className={
      'inline shrink-0 w-4 h-4 mr-1 align-[-2px] ' + (folder ? 'text-amber-300' : 'text-slate-400')
    }
    fill="currentColor"
  >
    {folder ? (
      <path d="M1 3.5A1.5 1.5 0 0 1 2.5 2h3.6l1.5 1.5h5.9A1.5 1.5 0 0 1 15 5v7.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 12.5z" />
    ) : (
      <path d="M3 1.5A1.5 1.5 0 0 1 4.5 0h5L14 4.5v10A1.5 1.5 0 0 1 12.5 16h-8A1.5 1.5 0 0 1 3 14.5zM9 1v4h4z" />
    )}
  </svg>
);
