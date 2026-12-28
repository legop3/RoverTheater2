// Uploads in progress, and how each one ended.

import React, { useState } from 'react';
import { bytes, join } from './format.js';

const clock = (s) =>
  !Number.isFinite(s)
    ? ''
    : s >= 3600
      ? Math.floor(s / 3600) + ' h ' + Math.round((s % 3600) / 60) + ' min'
      : s >= 60
        ? Math.round(s / 60) + ' min'
        : Math.ceil(s) + ' s';

const LABEL = {
  queued: 'Queued',
  waiting: 'Waiting for approval',
  added: 'Added',
  failed: 'Failed',
};

// The upload tray along the bottom: a summary with the actions, and the files.
export function UploadTray({ uploads: u }) {
  const [open, setOpen] = useState(true);
  if (!u.files.length) return null;
  const going = u.files.filter((f) => ['queued', 'uploading'].includes(f.state));
  const failed = u.files.filter((f) => f.state === 'failed').length;
  const rate = going.reduce((n, f) => n + f.speed, 0),
    left = going.reduce((n, f) => n + f.size - f.sent, 0);
  const done = u.files.filter((f) => ['waiting', 'added'].includes(f.state)).length;
  const summary = [
    going.length && 'Uploading ' + going.length + (going.length === 1 ? ' file' : ' files'),
    going.length && rate > 0 && bytes(rate) + '/s',
    going.length && rate > 0 && clock(left / rate) + ' left',
    done && done + ' done',
    failed && failed + ' failed',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <section
      aria-label="Your uploads"
      className="border-t border-neutral-700 bg-neutral-900 text-sm"
    >
      <div className="flex flex-wrap items-center gap-2 px-2 py-1">
        <button
          type="button"
          className="text-slate-400"
          aria-expanded={open}
          aria-label={open ? 'Hide uploads' : 'Show uploads'}
          onClick={() => setOpen(!open)}
        >
          {open ? '▾' : '▸'}
        </button>
        <strong className="mr-auto">{summary}</strong>
        {u.active && (
          <button type="button" className="button-dark px-2" onClick={u.cancel}>
            Cancel
          </button>
        )}
        {failed > 0 && (
          <button type="button" className="button-dark px-2" onClick={u.retry}>
            Retry
          </button>
        )}
        {done > 0 && (
          <button type="button" className="button-dark px-2" onClick={u.clear}>
            Clear finished
          </button>
        )}
      </div>
      {open && (
        <ul className="max-h-[30vh] overflow-auto divide-y divide-neutral-800 px-2 pb-1">
          {u.files.map((f) => (
            <li key={f.id} className="py-1 grid grid-cols-[1fr_auto] gap-x-3 items-center">
              <span className="truncate" title={join(f.folder, f.path)}>
                {f.path}
                <span className="text-slate-500">
                  {' '}
                  · {f.folder || 'Top level'} · {bytes(f.size)}
                </span>
              </span>
              <span
                className={
                  'whitespace-nowrap text-right ' +
                  (f.state === 'failed'
                    ? 'text-amber-300'
                    : ['waiting', 'added'].includes(f.state)
                      ? 'text-green-300'
                      : 'text-slate-300')
                }
              >
                {f.state === 'uploading'
                  ? Math.floor((100 * f.sent) / f.size) +
                    '%' +
                    (f.speed ? ' · ' + bytes(f.speed) + '/s' : '')
                  : LABEL[f.state]}
              </span>
              {['uploading', 'queued'].includes(f.state) && (
                <div
                  role="progressbar"
                  aria-label={'Uploaded bytes for ' + f.path}
                  aria-valuenow={f.sent}
                  aria-valuemax={f.size}
                  className="col-span-2 h-1 bg-neutral-700 rounded overflow-hidden"
                >
                  <div
                    className="h-full bg-sky-500"
                    style={{ width: (100 * f.sent) / f.size + '%' }}
                  />
                </div>
              )}
              {f.error && (
                <span className="col-span-2 text-xs text-amber-300 break-words">{f.error}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
