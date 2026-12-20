// Public contribution page. Keep the capability and manifest in this tab so a
// reload can resume without exposing operator settings or persisting media bytes.
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { Button, Card } from './ui.jsx';
import { FolderPath, Listing, FolderRow, FileRow, SearchInput, Pager, AddStream, join } from './library.jsx';
import { PAGE_THEME_OPTIONS, getPageThemeClass } from '@mrr/themes/catalog.js';
import { themeGapClass } from '@mrr/themes/layout.js';
import './style.css';

const storageKey = 'rt2-submission';
const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('');
const digest = async bytes => hex(await crypto.subtle.digest('SHA-256',bytes));
const fold = (v) => v.normalize('NFC').toLowerCase();
// A folder and everything below it.
const within = (folder, path) => !folder || fold(path) === fold(folder) || fold(path).startsWith(fold(folder) + '/');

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

// The operator's tree, limited to public folders and folders that accept
// uploads. Downloads appear where the operator allows them.
function PublicLibrary({ path, open, destinations }) {
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => { setQuery(''); setOffset(0); }, [path]);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    const timer = setTimeout(async () => {
      try {
        const response = await fetch('/catalog?' + new URLSearchParams({ path, q: query, offset }), { signal: controller.signal });
        if (!response.ok) throw Error();
        const data = await response.json();
        if (!controller.signal.aborted) setPage(data);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [path, query, offset, retry]);
  const accepts = (folder) => destinations.some((d) => within(folder, d.path));
  return <Card title="Library" meta={path || 'Top level'}>
    <div className="flex flex-col gap-2">
      <FolderPath path={path} open={open} />
      <SearchInput value={query} onChange={(q) => { setQuery(q); setOffset(0); }} />
      {failed ? <div role="alert">Library unavailable. <Button onClick={() => setRetry((n) => n + 1)}>Retry</Button></div> :
        <p role="status">{!page ? 'Loading…' : page.total + (page.total === 1 ? ' file' : ' files') +
          (query ? ' found' : ' here')}</p>}
      <Listing>
        {!query && page?.folders.map((name) => <FolderRow key={name} name={name} open={() => open(join(path, name))}>
          {accepts(join(path, name)) && <span className="text-xs text-slate-400"> · accepts uploads</span>}
        </FolderRow>)}
        {page?.items.map((item, i) => <FileRow key={item.id || i} name={item.name} size={item.size}>
          {item.id && <a className="button-dark px-2 py-1" href={'/download/' + item.id} aria-label={'Download ' + item.name}>Download</a>}
        </FileRow>)}
      </Listing>
      {page && <Pager offset={offset} pageSize={page.pageSize} total={page.total} setOffset={setOffset} />}
    </div>
  </Card>;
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
          <Button onClick={() => move(prefix + name)}>Move or rename folder</Button>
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
  // The open folder is the destination when it accepts uploads; a submission keeps its own.
  const [path,setPath] = useState(() => restore()?.destination || '');
  const destination = session ? session.destination : limits?.destinations.find(d => fold(d.path) === fold(path))?.path;
  const subfolders = !!limits?.destinations.find(d => d.path === destination)?.subfolders;
  const [progress,setProgress] = useState({});
  const [outcomes,setOutcomes] = useState(new Map());
  const [message,setMessage] = useState('');
  const [busy,setBusy] = useState(false);
  const [finished,setFinished] = useState(false);
  const controller = useRef(null);
  const selected = useRef(new Map());

  useEffect(() => {
    const abort = new AbortController();
    fetch('/limits',{signal:abort.signal}).then(async response => {
      if (!response.ok) throw Error('Upload page unavailable');
      const data = await response.json();
      setLimits(data);
      if (!restore()) setPath(data.destinations[0]?.path ?? '');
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
  function addStream(link, name) {
    try {
      const url = new URL(link);
      if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw Error('Enter an http(s) stream link');
      name = name.replace(/\.m3u$/i,'');
      const file = new File(['#EXTM3U\n#EXTINF:-1,'+name.replace(/[\r\n]/g,' ')+'\n'+url.href+'\n'],name+'.m3u');
      select([{file,source:name+'.m3u'}]);
    } catch (e) { setMessage(e.message); return false; }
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
        <p>Share audio, video or stream links you have permission to distribute. The theater reviews each file before adding it to the library.</p>
      </CardFrame>
      <PublicLibrary path={path} open={setPath} destinations={limits?.destinations || []} />
      <Card title="Contribute" meta={destination === undefined ? '' : 'To ' + (destination || 'Top level')}>
        <form className="flex flex-col gap-3" onSubmit={send} onDragOver={e=>e.preventDefault()} onDrop={drop}>
          {limits?.enabled && !finished && destination === undefined &&
            <p>Open a folder that accepts uploads to contribute there.</p>}
          {limits?.enabled && !finished && destination !== undefined && <>
            <p>Choose files or drop them here. {subfolders && 'You can also drop a folder.'}</p>
            <label>Files <input type="file" multiple disabled={busy} onChange={pick}/></label>
            {subfolders && <label>Folder <input type="file" webkitdirectory="" multiple disabled={busy} onChange={pick}/></label>}
            {!session && <AddStream busy={busy} nameRequired add={addStream} />}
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
            {!session && <Button onClick={()=>{
              selected.current.delete(row.source);
              setRows(rows.filter(r=>r.source!==row.source));
            }}>Remove</Button>}
            {session && <progress aria-label={'Uploaded bytes for '+row.path} max={row.size} value={progress[row.source] || 0}/>}
            {outcomes.has(row.path.normalize('NFC')) && <span className="break-all text-sm">
              {outcomes.get(row.path.normalize('NFC'))}
            </span>}
          </div>)}
          {finished ? <Button onClick={reset}>New submission</Button>
            : busy ? <Button key="pause" onClick={()=>controller.current?.abort()}>Pause</Button>
            : <Button key="submit" type="submit" disabled={!limits?.enabled || !rows.length || destination === undefined}>{session?'Resume submission':'Submit files'}</Button>}
          {session && !busy && !finished && <Button onClick={()=>{
            if (window.confirm('Forget this submission in this tab? You will lose the resume link. Files already sent remain with the operator.')) reset();
          }}>Forget resume link</Button>}
          <p role="status">{message || (limits && !limits.enabled ? 'Uploads are disabled.' : '')}</p>
        </form>
      </Card>
    </div>
  </main>;
}
createRoot(document.getElementById('root')).render(<Upload/>);
