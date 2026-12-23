// Shared pieces of the operator UI and the public page: formatting and the form
// components styled with the pinned upstream MRR theme, and the operator API helper.
import React, { useEffect, useState } from 'react';
import CardFrame from '@mrr/components/CardFrame/index.jsx';

export const uid = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) =>
    v.toString(16).padStart(2, '0'),
  ).join('');
export const bytes = (n) =>
  n == null
    ? '–'
    : n >= 1e12
      ? (n / 1e12).toFixed(2) + ' TB'
      : n >= 1e9
        ? (n / 1e9).toFixed(2) + ' GB'
        : (n / 1e6).toFixed(1) + ' MB';
export const time = (n) =>
  Number.isFinite(n) ? Math.floor(n / 60) + ':' + String(Math.floor(n % 60)).padStart(2, '0') : '–';

// Same-origin operator API; backend error messages are shown as they are.
export async function api(p, o) {
  const r = await fetch('/api/' + p, { ...o, headers: { 'Content-Type': 'application/json' } }),
    d = await r.json();
  if (!r.ok) throw Error(d.error || r.statusText);
  return d;
}
export const post = (p, value, method = 'POST') => api(p, { method, body: JSON.stringify(value) });

// Poll an API path while mounted. Returns [data, error, reload].
export function usePoll(path, ms = 5000) {
  const [state, setState] = useState({ data: null, error: '' });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) return;
    let live = true,
      active = false;
    const run = () => {
      if (active) return;
      active = true;
      api(path)
        .then((data) => live && setState({ data, error: '' }))
        .catch((e) => live && setState((s) => ({ ...s, error: e.message })))
        .finally(() => {
          active = false;
        });
    };
    run();
    const t = setInterval(run, ms);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [path, tick]);
  return [state.data, state.error, () => setTick((n) => n + 1)];
}

export const Button = ({ children, ...p }) => (
  <button type="button" className="button-dark px-2 py-1 disabled:opacity-50" {...p}>
    {children}
  </button>
);
export const Field = ({ label, children }) => (
  <label className="flex flex-col gap-1 text-sm">
    <span className="text-slate-300">{label}</span>
    {children}
  </label>
);
export const Input = ({ value, onChange, ...p }) => (
  <input
    className="field-input min-w-0 px-2 py-1"
    value={value}
    onChange={(e) => onChange(p.type === 'number' ? Number(e.target.value) : e.target.value)}
    {...p}
  />
);
export const Check = ({ label, value, onChange }) => (
  <label className="flex items-center gap-2 text-sm">
    <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />
    {label}
  </label>
);
export const Card = ({ children, ...props }) => (
  <CardFrame {...props} bodyClassName="p-2">
    {children}
  </CardFrame>
);
export const Tabs = ({ tabs, value, onChange, label }) => (
  <nav aria-label={label} className="flex flex-wrap gap-1">
    {tabs.map((tab) => (
      <button
        key={tab}
        type="button"
        aria-pressed={value === tab}
        onClick={() => onChange(tab)}
        className={(value === tab ? 'button-dark font-semibold' : 'surface') + ' px-2 py-1 text-sm'}
      >
        {tab}
      </button>
    ))}
  </nav>
);

// Settings grouped under a small heading, two columns on wide screens.
export const Group = ({ title, children }) => (
  <fieldset className="border-t border-neutral-700 pt-1 mt-2 first:mt-0 first:border-0">
    <legend className="text-xs uppercase tracking-wide text-slate-400 pr-2">{title}</legend>
    <div className="grid sm:grid-cols-2 gap-2 items-start">{children}</div>
  </fieldset>
);

// A figure with its label; opens a page when given one.
export const Stat = ({ label, value, note, tone, onClick }) => {
  const body = (
    <>
      <div className="text-xs uppercase tracking-wide text-slate-400">{label}</div>
      <div
        className={
          'text-lg font-semibold break-words ' +
          (tone === 'bad' ? 'text-red-300' : tone === 'warn' ? 'text-amber-300' : '')
        }
      >
        {value}
      </div>
      {note && <div className="text-xs text-slate-400 break-words">{note}</div>}
    </>
  );
  return onClick ? (
    <button
      type="button"
      onClick={onClick}
      className="surface p-2 text-left flex flex-col justify-start hover:brightness-125"
    >
      {body}
    </button>
  ) : (
    <div className="surface p-2">{body}</div>
  );
};
export const Stats = ({ children }) => (
  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">{children}</div>
);

export const Bar = ({ value, max, label }) => (
  <div
    role="progressbar"
    aria-label={label}
    aria-valuenow={value || 0}
    aria-valuemax={max || 0}
    className="h-1.5 rounded bg-neutral-700 overflow-hidden"
  >
    <div
      className="bg-sky-500 h-full"
      style={{ width: (max > 0 ? Math.min(100, (100 * (value || 0)) / max) : 0) + '%' }}
    />
  </div>
);

export const Note = ({ children }) =>
  children ? <p className="text-xs text-slate-400">{children}</p> : null;
export const Warn = ({ children }) =>
  children ? <p className="text-sm text-amber-300 [overflow-wrap:anywhere]">{children}</p> : null;
export const Fail = ({ children }) =>
  children ? (
    <p role="alert" className="text-sm text-red-300 [overflow-wrap:anywhere]">
      {children}
    </p>
  ) : null;

// A table whose rows are arrays of cells; the first cell may wrap.
export const Table = ({ label, head, rows, empty }) =>
  rows.length ? (
    <div className="overflow-x-auto">
      <table className="w-full text-sm" aria-label={label}>
        <thead>
          <tr className="text-left text-xs text-slate-400">
            {head.map((h, i) => (
              <th key={i} className="font-normal pr-3">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, cells }) => (
            <tr key={key} className="border-t border-neutral-800 align-top">
              {cells.map((c, i) => (
                <td key={i} className={'py-1 pr-3 ' + (i ? 'whitespace-nowrap' : 'break-all')}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : empty ? (
    <Note>{empty}</Note>
  ) : null;

// Edit and remove entries of a configuration list by id.
export const listEditor = (set, key) => ({
  edit: (id, patch) =>
    set((c) => ({ ...c, [key]: c[key].map((v) => (v.id === id ? { ...v, ...patch } : v)) })),
  remove: (id) => set((c) => ({ ...c, [key]: c[key].filter((v) => v.id !== id) })),
});
// Change one section of the configuration.
export const sectionEditor = (set, key) => (patch) =>
  set((c) => ({ ...c, [key]: { ...c[key], ...patch } }));

export const ago = (t) => {
  if (!t) return 'never';
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1
    ? 'just now'
    : m < 60
      ? m + ' min ago'
      : m < 2880
        ? Math.round(m / 60) + ' h ago'
        : Math.round(m / 1440) + ' days ago';
};
export const mbps = (kbps) => (kbps == null ? '–' : (kbps / 1000).toFixed(1) + ' Mbps');

// Byte sizes are stored in bytes and shown in decimal units.
export function SizeInput({ value, onChange }) {
  const units = { MB: 1e6, GB: 1e9, TB: 1e12 };
  const [unit, setUnit] = useState(value >= 1e12 ? 'TB' : value >= 1e9 ? 'GB' : 'MB');
  return (
    <div className="flex gap-1">
      <Input
        type="number"
        min="0"
        step="any"
        value={value / units[unit]}
        onChange={(n) => onChange(Math.round(n * units[unit]))}
      />
      <select className="field-input px-2" value={unit} onChange={(e) => setUnit(e.target.value)}>
        {Object.keys(units).map((u) => (
          <option key={u}>{u}</option>
        ))}
      </select>
    </div>
  );
}

// The server labels each saved library and cache location.
export function libraryLabel(r) {
  return r.label || r.path || r.remote?.folder || r.remote?.host || 'New location';
}
