// Library: the file manager over the one tree, attached libraries and the public page.
import React, { useState } from 'react';
import { supportsLibraryWrites } from '../../server/storage/paths.mjs';
import { Button, Card, Check, Field, Input, SizeInput, Tabs, bytes, libraryLabel } from '../ui.jsx';
import { StorageBrowser } from './storage-browser.jsx';
import { FileManager } from './files.jsx';

// Set public upload URL and admission limits without exposing management routes.
function ContributionConfig({ u, edit }) {
  return (
    <Card title="Public media contributions">
      <p className="text-sm text-slate-400">Contributors choose among folders that accept contributions in Library → Folders.</p>
      <div className="grid sm:grid-cols-2 gap-2">
        <Field label="Public HTTPS upload page URL">
          <Input value={u.publicUrl} onChange={(publicUrl) => edit({ publicUrl })} />
        </Field>
        <div>
          <Check
            label="Limit individual upload size"
            value={u.limitFileSize}
            onChange={(limitFileSize) => edit({ limitFileSize })}
          />
          {u.limitFileSize && (
            <Field label="Maximum file size">
              <SizeInput value={u.maxFileMB*1e6} onChange={(n)=>edit({maxFileMB:Math.max(1,Math.round(n/1e6))})} />
            </Field>
          )}
        </div>
      </div>
      <Check label="Limit total size per submission" value={u.limitBatchSize}
        onChange={limitBatchSize=>edit({limitBatchSize})}/>
      {u.limitBatchSize && <Field label="Maximum batch size"><SizeInput value={u.maxBatchMB*1e6}
        onChange={n=>edit({maxBatchMB:Math.max(1,Math.round(n/1e6))})}/></Field>}
      <p className="text-sm text-slate-400 mt-2">
        Use HTTPS for the public page on port 8081. Keep the management port 8080 private.
        Viewers can ask “how to contribute” in MRR chat.
      </p>
    </Card>
  );
}
function AttachedLibraries({ c, set, save, s }) {
  const [showAdd, A] = useState(false);
  const edit = (k, id, patch) =>
    set((x) => ({ ...x, [k]: x[k].map((v) => (v.id === id ? { ...v, ...patch } : v)) }));
  const remove = (k, id) => set((x) => ({ ...x, [k]: x[k].filter((v) => v.id !== id) }));
  return <Card
            title="Attached libraries"
            actions={
              <Button onClick={() => A((v) => !v)}>
                {showAdd ? 'Close browser' : 'Add folder'}
              </Button>
            }
          >
            <p className="text-sm text-slate-400">
              Local and NAS folders are part of the same library. Choose which folders other
              theaters can access.
            </p>
            <Field label="Rescan interval (seconds)">
              <Input type="number" min="10" value={c.scanSeconds}
                onChange={(scanSeconds) => set((x) => ({ ...x, scanSeconds }))} />
            </Field>
            {c.roots.map((r) => {
              const health = s?.library.roots.find((x) => x.id === r.id);
              return (
                <div key={r.id} className="py-2 border-b border-neutral-700">
                  <div className="break-all font-semibold">
                    {health?.path || libraryLabel(r)}
                  </div>
                  <p className="text-xs text-slate-400">
                    {health?.scanning
                      ? 'Scanning…'
                      : health?.online
                        ? (health.count || 0) + ' files · ' + bytes(health.bytes)
                        : health?.error || 'Not scanned'}{' '}
                    ·{' '}
                    {r.enabled ? 'In use' : 'Disabled'}
                  </p>
                  <Field label="Location in library (blank for top level)">
                    <Input value={r.mount || ''} placeholder="Movies/Animated"
                      onChange={(mount) => edit('roots', r.id, { mount })} />
                  </Field>
                  <div className="flex flex-wrap items-center gap-3 mt-1">
                    <Check
                      label="Use folder"
                      value={r.enabled}
                      onChange={(enabled) => edit('roots', r.id, { enabled })}
                    />
                    {supportsLibraryWrites(r) && <Check
                      label="Allow library writes"
                      value={r.writable === true}
                      onChange={(writable) => edit('roots', r.id, { writable })}
                    />}
                    <Button onClick={() => remove('roots', r.id)}>Remove</Button>
                  </div>
                  {r.remote && r.remote.protocol!=='host' && <div className="grid sm:grid-cols-2 gap-2 mt-2">{Object.entries(r.remote).filter(([k]) => k !== 'protocol').map(([k,v]) => <Field key={k} label={k === 'hostKey' ? 'Trusted SSH known_hosts line' : k}><Input type={k === 'password' ? 'password' : 'text'} value={v} onChange={(value) => edit('roots', r.id, {remote:{...r.remote,[k]:value}})}/></Field>)}</div>}
                </div>
              );
            })}
            {showAdd && (
              <StorageBrowser
                onAdd={(root) => {
                  save({ ...c, roots: [...c.roots, root] });
                  A(false);
                }}
              />
            )}
            {!c.roots.length && !showAdd && (
              <Button onClick={() => A(true)}>Add your first folder</Button>
            )}
          </Card>;
}

export function LibraryPage(props) {
  const { c, set } = props;
  const [tab, setTab] = useState('Files');
  return <>
    <Tabs label="Library tools" tabs={['Files', 'Attached libraries', 'Public page']} value={tab} onChange={setTab} />
    {tab === 'Files' && <FileManager c={c} set={set} />}
    {tab === 'Attached libraries' && <AttachedLibraries {...props} />}
    {tab === 'Public page' && <ContributionConfig u={c.contributions} edit={(patch) => set((x) => ({ ...x, contributions: { ...x.contributions, ...patch } }))} />}
  </>;
}
