// Public contribution page. Keep the capability and manifest in this tab so a
// reload can resume without exposing operator settings or persisting media bytes.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { Button, Card, bytes } from './ui.jsx';
import { FolderPath, SearchInput, Pager, AddStream, join } from './library.jsx';
import { fold, within, parentOf, date, dropTarget, FolderTree, useSelection, sortEntries, FileTable, Facts, Panes } from './browser.jsx';
import { PAGE_THEME_OPTIONS, getPageThemeClass } from '@mrr/themes/catalog.js';
import { themeGapClass } from '@mrr/themes/layout.js';
import { sendBatch, droppedFiles, newToken } from './uploader.js';
import './style.css';

const storageKey = 'rt2-submission';

function restore() {
  try { return JSON.parse(sessionStorage.getItem(storageKey)); } catch { return null; }
}

const catalog = async (params, signal) => {
  const response = await fetch('/catalog?' + new URLSearchParams(params), { signal });
  if (!response.ok) throw Error('Library unavailable');
  return response.json();
};
const listFolders = async (path) => (await catalog({ path })).folders;
const SORT_VALUE = (e, key) => key === 'size' ? e.size ?? -1 : key === 'modified' ? e.modified || '' : e.name.toLowerCase();

// The operator's browser over the public tree: folders listed publicly and
// folders that accept uploads. Downloads and previews where the operator allows them.
function PublicLibrary({ path, open, destinations, drop }) {
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [sort, setSort] = useState({ key: 'name', dir: 1 });
  const [preview, setPreview] = useState(false);
  useEffect(() => { setQuery(''); setOffset(0); }, [path]);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    const timer = setTimeout(() => catalog({ path, q: query, offset }, controller.signal)
      .then((data) => !controller.signal.aborted && setPage(data), () => !controller.signal.aborted && setFailed(true)), 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [path, query, offset, retry]);
  const accepts = (folder) => destinations.some((d) => within(folder, d.path));
  const entries = sortEntries([
    ...(query ? [] : page?.folders || []).map((name) => ({ key: 'd:' + name, name, directory: true })),
    ...(page?.items || []).map((item, i) => ({ key: 'f:' + (item.id || i + ':' + item.name), ...item })),
  ], sort, SORT_VALUE);
  const selection = useSelection(entries);
  useEffect(() => { selection.clear(); setPreview(false); }, [path, query, offset]);
  const one = selection.chosen.length === 1 ? selection.chosen[0] : null;
  const activate = (e) => e.directory ? open(join(path, e.name)) : (selection.only(e.key), setPreview(!!e.id));
  const list = useCallback(listFolders, [retry]);
  const mark = (folder) => folder && accepts(folder) && <span className="text-xs text-slate-400"> · uploads</span>;
  const onto = (folder, transfer) => accepts(folder) && transfer.files?.length && drop(folder, transfer);
  const columns = [
    ['name', 'Name', (e) => <>{e.name}{e.directory && accepts(join(path, e.name)) && <span className="text-xs text-slate-400"> · accepts uploads</span>}</>],
    ['size', 'Size', (e) => e.directory ? '' : bytes(e.size)],
    ['modified', 'Modified', (e) => date(e.modified)],
  ];
  return <Panes
    tree={<Card title="Folders"><FolderTree list={list} current={path} select={open} drop={onto} tick={retry} mark={mark} /></Card>}
    main={<Card title={path || 'Library'} meta={page ? page.total + (page.total === 1 ? ' file' : ' files') + (query ? ' found' : ' here') : ''}>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button aria-label="Up one folder" disabled={!path} onClick={() => open(parentOf(path))}>↑</Button>
          <FolderPath path={path} open={open} />
        </div>
        <SearchInput value={query} onChange={(q) => { setQuery(q); setOffset(0); }} placeholder={'Search ' + (path || 'the library')} />
        {failed ? <div role="alert">Library unavailable. <Button onClick={() => setRetry((n) => n + 1)}>Retry</Button></div>
          : !page && <p role="status">Loading…</p>}
        <FileTable entries={entries} columns={columns} sort={sort} setSort={setSort} activate={activate}
          selection={{ ...selection, click: (ev, e) => { selection.click(ev, e); setPreview(false); } }}
          rowProps={(e) => e.directory ? dropTarget(join(path, e.name), onto) : {}} background={dropTarget(path, onto)}>
          {page && !entries.length && <p className="text-sm p-2">{query ? 'No matching files.' : 'Folder is empty.'}</p>}
          <p className="text-xs text-slate-400 mt-2">Click to select, double-click to open.
            {destinations.length > 0 && ' Drop files on a folder that accepts uploads to contribute there.'}</p>
        </FileTable>
        {page && <Pager offset={offset} pageSize={page.pageSize} total={page.total} setOffset={setOffset} />}
      </div>
    </Card>}
    details={<Card title="Details">
      <div className="flex flex-col gap-3 text-sm">
        {selection.chosen.length > 1 ? <p>{selection.chosen.length} items selected · {bytes(selection.chosen.reduce((n, e) => n + (e.size || 0), 0))}</p>
          : one ? <Facts rows={[['Name', one.name.split('/').pop()], ['Path', join(path, one.name)], ['Size', !one.directory && bytes(one.size)],
            ['Modified', date(one.modified)], ['Uploads', one.directory && accepts(join(path, one.name)) && 'Accepted here']]} />
          : <p>{path || 'Library'}{accepts(path) ? ' · accepts uploads' : ''}</p>}
        {one?.id && (preview
          ? <video className="w-full" controls autoPlay preload="metadata" aria-label={'Preview ' + one.name} src={'/download/' + one.id} />
          : <Button onClick={() => setPreview(true)}>Preview</Button>)}
        {one?.id && <a className="button-dark px-2 py-1 text-center" href={'/download/' + one.id} aria-label={'Download ' + one.name}>Download</a>}
        {one && !one.directory && !one.id && <p className="text-xs text-slate-400">The operator has not allowed downloads here.</p>}
      </div>
    </Card>} />;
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

  // Files dropped on the form or on a library folder that accepts them.
  async function drop(transfer, folder) {
    if (busy || finished) return;
    if (folder !== undefined && !session) setPath(folder);
    try {
      select(await droppedFiles(transfer));
    } catch (e) { setMessage(e.message); }
  }

  async function send(event) {
    event.preventDefault();
    if (controller.current || !rows.length) return;
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true); setMessage(''); setOutcomes(new Map());
    try {
      let batch = session;
      if (!batch) {
        batch = {token:newToken(),destination,files:rows};
        sessionStorage.setItem(storageKey,JSON.stringify(batch));
        setSession(batch);
      }
      let rejected = 0;
      let failures;
      try {
        failures = await sendBatch({ base:'/submission', batch, files:selected.current, signal:abort.signal,
          progress:(source,value) => setProgress(prev => ({...prev,[source]:value})),
          done:(path,state,error) => {
            const declined = !error && ['rejected','rejecting'].includes(state);
            if (declined) rejected++;
            setOutcomes(previous => new Map(previous).set(path, error ||
              (declined ? 'Declined by the operator' : state === 'published' ? 'Published' : 'Submitted for review')));
          } });
      } catch (e) {
        if (e.creation && (e.status === 400 || e.status === 413)) {
          sessionStorage.removeItem(storageKey);
          setSession(null);
        }
        throw e;
      }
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
    <div className={'max-w-7xl mx-auto flex flex-col '+themeGapClass}>
      <CardFrame title="Media contributions" bodyClassName="p-3" actions={
        <select aria-label="Theme" className="field-input" value={theme} onChange={e=>{
          setTheme(e.target.value);localStorage.setItem('rt2-theme',e.target.value);
        }}>{PAGE_THEME_OPTIONS.map(t=><option key={t.key} value={t.key}>{t.label}</option>)}</select>}>
        <p>Share audio, video or stream links you have permission to distribute. The theater reviews each file before adding it to the library.</p>
      </CardFrame>
      <PublicLibrary path={path} open={setPath} destinations={limits?.destinations || []} drop={(folder, transfer) => drop(transfer, folder)} />
      <div className="max-w-2xl w-full mx-auto"><Card title="Contribute" meta={destination === undefined ? '' : 'To ' + (destination || 'Top level')}>
        <form className="flex flex-col gap-3" onSubmit={send} onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();drop(e.dataTransfer);}}>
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
      </Card></div>
    </div>
  </main>;
}
createRoot(document.getElementById('root')).render(<Upload/>);
