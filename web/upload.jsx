// Public contribution page. Keep the capability and manifest in this tab so a
// reload can resume without exposing operator settings or persisting media bytes.
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { PAGE_THEME_OPTIONS, getPageThemeClass } from '@mrr/themes/catalog.js';
import { themeGapClass } from '@mrr/themes/layout.js';
import './style.css';

const storageKey = 'rt2-submission';
const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('');
const digest = async bytes => hex(await crypto.subtle.digest('SHA-256',bytes));
const button = 'button-dark px-3 py-2 disabled:opacity-50';

function restore() {
  try { return JSON.parse(sessionStorage.getItem(storageKey)); } catch { return null; }
}

async function collectEntry(entry, prefix, files) {
  if (entry.isFile) {
    const file = await new Promise((resolve,reject) => entry.file(resolve,reject));
    files.push({ file, source:prefix + file.name });
    if (files.length > 1000) throw Error('Select at most 1000 files');
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    while (true) {
      const items = await new Promise((resolve,reject) => reader.readEntries(resolve,reject));
      if (!items.length) break;
      for (const item of items) await collectEntry(item, prefix + entry.name + '/', files);
    }
  }
}

async function submitRequest(session, suffix, options) {
  const response = await fetch('/submission' + suffix, {...options,
    headers:{...options.headers,authorization:'Bearer ' + session.token}});
  const data = await response.json();
  if (!response.ok) throw Object.assign(Error(data.error || 'Submission unavailable'), {status:response.status});
  return data;
}

function PublicCatalog() {
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    setPage(null);
    const timer = setTimeout(async () => {
      try {
        const response = await fetch('/catalog?' + new URLSearchParams({ q: query, offset }),
          { signal: controller.signal });
        if (!response.ok) throw Error();
        const data = await response.json();
        if (!controller.signal.aborted) setPage(data);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, offset, retry]);

  return <CardFrame title="Public library" bodyClassName="p-3">
    <div className="flex flex-col gap-3">
      <label>Search files and folders
        <input type="search" className="field-input w-full" value={query} maxLength={200}
          onChange={e => { setQuery(e.target.value); setOffset(0); }} />
      </label>
      {failed ? <div role="alert">Library unavailable. <button className={button}
        onClick={() => setRetry(n => n + 1)}>Retry</button></div> :
        <p role="status">{!page ? 'Loading…' : page.total ?
          page.total + (page.total === 1 ? ' file' : ' files') : 'No files found.'}</p>}
      <ul className="divide-y divide-neutral-700">
        {page?.items.map((item, i) => <li key={item.id || i} className="flex items-center gap-3 py-2">
          <span className="min-w-0 flex-1 break-all">{item.name}</span>
          <span className="text-sm">{(item.size / 1e6).toLocaleString()} MB</span>
          {item.id && <a className={button} href={'/download/' + item.id}
            aria-label={'Download ' + item.name}>Download</a>}
        </li>)}
      </ul>
      {page && (offset > 0 || page.total > page.pageSize) && <div className="flex justify-between">
        <button className={button} disabled={!offset}
          onClick={() => setOffset(Math.max(0, offset - page.pageSize))}>Previous</button>
        <button className={button} disabled={offset + page.pageSize >= page.total}
          onClick={() => setOffset(offset + page.pageSize)}>Next</button>
      </div>}
    </div>
  </CardFrame>;
}

// The operator's folders that accept uploads, shown where they sit in the
// library tree. Folders in between are shown for orientation only.
function DestinationTree({ destinations, value, onChange, disabled }) {
  const root = { children: new Map() };
  for (const d of destinations) {
    let node = root;
    for (const part of d.path ? d.path.split('/') : []) {
      if (!node.children.has(part)) node.children.set(part, { children: new Map() });
      node = node.children.get(part);
    }
    node.destination = d;
  }
  const option = (node, label) => node.destination
    ? <label className="flex items-center gap-2"><input type="radio" name="destination" disabled={disabled}
      checked={value === node.destination.path} onChange={() => onChange(node.destination.path)} />
      {label}{node.destination.subfolders && <span className="text-xs text-slate-400">(you may add subfolders)</span>}</label>
    : <span className="text-slate-400">{label}</span>;
  const branch = (node) => !!node.children.size && <ul className="pl-4 border-l border-neutral-700">
    {Array.from(node.children, ([name, child]) => <li key={name}>{option(child, name + '/')}{branch(child)}</li>)}
  </ul>;
  return <fieldset className="break-all"><legend>Destination folder</legend>
    {option(root, 'Top level')}{branch(root)}</fieldset>;
}

function ProposedTree({ rows, move }) {
  const root = { folders: new Map(), files: [] };
  for (const row of rows) {
    const parts = row.path.split('/');
    const file = parts.pop();
    if (parts.length > 63) return <p role="alert">Choose a shorter folder path.</p>;
    let node = root;
    for (const part of parts) {
      if (!node.folders.has(part)) node.folders.set(part, { folders: new Map(), files: [] });
      node = node.folders.get(part);
    }
    node.files.push({ name: file, source: row.source });
  }
  function tree(node, prefix) {
    return <ul className="pl-3 border-l border-neutral-700 break-all">
      {Array.from(node.folders, ([name, child]) => <li key={'dir:' + name}>
        <details open>
          <summary>{name}/</summary>
          <button className={button} type="button" onClick={() => move(prefix + name)}>
            Move or rename folder
          </button>
          {tree(child, prefix + name + '/')}
        </details>
      </li>)}
      {node.files.map(file => <li key={'file:' + file.source}>{file.name}</li>)}
    </ul>;
  }
  return <details open><summary>Proposed library layout</summary>{tree(root, '')}</details>;
}

function Upload() {
  const [theme,setTheme] = useState(() => localStorage.getItem('rt2-theme') || 'black');
  const [session,setSession] = useState(restore);
  const [rows,setRows] = useState(() => restore()?.files || []);
  const [limits,setLimits] = useState(null);
  const [destination,setDestination] = useState(() => restore()?.destination || '');
  const subfolders = !!limits?.destinations.find(d => d.path === destination)?.subfolders;
  const [progress,setProgress] = useState({});
  const [outcomes,setOutcomes] = useState(new Map());
  const [message,setMessage] = useState('');
  const [busy,setBusy] = useState(false);
  const [finished,setFinished] = useState(false);
  const [stream,setStream] = useState({url:'',name:''});
  const controller = useRef(null);
  const selected = useRef(new Map());

  useEffect(() => {
    const abort = new AbortController();
    fetch('/limits',{signal:abort.signal}).then(async response => {
      if (!response.ok) throw Error('Upload page unavailable');
      const data = await response.json();
      setLimits(data);
      if (!restore()) setDestination(data.destinations[0]?.path ?? '');
    }).catch(e => { if (!abort.signal.aborted) setMessage(e.message); });
    return () => { abort.abort(); controller.current?.abort(); };
  },[]);

  function select(items) {
    const next = new Map(selected.current);
    const draft = new Map(rows.map(row => [row.source,row]));
    for (const {file,source} of items) {
      const row = draft.get(source);
      if (session && (!row || row.size !== file.size)) throw Error('Reselect the original files to resume this submission.');
      if (!session && row) throw Error('Already selected: ' + source + '. Remove it first or choose a folder to preserve distinct paths.');
      next.set(source,file);
      if (!session) draft.set(source,{source,path:row?.path || source,size:file.size});
    }
    if (draft.size > 1000) throw Error('Select at most 1000 files');
    selected.current = next;
    setRows([...draft.values()]);
    setMessage('');
  }

  function pick(event) {
    try {
      select(Array.from(event.target.files,file => ({file,source:file.webkitRelativePath || file.name})));
    } catch (e) { setMessage(e.message); }
    event.target.value = '';
  }

  // A stream is a small .m3u file naming one link, submitted like any file.
  function addStream(event) {
    event.preventDefault();
    try {
      const url = new URL(stream.url.trim());
      if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw Error('Enter an http(s) stream link');
      const name = stream.name.trim().replace(/\.m3u$/i,'');
      if (!name) throw Error('Name the stream');
      const file = new File(['#EXTM3U\n#EXTINF:-1,'+name.replace(/[\r\n]/g,' ')+'\n'+url.href+'\n'],name+'.m3u');
      select([{file,source:name+'.m3u'}]);
      setStream({url:'',name:''});
    } catch (e) { setMessage(e.message); }
  }

  async function drop(event) {
    event.preventDefault();
    if (busy || finished) return;
    try {
      const entries = Array.from(event.dataTransfer.items,item => item.webkitGetAsEntry?.()).filter(Boolean);
      const items = [];
      if (entries.length) {
        for (const entry of entries) await collectEntry(entry,'',items);
      } else {
        for (const file of event.dataTransfer.files) items.push({file,source:file.name});
      }
      select(items);
    } catch (e) { setMessage(e.message); }
  }

  async function send(event) {
    event.preventDefault();
    if (controller.current || !rows.length) return;
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true); setMessage(''); setOutcomes(new Map());
    try {
      if (!crypto.subtle) throw Error('Open the upload page over HTTPS to verify files.');
      let batch = session;
      if (!batch) {
        batch = {token:hex(crypto.getRandomValues(new Uint8Array(32))),destination,files:rows};
        sessionStorage.setItem(storageKey,JSON.stringify(batch));
        setSession(batch);
      }
      const manifest = { destination:batch.destination, files:batch.files.map(({path,size})=>({path,size})) };
      let status;
      try {
        status = await submitRequest(batch,'',{method:'GET',signal:abort.signal});
      } catch (e) {
        if (e.status !== 404) throw e;
        try {
          status = await submitRequest(batch,'',{method:'POST',signal:abort.signal,
            headers:{'content-type':'application/json'},body:JSON.stringify(manifest)});
        } catch (creationError) {
          if (creationError.status === 400 || creationError.status === 413) {
            sessionStorage.removeItem(storageKey);
            setSession(null);
          }
          throw creationError;
        }
      }
      const byPath = new Map(batch.files.map(row=>[row.path.normalize('NFC'),row]));
      async function upload(item) {
        const row = byPath.get(item.path);
        const update = value => setProgress(prev => ({...prev,[row.source]:value}));
        update(item.received);
        if (['rejected','rejecting'].includes(item.state)) return;
        if (item.received === item.size) return;
        const file = selected.current.get(row.source);
        if (!file) throw Error('Reselect ' + row.source + ' to resume.');
        let prefix = '';
        for (let offset=0; offset<file.size;) {
          abort.signal.throwIfAborted();
          const end = Math.min(file.size,offset+status.chunkLimit);
          const bytes = await file.slice(offset,end).arrayBuffer();
          const checksum = await digest(bytes);
          if (offset < item.received) {
            prefix = await digest(new TextEncoder().encode(prefix + checksum));
            if (end > item.received || (end === item.received && prefix !== item.prefix))
              throw Error('The selected file differs from the uploaded bytes: ' + row.source);
          } else {
            const result = await submitRequest(batch,'/'+item.id,{method:'PUT',signal:abort.signal,
              headers:{'content-type':'application/octet-stream','upload-offset':String(offset),'upload-checksum':checksum},body:bytes});
            if (result.received !== end) throw Error('Unexpected upload offset. Resume to check progress.');
            update(end);
          }
          offset = end;
        }
      }
      // Two files at a time leaves room for another contributor on the server.
      const pending = status.files.values();
      let failures=0, rejected=0, stop=false;
      async function worker() {
        for (const item of pending) {
          if (stop || abort.signal.aborted) return;
          let result;
          try {
            await upload(item);
            if (['rejected','rejecting'].includes(item.state)) {
              rejected++;
              result='Declined by the operator';
            } else {
              result=item.state==='published' ? 'Published' : 'Submitted for review';
            }
          } catch (error) {
            if (abort.signal.aborted) return;
            failures++;
            result=error.message;
            // An unavailable network or library affects the entire batch.
            if (error instanceof TypeError || error.status>=500) {
              stop=true;
            }
          }
          setOutcomes(previous=>new Map(previous).set(item.path,result));
          if (stop) return;
        }
      }
      await Promise.all([worker(), worker()]);
      abort.signal.throwIfAborted();
      if (failures) {
        setMessage('Some files need attention. Resume to retry unfinished files.');
        return;
      }
      sessionStorage.removeItem(storageKey);
      setFinished(true);
      setMessage(rejected ? 'Submission closed. Files declined by the operator: '+rejected+'.' : 'Submitted for review.');
    } catch (e) {
      setMessage(abort.signal.aborted ? 'Paused. Resume when ready.' : e.message);
    } finally { controller.current=null; setBusy(false); }
  }

  const reset = () => {
    sessionStorage.removeItem(storageKey);
    setFinished(false); setOutcomes(new Map()); setSession(null); setRows([]); setProgress({}); setMessage('');
    selected.current.clear();
  };
  return <main className={getPageThemeClass(theme)+' min-h-screen p-2 text-slate-100'}>
    <div className={'max-w-2xl mx-auto flex flex-col '+themeGapClass}>
      <CardFrame title="Media contributions" bodyClassName="p-3" actions={
        <select aria-label="Theme" className="field-input" value={theme} onChange={e=>{
          setTheme(e.target.value);localStorage.setItem('rt2-theme',e.target.value);
        }}>{PAGE_THEME_OPTIONS.map(t=><option key={t.key} value={t.key}>{t.label}</option>)}</select>}>
        <form className="flex flex-col gap-3" onSubmit={send} onDragOver={e=>e.preventDefault()} onDrop={drop}>
          <p>Share audio, video or stream links you have permission to distribute. The theater reviews each file before adding it to the library.</p>
          {limits?.enabled && !finished && <>
            <DestinationTree destinations={limits.destinations} value={destination}
              disabled={busy || !!session} onChange={setDestination} />
            <p>Choose files or drop them here. {subfolders && 'You can also drop a folder.'}</p>
            <label>Files <input type="file" multiple disabled={busy} onChange={pick}/></label>
            {subfolders && <label>Folder <input type="file" webkitdirectory="" multiple disabled={busy} onChange={pick}/></label>}
            {!session && <fieldset className="flex flex-wrap items-end gap-2">
              <legend>Or add a stream</legend>
              <label>Stream link <input className="field-input" value={stream.url} disabled={busy}
                onChange={e=>setStream({...stream,url:e.target.value})}/></label>
              <label>Name <input className="field-input" value={stream.name} disabled={busy}
                onChange={e=>setStream({...stream,name:e.target.value})}/></label>
              <button type="button" className={button} disabled={busy || !stream.url || !stream.name} onClick={addStream}>Add stream</button>
            </fieldset>}
            {limits.maxFileMB && <p>Maximum file size {limits.maxFileMB} MB.</p>}
            {limits.maxBatchMB && <p>Maximum batch size {limits.maxBatchMB} MB.</p>}
          </>}
          {!session && rows.length > 0 && <ProposedTree rows={rows} move={folder => {
            const next = window.prompt('New folder path relative to the destination', folder);
            if (!next || next === folder) return;
            setRows(prev => prev.map(row => row.path.startsWith(folder + '/')
              ? { ...row, path: next + row.path.slice(folder.length) } : row));
          }} />}
          {rows.map(row=><div key={row.source} className="flex flex-wrap items-center gap-2">
            <label>Proposed path <input className="field-input" value={row.path} disabled={!!session || busy}
              onChange={e=>setRows(prev=>prev.map(r=>r.source===row.source?{...r,path:e.target.value}:r))}/></label>
            {!session && <button type="button" className={button} onClick={()=>{
              selected.current.delete(row.source);
              setRows(rows.filter(r=>r.source!==row.source));
            }}>Remove</button>}
            {session && <progress aria-label={'Uploaded bytes for '+row.path} max={row.size} value={progress[row.source] || 0}/>}
            {outcomes.has(row.path.normalize('NFC')) && <span className="break-all text-sm">
              {outcomes.get(row.path.normalize('NFC'))}
            </span>}
          </div>)}
          {finished ? <button type="button" className={button} onClick={reset}>New submission</button>
            : busy ? <button type="button" className={button} key="pause" onClick={event=>{event.preventDefault(); controller.current?.abort();}}>Pause</button>
            : <button key="submit" type="submit" className={button} disabled={!limits?.enabled || !rows.length}>{session?'Resume submission':'Submit files'}</button>}
          {session && !busy && !finished && <button type="button" className={button} onClick={()=>{
            if (window.confirm('Forget this submission in this tab? You will lose the resume link. Files already sent remain with the operator.')) reset();
          }}>Forget resume link</button>}
          <p role="status">{message || (limits && !limits.enabled ? 'Uploads are disabled.' : '')}</p>
        </form>
      </CardFrame>
      <PublicCatalog />
    </div>
  </main>;
}
createRoot(document.getElementById('root')).render(<Upload/>);
