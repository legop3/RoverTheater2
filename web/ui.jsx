// Shared pieces of the operator UI and the public page: formatting and the form
// components styled with the pinned upstream MRR theme, and the operator API helper.
import React, { useEffect, useState } from 'react';
import CardFrame from '@mrr/components/CardFrame/index.jsx';

export const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) => v.toString(16).padStart(2, '0')).join('');
export const bytes = (n) => n == null ? 'N/A' : n >= 1e12 ? (n / 1e12).toFixed(2) + ' TB'
  : n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : (n / 1e6).toFixed(1) + ' MB';
export const time = (n) => Number.isFinite(n) ? Math.floor(n / 60) + ':' + String(Math.floor(n % 60)).padStart(2, '0') : 'N/A';

// Same-origin operator API; backend error messages are shown as they are.
export async function api(p, o) {
  const r = await fetch('/api/' + p, { ...o, headers: { 'Content-Type': 'application/json' } }), d = await r.json();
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
    let live = true, active = false;
    const run = () => {
      if (active) return;
      active = true;
      api(path).then((data) => live && setState({ data, error: '' }))
        .catch((e) => live && setState((s) => ({ ...s, error: e.message })))
        .finally(() => { active = false; });
    };
    run();
    const t = setInterval(run, ms);
    return () => { live = false; clearInterval(t); };
  }, [path, tick]);
  return [state.data, state.error, () => setTick((n) => n + 1)];
}

export const Button = ({ children, ...p }) =>
  <button type="button" className="button-dark px-2 py-1 disabled:opacity-50" {...p}>{children}</button>;
export const Field = ({ label, children }) =>
  <label className="flex flex-col gap-1 text-sm"><span className="text-slate-300">{label}</span>{children}</label>;
export const Input = ({ value, onChange, ...p }) => <input className="field-input min-w-0 px-2 py-1" value={value}
  onChange={(e) => onChange(p.type === 'number' ? Number(e.target.value) : e.target.value)} {...p} />;
export const Check = ({ label, value, onChange }) => <label className="flex items-center gap-2 text-sm">
  <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />{label}</label>;
export const Card = ({ children, ...props }) => <CardFrame {...props} bodyClassName="p-2">{children}</CardFrame>;
export const Tabs = ({ tabs, value, onChange, label }) => <nav aria-label={label} className="flex flex-wrap gap-2">
  {tabs.map((tab) => <Button key={tab} aria-pressed={value === tab} onClick={() => onChange(tab)}>
    {value === tab ? <strong>{tab}</strong> : tab}</Button>)}
</nav>;

// Byte sizes are stored in bytes and shown in decimal units.
export function SizeInput({ value, onChange }) {
  const units = { MB: 1e6, GB: 1e9, TB: 1e12 };
  const [unit, setUnit] = useState(value >= 1e12 ? 'TB' : value >= 1e9 ? 'GB' : 'MB');
  return <div className="flex gap-1">
    <Input type="number" min="0" step="any" value={value / units[unit]} onChange={(n) => onChange(Math.round(n * units[unit]))} />
    <select className="field-input px-2" value={unit} onChange={(e) => setUnit(e.target.value)}>
      {Object.keys(units).map((u) => <option key={u}>{u}</option>)}
    </select>
  </div>;
}

export function libraryLabel(r) {
  const x = r.remote;
  if (x?.protocol === 'smb') return 'smb://' + [x.host, x.share, x.folder].filter(Boolean).join('/');
  if (x?.protocol === 'nfs') return 'nfs://' + x.host + x.export + (x.folder ? '/' + x.folder : '');
  return r.path || x?.folder || x?.bucket || x?.host || x?.protocol;
}
