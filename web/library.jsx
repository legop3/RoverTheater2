// Library components shared by the operator UI and the public page: the folder
// path, search with paging and the add-stream form.
// Each side supplies its own data and actions; what it may do is decided by
// the listener it talks to (operator 8080, public 8081).
import React, { useState } from 'react';
import { Button, Field, Input } from './ui.jsx';

export const join = (...parts) => parts.filter(Boolean).join('/');

export function FolderPath({ path, open }) {
  const parts = path.split('/').filter(Boolean);
  const crumb = (label, to, last) => <button type="button" onClick={() => open(to)} aria-current={last ? 'page' : undefined}
    className={'px-1 rounded hover:bg-neutral-800 break-all text-left ' + (last ? 'font-semibold' : 'text-slate-300')}>{label}</button>;
  return <nav aria-label="Folder path" className="flex flex-wrap items-center gap-0.5 text-sm">
    {crumb('Top level', '', !parts.length)}
    {parts.map((name, i) => <React.Fragment key={i}><span className="text-slate-500">›</span>
      {crumb(name, parts.slice(0, i + 1).join('/'), i === parts.length - 1)}</React.Fragment>)}
  </nav>;
}

export const SearchInput = ({ value, onChange, placeholder = 'Search files and folders' }) =>
  <Input type="search" className="field-input w-full px-2 py-1" aria-label={placeholder} placeholder={placeholder} maxLength={200} value={value} onChange={onChange} />;

export function Pager({ offset, pageSize, total, setOffset }) {
  if (!total || (offset === 0 && total <= pageSize)) return null;
  return <div className="flex justify-between items-center mt-2">
    <Button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - pageSize))}>Previous</Button>
    <span className="text-sm">{offset + 1}–{Math.min(offset + pageSize, total)} of {total}</span>
    <Button disabled={offset + pageSize >= total} onClick={() => setOffset(offset + pageSize)}>Next</Button>
  </div>;
}

// A stream is a .m3u file naming one link. add(url, name) writes or submits it,
// returning false to keep the fields. Not a form: the public page nests it in one.
export function AddStream({ add, busy, nameRequired = false }) {
  const [url, setUrl] = useState(''), [name, setName] = useState('');
  return <div role="group" aria-label="Add a stream" className="flex flex-wrap items-end gap-2"
    onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}>
    <Field label="Stream link"><Input value={url} onChange={setUrl} /></Field>
    <Field label={nameRequired ? 'Name' : 'Name (optional)'}><Input value={name} onChange={setName} /></Field>
    <Button disabled={busy || !url.trim() || (nameRequired && !name.trim())} onClick={async () => {
      if (await add(url.trim(), name.trim()) !== false) { setUrl(''); setName(''); }
    }}>Add stream</Button>
  </div>;
}
