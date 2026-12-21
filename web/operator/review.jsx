// Uploads waiting for review in or below a folder: preview, choose where each
// lands, approve or reject, singly or selected together.
import React, { useEffect, useRef, useState } from 'react';
import { Button, Card, Check, Field, Input, Note, Fail, Warn, api, bytes } from '../ui.jsx';

export const PendingReview = ({ folder, empty }) => <Review key={folder} folder={folder} empty={empty} />;

function Review({ folder, empty }) {
  const [data, setData] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(null);
  const [preview, setPreview] = useState(null);
  const [selection, setSelection] = useState([]);
  const [paths, setPaths] = useState({});
  const [group, setGroup] = useState('');
  const latest = useRef(0);
  async function load() {
    const seq = ++latest.current;
    try {
      const result = await api('contributions?' + new URLSearchParams({ folder }));
      if (seq !== latest.current) return;
      setData(result);
      const pending = new Set(result.items.filter((x) => x.state === 'pending').map((x) => x.id));
      setSelection((ids) => ids.filter((id) => pending.has(id)));
    } catch (e) {
      if (seq === latest.current) setError(e.message);
    }
  }
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => { clearInterval(t); latest.current++; };
  }, []);
  const pending = data?.items.filter((x) => x.state === 'pending') || [];
  const pathOf = (x) => paths[x.id] ?? x.name;
  function groupPaths() {
    const prefix = group.trim().replace(/\/+$/, '');
    if (!prefix) return;
    setPaths((previous) => ({ ...previous, ...Object.fromEntries(data.items.filter((x) => selection.includes(x.id))
      .map((x) => [x.id, prefix + '/' + (previous[x.id] ?? x.name)])) }));
    setGroup('');
  }
  async function scan() {
    try {
      setError('');
      await api('library/duplicates', { method: 'POST', body: JSON.stringify({ includePending: true, cancel: data.scan.state === 'running' }) });
      await load();
    } catch (e) { setError(e.message); }
  }
  async function review(ids, action) {
    if (action === 'reject' && !window.confirm('Discard ' + ids.length + ' pending file(s)? Their uploaded bytes are deleted.')) return;
    setBusy(action);
    setError('');
    try {
      const byId = new Map(data.items.map((x) => [x.id, x]));
      const { results } = await api('contributions/review', { method: 'POST',
        body: JSON.stringify({ action, files: ids.map((id) => ({ id, path: pathOf(byId.get(id)) })) }) });
      const done = new Set(results.filter((r) => r.ok).map((r) => r.id));
      setSelection((previous) => previous.filter((id) => !done.has(id)));
      setPaths((previous) => Object.fromEntries(Object.entries(previous).filter(([id]) => !done.has(id))));
      await load();
      setError(results.filter((r) => !r.ok).map((r) => byId.get(r.id)?.name + ': ' + r.error).join(' · '));
    } catch (e) {
      setError(e.message);
    } finally { setBusy(null); }
  }
  if (!data?.items.length) return error ? <Fail>{error}</Fail>
    : empty && data ? <Card title="Uploads waiting for review"><Note>Nothing waiting.</Note></Card> : null;
  return <Card title={'Uploads waiting for review' + (folder ? ' in ' + folder : '')} meta={data.items.length + ' files · ' + bytes(data.stats.bytes)}>
    <Fail>{error}</Fail>
    {pending.length > 0 && <div className="flex flex-wrap gap-2 items-end">
      <Button disabled={!!busy} onClick={() => setSelection(pending.map((x) => x.id))}>Select all pending</Button>
      <Button disabled={!!busy} onClick={scan}>{data.scan.state === 'running' ? 'Cancel duplicate scan' : 'Compare pending files with libraries'}</Button>
      {data.scan.includePending && <span className="text-xs text-slate-400">Duplicate scan {data.scan.state} · {data.scan.checked} of {data.scan.total} checked</span>}
    </div>}
    {selection.length > 0 && <div className="flex flex-wrap gap-2 items-end mt-2 p-2 surface">
      <Field label="Parent folder for selected paths"><Input value={group} onChange={setGroup} /></Field>
      <Button disabled={!!busy || !group.trim()} onClick={groupPaths}>Group in folder</Button>
      <Button disabled={!!busy} onClick={() => review(selection, 'rename')}>Save selected paths</Button>
      <Button disabled={!!busy} onClick={() => review(selection, 'approve')}>Approve selected ({selection.length})</Button>
      <Button disabled={!!busy} onClick={() => review(selection, 'reject')}>Reject selected</Button>
      <Button disabled={!!busy} onClick={() => setSelection([])}>Clear selection</Button>
    </div>}
    <ul className="divide-y divide-neutral-700 mt-2">{data.items.map((x) => <li key={x.id} className="py-2 flex flex-wrap gap-2 items-end">
      {x.state === 'pending' && <Check label="" value={selection.includes(x.id)}
        onChange={(on) => setSelection((previous) => on ? [...previous, x.id] : previous.filter((id) => id !== x.id))} />}
      <div className="flex-1 min-w-48 text-sm">
        {x.state === 'pending' && x.batch ? <Field label="Publish as"><Input value={pathOf(x)} onChange={(value) => setPaths((p) => ({ ...p, [x.id]: value }))} /></Field>
          : <div className="break-all">{x.name}</div>}
        <div className="text-xs text-slate-400">{bytes(x.size)} · {x.state === 'published' ? 'published' : x.state} · into {x.folder || 'top level'} · {new Date(x.created).toLocaleString()}</div>
        <Warn>{x.duplicate && 'Same bytes as ' + x.duplicate + (x.otherCopies > 1 ? ' and ' + (x.otherCopies - 1) + ' more' : '')}</Warn>
        <Warn>{x.review_error}</Warn>
      </div>
      {x.batch && x.state === 'uploading' && <Button disabled={!!busy} onClick={() => review([x.id], 'reject')}>Discard partial upload</Button>}
      {x.state === 'pending' && <div className="flex flex-wrap gap-1">
        {paths[x.id] && <Button disabled={!!busy} onClick={() => review([x.id], 'rename')}>Save path</Button>}
        <Button onClick={() => setPreview(preview === x.id ? null : x.id)}>{preview === x.id ? 'Close preview' : 'Preview'}</Button>
        <a className="button-dark px-2 py-1" href={'/api/contributions/file?id=' + encodeURIComponent(x.id)} download>Download</a>
        <Button disabled={!!busy} onClick={() => review([x.id], 'approve')}>Approve</Button>
        <Button disabled={!!busy} onClick={() => review([x.id], 'reject')}>Reject</Button>
      </div>}
      {preview === x.id && <video className="w-full max-h-80" controls preload="metadata" aria-label={'Preview ' + x.name}
        src={'/api/contributions/file?preview=1&id=' + encodeURIComponent(x.id)} />}
    </li>)}</ul>
  </Card>;
}
