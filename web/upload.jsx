// Public contribution UI, built separately from the operator application. Uses the same upstream CardFrame styling but only calls public upload endpoints.

import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { PAGE_THEME_OPTIONS, getPageThemeClass } from '@mrr/themes/catalog.js';
import { themeGapClass } from '@mrr/themes/layout.js';
import './style.css';
// Own selection, progress, cancellation, limits and the browser-local theme.
function Upload() {
  const [theme, T] = useState(() => localStorage.getItem('rt2-theme') || 'black'),
    [limits, L] = useState(null),
    [file, F] = useState(null),
    [progress, P] = useState(0),
    [busy, B] = useState(false),
    [message, M] = useState(''),
    [error, E] = useState(false);
  const input = useRef(null),
    request = useRef(null);
  // Read public admission limits; do not enable submission on a failed request.
  async function load() {
    try {
      const r = await fetch('/limits');
      if (!r.ok) throw Error('Unavailable');
      L(await r.json());
    } catch {
      L(null);
      E(true);
      M('Theater unavailable. Reload to retry.');
    }
  }
  useEffect(() => {
    load();
    return () => request.current?.abort();
  }, []);
  // Validate the selected file locally, then stream it with XMLHttpRequest for upload progress and cancellation.
  function send(e) {
    e.preventDefault();
    if (!limits?.enabled || !file || busy) return;
    if (file.size <= 0 || (limits.maxFileMB !== null && file.size > limits.maxFileMB * 1e6)) {
      E(true);
      M('Choose a nonempty file within the upload limit.');
      return;
    }
    B(true);
    P(0);
    E(false);
    M('Uploading…');
    const x = new XMLHttpRequest();
    request.current = x;
    x.open('POST', '/upload');
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.setRequestHeader('X-Filename', encodeURIComponent(file.name));
    x.upload.onprogress = (e) => {
      if (e.lengthComputable) P((100 * e.loaded) / e.total);
    };
    // Reset request state on success, error or user cancellation; successful files are pending review.
    const finish = (msg, failed) => {
      request.current = null;
      B(false);
      E(failed);
      M(msg);
      if (!failed) {
        P(100);
        F(null);
        if (input.current) input.current.value = '';
      }
    };
    x.onload = () => {
      let d;
      try {
        d = JSON.parse(x.responseText);
      } catch {}
      finish(
        x.status === 201 ? 'Submitted for operator review.' : d?.error || 'Upload failed.',
        x.status !== 201,
      );
    };
    x.onerror = () => finish('Connection lost. Try again.', true);
    x.onabort = () => finish('Upload canceled.', true);
    x.send(file);
  }
  return (
    <main className={getPageThemeClass(theme) + ' min-h-screen p-2 text-slate-100'}>
      <div className={'max-w-2xl mx-auto flex flex-col ' + themeGapClass}>
        <CardFrame
          title="RoverTheater2"
          meta="Media contributions"
          actions={
            <select
              className="field-input"
              aria-label="Theme"
              value={theme}
              onChange={(e) => {
                T(e.target.value);
                localStorage.setItem('rt2-theme', e.target.value);
              }}
            >
              {PAGE_THEME_OPTIONS.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.label}
                </option>
              ))}
            </select>
          }
          bodyClassName="p-2"
        >
          <p>
            Share audio or video with the theater community. Only upload media you have permission
            to distribute.
          </p>
        </CardFrame>
        <CardFrame
          title="Submit media"
          meta={limits?.enabled ? 'Accepting uploads' : limits ? 'Uploads disabled' : 'Connecting'}
          bodyClassName="p-3"
        >
          <p className="text-sm text-slate-300">
            Every submission requires operator approval before it enters the library.
          </p>
          {limits && (
            <p className="text-sm mt-2">
              {limits.maxFileMB === null
                ? 'No configured file-size limit.'
                : 'Maximum file size: ' + limits.maxFileMB + ' MB.'}{' '}
              Available disk space and server timeouts still apply.
            </p>
          )}
          <form className="flex flex-col gap-3 mt-3" onSubmit={send}>
            <label className="flex flex-col gap-1 text-sm">
              Media file
              <input
                ref={input}
                className="field-input p-2"
                type="file"
                accept="audio/*,video/*,.mkv,.avi,.ts,.flac"
                required
                disabled={busy || !limits?.enabled}
                onChange={(e) => {
                  F(e.target.files[0] || null);
                  M('');
                  P(0);
                }}
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <button
                className="button-dark px-3 py-2 disabled:opacity-50"
                disabled={!limits?.enabled || !file || busy}
              >
                Submit file
              </button>
              {busy && (
                <button
                  type="button"
                  className="button-dark px-3 py-2"
                  onClick={() => request.current?.abort()}
                >
                  Cancel
                </button>
              )}
            </div>
          </form>
          {(busy || progress > 0) && (
            <div className="mt-3">
              <progress className="w-full" max="100" value={progress} />
              <p className="text-sm">{Math.floor(progress)}%</p>
            </div>
          )}
          <p
            className={'mt-2 text-sm ' + (error ? 'text-red-300' : 'text-slate-300')}
            role="status"
          >
            {message ||
              (!limits
                ? 'Checking availability…'
                : !limits.enabled
                  ? 'This theater is not accepting contributions.'
                  : '')}
          </p>
        </CardFrame>
      </div>
    </main>
  );
}
// Mount the public application independently of the management UI.
createRoot(document.getElementById('root')).render(<Upload />);
