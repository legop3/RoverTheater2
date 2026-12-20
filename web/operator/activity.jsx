// Activity: every long-running piece of work in one place.
import React, { useState } from 'react';
import { Button, Card, post, usePoll, bytes } from '../ui.jsx';

const priorityLabel={playback:'Playback',queued:'Queued playback',autoplay:'Autoplay',prefetch:'Prefetch',background:'Background distribution'};
function StorageActivity({status:s}){
  if(!s)return null;
  const jobs=s.storageJobs||[],failure=s.storageFailure;
  const upload=s.contributions?.active,reviewing=s.contributions?.reviewing||0,serving=s.sharedLibrary?.sourceTransfers||0;
  return <Card title="Cache transfers" meta={jobs.length||upload||reviewing||serving?'Active':'Idle'}>
    <div className="text-sm space-y-2">
      {jobs.map(j=><div key={j.id} className="border-b border-neutral-700 pb-2">
        <div className="flex justify-between gap-2"><strong className="break-all">{j.name}</strong><span>{j.state}</span></div>
        <div>{priorityLabel[j.priority]||'Finishing'} · {j.consumers} {j.consumers===1?'consumer':'consumers'} · {j.stage}</div>
        {j.location&&<p className="text-xs break-all">Destination: {j.location}</p>}
        {j.state!=='Waiting'&&j.total>0&&<><progress aria-label={j.name+" transfer"} className="w-full" max={j.total} value={Math.min(j.total,j.bytes||0)}/><p>{bytes(j.bytes)} / {bytes(j.total)}</p></>}
      </div>)}
      {!!s.recentTransfers?.length && <details>
        <summary>Recent cache transfers ({s.recentTransfers.length})</summary>
        <ol className="divide-y divide-neutral-700">
          {s.recentTransfers.map(job=><li key={job.id} className="py-2 break-words">
            <strong>{job.name || 'Media'}</strong> · {job.kind} · {job.outcome}
            <p>{bytes(job.bytes)}{job.total>0 && ' / '+bytes(job.total)}
              {job.kbps!=null && ' · '+(job.kbps/1000).toFixed(2)+' Mbps average'}</p>
            <p>Waited {(job.waitMs/1000).toFixed(1)} s · Active {(job.elapsedMs/1000).toFixed(1)} s
              {' · Longest gap between progress updates '+(job.longestGapMs/1000).toFixed(1)+' s'}</p>
            {job.error && <p className="break-all text-amber-300">{job.error}</p>}
          </li>)}
        </ol>
      </details>}
      {upload&&<p>Receiving a contribution</p>}
      {reviewing>0&&<p>{reviewing} contribution approvals or recoveries in progress</p>}
      {serving>0&&<p>Serving {serving} media {serving===1?'request':'requests'} to other installations</p>}
      {!jobs.length&&!upload&&!reviewing&&!serving&&<p>No media transfers in progress.</p>}
      {failure&&<div className="text-amber-300 border-t border-neutral-700 pt-2">
        <strong>Last allocation failure</strong>
        <p>{bytes(failure.requested)} requested · {new Date(failure.at).toLocaleTimeString()}</p>
        {!failure.locations.length&&<p>No eligible writable location was available.</p>}
        {failure.locations.map(x=><div key={x.location} className="mt-1 break-all">
          {x.label}: {x.reason}{x.error&&' ('+x.error+')'}{Number.isFinite(x.available)&&' · '+bytes(x.available)+' available now'}
          {Number.isFinite(x.reserved)&&x.reserved>0&&' · '+bytes(x.reserved)+' reserved'}
        </div>)}
        <details className="text-xs"><summary>Allocation diagnostics</summary><pre className="whitespace-pre-wrap break-all">{failure.message}</pre></details>
      </div>}
      {s.storageError&&<p className="text-amber-300 break-all">{s.storageError}</p>}
    </div>
  </Card>;
}

const KINDS = { library: 'Library', review: 'Upload review', replay: 'Replay' };
const VERBS = { retry: 'Retry', restore: 'Restore', discard: 'Discard', cancel: 'Cancel' };
const STATES = { queued: 'Waiting', running: 'Running', failed: 'Failed', done: 'Done', cancelled: 'Cancelled' };

// Library moves and transfers, upload reviews and replay captures share one list.
function Jobs({ data, error, reload, offset, setOffset }) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  async function act(job, action) {
    if (action === 'discard' && !window.confirm('Discard the unfinished copy of ' + job.title + '? Originals and published files stay.')) return;
    setBusy(true);
    setFailure('');
    try { await post('activity', { id: job.id, action, confirmation: job.confirm }); }
    catch (e) { setFailure(e.message); }
    finally { setBusy(false); reload(); }
  }
  const items = data?.items || [];
  return <Card title="Library and replay work" meta={items.filter((j) => ['queued', 'running', 'failed'].includes(j.state)).length + ' unfinished'}>
    {(error || failure) && <p role="alert" className="text-red-300">{failure || error}</p>}
    {!items.length && <p className="text-sm">No work recorded.</p>}
    <ul className="divide-y divide-neutral-700 text-sm">{items.map((job) => <li key={job.id} className="py-2 break-words">
      <div className="flex justify-between gap-2"><strong className="break-all">{job.title}</strong>
        <span className={job.state === 'failed' ? 'text-amber-300' : ''}>{job.running ? 'Running' : STATES[job.state]}</span></div>
      <div className="text-slate-400">{KINDS[job.kind] || job.kind}{job.detail ? ' · ' + job.detail : ''} · {new Date(job.updated).toLocaleString()}</div>
      {job.size > 0 && job.bytes != null && ['queued', 'running', 'failed'].includes(job.state) && <>
        <progress className="w-full" max={job.size} value={Math.min(job.size, job.bytes)} />
        <p>{bytes(job.bytes)} / {bytes(job.size)}</p></>}
      {job.error && <p className="text-amber-300 break-all">{job.error}
        {job.retryAt && ' · retrying automatically at ' + new Date(job.retryAt).toLocaleTimeString()}</p>}
      {!!job.actions.length && <div className="flex gap-2 mt-1">{job.actions.map((action) =>
        <Button key={action} disabled={busy} onClick={() => act(job, action)}>{VERBS[action] || action}</Button>)}</div>}
    </li>)}</ul>
    <div className="flex gap-2 mt-2">
      {offset > 0 && <Button onClick={() => setOffset(Math.max(0, offset - 50))}>Newer</Button>}
      {data?.more && <Button onClick={() => setOffset(offset + 50)}>Older</Button>}
    </div>
  </Card>;
}

function Uploads({ uploads = [] }) {
  if (!uploads.length) return null;
  return <Card title="Uploads arriving" meta={uploads.length + ' files'}>
    {uploads.map((u) => <div key={u.id} className="border-b border-neutral-700 py-2 text-sm break-all">
      <strong>{u.relative}</strong> → {u.destination || 'Top level'}
      <progress className="w-full" max={u.size} value={u.received} />
      <p>{bytes(u.received)} / {bytes(u.size)}. Uploads that stop can be discarded from review in Library.</p>
    </div>)}
  </Card>;
}

export function ActivityPage({ s }) {
  const [offset, setOffset] = useState(0);
  const [data, error, reload] = usePoll('activity?offset=' + offset, 3000);
  return <>
    <Jobs data={data} error={error} reload={reload} offset={offset} setOffset={setOffset} />
    <Uploads uploads={data?.uploads} />
    <StorageActivity status={s} />
  </>;
}
