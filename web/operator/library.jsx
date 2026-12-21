// Library: the file manager over the one tree, the attached libraries behind it,
// and contributions from the public page.
import React, { useState } from 'react';
import { supportsLibraryWrites } from '../../server/storage/paths.mjs';
import { Button, Card, Check, Field, Group, Input, SizeInput, Tabs, Table, Note, bytes, libraryLabel, listEditor, sectionEditor } from '../ui.jsx';
import { StorageBrowser } from './storage-browser.jsx';
import { FileManager } from './files.jsx';
import { PendingReview } from './review.jsx';

// Connection settings of a network library, passwords hidden.
function Connection({ r, edit }) {
  const fields = Object.entries(r.remote).filter(([k]) => k !== 'protocol');
  return <details className="text-xs mt-1"><summary className="cursor-pointer text-slate-400">Connection</summary>
    <div className="grid sm:grid-cols-2 gap-2 mt-1">{fields.map(([k, v]) => <Field key={k} label={k === 'hostKey' ? 'SSH known_hosts line' : k}>
      <Input type={k === 'password' ? 'password' : 'text'} value={v} onChange={(value) => edit(r.id, { remote: { ...r.remote, [k]: value } })} />
    </Field>)}</div>
  </details>;
}

function Libraries({ c, set, save, s }) {
  const [adding, setAdding] = useState(false);
  const { edit, remove } = listEditor(set, 'roots');
  const rows = c.roots.map((r) => {
    const h = s?.library.roots.find((x) => x.id === r.id);
    const state = !r.enabled ? 'Off' : h?.scanning ? 'Scanning' : h?.online ? 'Online' : h?.error ? null : 'Not scanned';
    return { key: r.id, cells: [
      <>{h?.path || libraryLabel(r)}{r.remote && r.remote.protocol !== 'host' && <Connection r={r} edit={edit} />}</>,
      <Input aria-label="Location in the library" value={r.mount || ''} placeholder="Top level" onChange={(mount) => edit(r.id, { mount })} />,
      h?.online ? (h.count || 0) + ' · ' + bytes(h.bytes) : '',
      state ? <span className={state === 'Online' ? 'text-green-300' : ''}>{state}</span> : <span className="text-amber-300 whitespace-normal break-all">{h.error}</span>,
      <Check label="Use" value={r.enabled} onChange={(enabled) => edit(r.id, { enabled })} />,
      supportsLibraryWrites(r) ? <Check label="Allow writes" value={r.writable === true} onChange={(writable) => edit(r.id, { writable })} /> : <span className="text-slate-400">Read-only</span>,
      <Button onClick={() => remove(r.id)}>Remove</Button>,
    ] };
  });
  return <Card title="Attached libraries" meta={c.roots.length + ' attached'}
    actions={<Button onClick={() => setAdding(!adding)}>{adding ? 'Cancel' : 'Add library'}</Button>}>
    <Table label="Attached libraries" head={['Location', 'Shown at', 'Files', 'State', '', '', '']} rows={rows} empty="No libraries attached." />
    <Note>Shown at is the folder in the library tree where its files appear.</Note>
    {adding && <StorageBrowser onAdd={(root) => { save({ ...c, roots: [...c.roots, root] }); setAdding(false); }} />}
  </Card>;
}

function Contributions({ c, set }) {
  const u = c.contributions, edit = sectionEditor(set, 'contributions');
  return <>
    <Card title="Public page">
      <Group title="Address">
        <Field label="Public page URL (HTTPS, forwarded to port 8081)"><Input value={u.publicUrl} placeholder="https://…" onChange={(publicUrl) => edit({ publicUrl })} /></Field>
        <Note>Viewers get this link from the <code>contribute</code> chat command. Never forward port 8080.</Note>
      </Group>
      <Group title="Limits">
        <div><Check label="Limit file size" value={u.limitFileSize} onChange={(limitFileSize) => edit({ limitFileSize })} />
          {u.limitFileSize && <SizeInput value={u.maxFileMB * 1e6} onChange={(n) => edit({ maxFileMB: Math.max(1, Math.round(n / 1e6)) })} />}</div>
        <div><Check label="Limit submission size" value={u.limitBatchSize} onChange={(limitBatchSize) => edit({ limitBatchSize })} />
          {u.limitBatchSize && <SizeInput value={u.maxBatchMB * 1e6} onChange={(n) => edit({ maxBatchMB: Math.max(1, Math.round(n / 1e6)) })} />}</div>
      </Group>
      <Note>Choose which folders accept contributions or are listed publicly in Files → Folder settings.</Note>
    </Card>
    <PendingReview folder="" empty />
  </>;
}

export function LibraryPage(props) {
  const { c, set } = props;
  const [tab, setTab] = useState('Files');
  return <>
    <Tabs label="Library sections" tabs={['Files', 'Libraries', 'Contributions']} value={tab} onChange={setTab} />
    {tab === 'Files' && <FileManager c={c} set={set} />}
    {tab === 'Libraries' && <Libraries {...props} />}
    {tab === 'Contributions' && <Contributions c={c} set={set} />}
  </>;
}
