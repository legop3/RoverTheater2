// Library components shared by the operator UI and the public page: the folder
// path, folder and file rows, search with paging, preview and the add-stream form.
// Each side supplies its own data and actions; what it may do is decided by
// the listener it talks to (operator 8080, public 8081).
import React, { useState } from 'react';
import { Button, Field, Input, bytes } from './ui.jsx';

export const join = (...parts) => parts.filter(Boolean).join('/');

export function FolderPath({ path, open }) {
  const parts = path.split('/').filter(Boolean);
  return <nav aria-label="Folder path" className="flex flex-wrap items-center gap-2">
    <Button onClick={() => open('')}>Top level</Button>
    {parts.map((name, i) => <Button key={i} onClick={() => open(parts.slice(0, i + 1).join('/'))}>{name}</Button>)}
  </nav>;
}

export const Listing = ({ children }) => <ul className="divide-y divide-neutral-700">{children}</ul>;

export const FolderRow = ({ name, open, children }) => <li className="py-1 break-all">
  <Button onClick={open}>{name}/</Button>{children}
</li>;

// lead goes before the name (a checkbox); note follows the size; children are actions.
export const FileRow = ({ name, size, lead, note, children }) =>
  <li className="py-1 flex flex-wrap items-center gap-2 break-all">
    {lead}<span className="min-w-0 flex-1">{name}</span>
    <span className="text-xs text-slate-400">{bytes(size)}{note}</span>
    {children}
  </li>;

export const SearchInput = ({ value, onChange, placeholder = 'Search files and folders' }) =>
  <Input type="search" aria-label={placeholder} placeholder={placeholder} maxLength={200} value={value} onChange={onChange} />;

export function Pager({ offset, pageSize, total, setOffset }) {
  if (!total || (offset === 0 && total <= pageSize)) return null;
  return <div className="flex justify-between items-center mt-2">
    <Button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - pageSize))}>Previous</Button>
    <span className="text-sm">{offset + 1}–{Math.min(offset + pageSize, total)} of {total}</span>
    <Button disabled={offset + pageSize >= total} onClick={() => setOffset(offset + pageSize)}>Next</Button>
  </div>;
}

export function Preview({ src, name }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button onClick={() => setOpen(!open)}>{open ? 'Close preview' : 'Preview'}</Button>
    {open && <video className="w-full max-h-80" controls preload="metadata" aria-label={'Preview ' + name} src={src} />}
  </>;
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
