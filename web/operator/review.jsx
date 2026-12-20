// Review uploads where they will land: pending files in or below a tree folder.
import React, { useEffect, useState } from 'react';
import { Button, Card, Check, Field, Input, api, bytes } from '../ui.jsx';

export function PendingReview({ folder }) {
  return <Review key={folder} folder={folder} />;
}

function Review({ folder }) {
  const [preview, setPreview] = useState(null);
  const [data, D] = useState(null),
    [error, E] = useState(''),
    [busy, B] = useState(null);
  const [selection,setSelection]=useState([]);
  const [paths,setPaths]=useState({});
  const [group,setGroup]=useState('');
  const latest=React.useRef(0);
  async function load() {
    const seq=++latest.current;
    try {
      const result=await api('contributions?'+new URLSearchParams({folder}));
      if (seq !== latest.current) return;
      D(result);
      const pending = new Set(result.items.filter(x=>x.state==='pending').map(x=>x.id));
      setSelection(ids=>ids.filter(id=>pending.has(id)));
    } catch (e) {
      if (seq === latest.current) E(e.message);
    }
  }
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => {clearInterval(t);latest.current++;};
  }, []);
  function groupPaths() {
    const prefix=group.trim().replace(/\/+$/,'');
    if (!prefix) return;
    const selected=new Set(selection);
    setPaths(previous=>{
      const next={...previous};
      for (const x of data.items) if(selected.has(x.id)) next[x.id]=prefix+'/'+(previous[x.id]??x.name);
      return next;
    });
    setGroup('');
  }
  async function scanPending() {
    try {
      E('');
      await api('library/duplicates',{method:'POST',body:JSON.stringify({
        includePending:true,cancel:data.scan.state==='running',
      })});
      await load();
    } catch(e) { E(e.message); }
  }
  async function review(ids, action) {
    if (action==='reject' && !window.confirm('Discard '+ids.length+' pending file(s)? This permanently removes their pending bytes.')) return;
    B(action);
    E('');
    const failures=[];
    try {
      const names = new Map(data.items.map(item => [item.id, item.name]));
      const files = ids.map(id => ({ id, path: paths[id] ?? names.get(id) }));
      const { results } = await api('contributions/review', {
        method:'POST', body:JSON.stringify({files,action}),
      });
      const completed = new Set();
      for (const result of results) {
        if (result.ok) completed.add(result.id);
        else failures.push(names.get(result.id) + ' · ' + result.error);
      }
      setSelection(previous => previous.filter(id => !completed.has(id)));
      setPaths(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !completed.has(id))));
      await load();
      E(failures.join(' · '));
    } catch (e) {
      E(e.message);
    } finally { B(null); }
  }
  if (!data?.items.length) return error ? <p role="alert" className="text-red-300">{error}</p> : null;
  return (
    <Card
      title={'Uploads waiting for review' + (folder ? ' in ' + folder : '')}
      meta={data.items.length + ' files · ' + bytes(data.stats.bytes) + ' awaiting review'}
    >
      <p className="text-sm text-slate-400">
        Approved files inherit library sharing settings. Rejecting an upload removes its pending bytes.
      </p>
      {error && <p className="text-red-300 break-all">{error}</p>}
      {data?.items.some(x => x.state === 'pending') && <Button disabled={!!busy}
        onClick={() => setSelection(data.items.filter(x => x.state === 'pending').map(x => x.id))}>
        Select all pending
      </Button>}
      {data?.items.some(x=>x.state==='pending') && <Button disabled={!!busy} onClick={scanPending}>
        {data.scan.state==='running' ? 'Cancel duplicate scan' : 'Compare pending files with libraries'}
      </Button>}
      {data?.scan.includePending && <p>Duplicate scan {data.scan.state} · {data.scan.checked} of {data.scan.total} checked · {data.scan.skipped} skipped</p>}
      {selection.length>0 && <div className="flex flex-wrap gap-2">
        <Button disabled={!!busy} onClick={() => setSelection([])}>Clear selection</Button>
        <Field label="Parent folder for selected paths"><Input value={group} onChange={setGroup}/></Field>
        <Button disabled={!!busy || !group.trim()} onClick={groupPaths}>Group in folder</Button>
        <Button disabled={!!busy} onClick={()=>review(selection,'rename')}>Save selected paths</Button>
        <Button disabled={!!busy} onClick={()=>review(selection,'approve')}>Approve selected ({selection.length})</Button>
        <Button disabled={!!busy} onClick={()=>review(selection,'reject')}>Reject selected</Button>
      </div>}
      {data?.items.map((x,index) => (
        <React.Fragment key={x.id}>
        {data.items[index-1]?.batch !== x.batch && <div className="flex items-center flex-wrap gap-2 mt-3">
          <strong>Batch {x.batch.slice(0,8)}</strong>
        </div>}
        <div
          key={x.id}
          className="border-b border-neutral-700 py-2 flex flex-wrap gap-2 items-center"
        >
          <div className="flex-1 min-w-0">
            <div className="break-all">{x.name}</div>
            {x.duplicate && <p className="break-all text-amber-300">Same bytes as {x.duplicate}
              {x.otherCopies>1 && ' and '+(x.otherCopies-1)+' more'}</p>}
            <div className="text-xs text-slate-400">
              {bytes(x.size)} · {x.state==='published'?'In media folder':x.state} · {new Date(x.created).toLocaleString()}
            </div>
            <div className="text-xs break-all">Into {x.folder || 'Top level'}</div>
            {x.review_error&&<p className="text-sm text-amber-300 break-all">{x.review_error}</p>}
          </div>
          {x.batch && x.state==='uploading' && <Button disabled={!!busy} onClick={()=>review([x.id],'reject')}>Discard partial upload</Button>}
          {x.state === 'pending' && (
            <>
              <Check label="Select" value={selection.includes(x.id)} onChange={on=>
                setSelection(previous=>on?[...previous,x.id]:previous.filter(id=>id!==x.id))}/>
              {x.batch && <Field label="Publish as"><Input value={paths[x.id] ?? x.name}
                onChange={value=>setPaths(previous=>({...previous,[x.id]:value}))}/></Field>}
              <Button disabled={!!busy || !paths[x.id]} onClick={() => review([x.id], 'rename')}>Save path</Button>
              <Button onClick={() => setPreview(preview === x.id ? null : x.id)}>
                {preview === x.id ? 'Close preview' : 'Preview'}
              </Button>
              {preview === x.id && <video className="w-full max-h-80" controls preload="metadata"
                aria-label={'Preview ' + x.name}
                src={'/api/contributions/file?preview=1&id=' + encodeURIComponent(x.id)} />}
              <a
                className="button-dark px-2 py-1 text-sm"
                href={'/api/contributions/file?id=' + encodeURIComponent(x.id)}
                download
              >
                Download for review
              </a>
              <Button disabled={busy !== null} onClick={() => review([x.id], 'approve')}>
                Approve
              </Button>
              <Button disabled={busy !== null} onClick={() => review([x.id], 'reject')}>
                Reject
              </Button>
            </>
          )}
        </div>
        </React.Fragment>
      ))}
    </Card>
  );
}
