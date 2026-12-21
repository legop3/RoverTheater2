// The public page: the library browser filling the window, with uploads into
// folders that take them. Choosing or dropping files starts the upload at
// once; the operator approves each file before it plays. A file chosen again
// after a reload resumes where it stopped.
import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { getPageThemeClass } from '@mrr/themes/catalog.js';
import { isMediaName } from '../server/storage/paths.mjs';
import { Button, Input, Note, Fail, bytes } from './ui.jsx';
import { FolderPath, SearchInput, Pager, AddStream, join } from './library.jsx';
import { fold, within, parentOf, date, FolderTree, useSelection, sortEntries, FileTable, Facts, Explorer, UploadTray, useWindowDrop } from './browser.jsx';
import { useUploads, droppedFiles, pickedFiles } from './uploads.js';
import './style.css';

const NAME = 'rt2-name';

const catalog = async (params, signal) => {
  const response = await fetch('/catalog?' + new URLSearchParams(params), { signal });
  if (!response.ok) throw Error('Library unavailable');
  return response.json();
};
const listFolders = async (path) => (await catalog({ path })).folders;
const SORT_VALUE = (e, key) => key === 'size' ? e.size ?? -1 : key === 'modified' ? e.modified || '' : e.name.toLowerCase();

// The contribution folder a library folder uploads into, and the path below it.
function uploadTarget(destinations, path) {
  const d = destinations.find((x) => fold(x.path) === fold(path))
    || destinations.find((x) => x.subfolders && within(x.path, path));
  return d && { destination: d.path, prefix: path.slice(d.path.length).replace(/^\//, ''), folders: d.subfolders };
}

function Library({ limits, error: unavailable }) {
  const destinations = limits?.destinations || [];
  const [path, setPath] = useState('');
  const [query, setQuery] = useState(''), [offset, setOffset] = useState(0);
  const [page, setPage] = useState(null), [failed, setFailed] = useState(false), [tick, setTick] = useState(0);
  const [sort, setSort] = useState({ key: 'name', dir: 1 });
  const [preview, setPreview] = useState(false), [error, setError] = useState(''), [stream, setStream] = useState(false);
  const [name, setNameState] = useState(() => localStorage.getItem(NAME) || '');
  const setName = (v) => { setNameState(v); localStorage.setItem(NAME, v); };
  const uploads = useUploads('/files', { reviewed: true, onArrived: () => setTick((n) => n + 1) });
  const open = (next) => { setPath(next); setQuery(''); setOffset(0); setError(''); setStream(false); };
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    const timer = setTimeout(() => catalog({ path, q: query, offset }, controller.signal)
      .then((data) => !controller.signal.aborted && setPage(data), () => !controller.signal.aborted && setFailed(true)), 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [path, query, offset, tick]);
  const entries = sortEntries([
    ...(query ? [] : page?.folders || []).map((n) => ({ key: 'd:' + n, name: n, directory: true })),
    ...(page?.items || []).map((item, i) => ({ key: (item.pending ? 'g:' : 'f:') + (item.id || i + ':' + item.name), ...item })),
  ], sort, SORT_VALUE);
  const selection = useSelection(entries);
  useEffect(() => { selection.clear(); setPreview(false); }, [path, query, offset]);
  const one = selection.chosen.length === 1 ? selection.chosen[0] : null;
  const target = uploadTarget(destinations, path);
  const accepts = (folder) => !!uploadTarget(destinations, folder);
  // Mark folders that take uploads only when some do not.
  const everywhere = destinations.some((d) => d.path === '' && d.subfolders);
  const marked = (folder) => !everywhere && accepts(folder);

  // Upload into a folder: media only; folders only where the operator allows them.
  function add(folder, items) {
    const into = uploadTarget(destinations, folder);
    if (!into || !items.length) return;
    const media = items.filter(({ source }) => isMediaName(source));
    const skipped = items.length - media.length;
    if (!into.folders && media.some(({ source }) => source.includes('/')))
      return setError((folder || 'Top level') + ' takes files, not folders.');
    if (media.length > 1000) return setError('Choose at most 1000 files at a time.');
    setError(skipped ? 'Skipped ' + skipped + ' file' + (skipped === 1 ? '' : 's') + ' that are not audio, video or stream files.' : '');
    const refused = uploads.add({ destination: into.destination, prefix: into.prefix, folder, by: name.trim() }, media);
    if (refused.length) setError(refused.join(' · '));
  }
  const refuses = (folder) => !limits ? 'Uploads are unavailable'
    : !destinations.length ? 'Uploads are closed'
    : accepts(folder) ? '' : (folder || 'Top level') + ' does not take uploads';
  const overlay = useWindowDrop(path, refuses, (folder, transfer) =>
    droppedFiles(transfer).then((items) => { open(folder); add(folder, items); }, (e) => setError(e.message)));
  const pick = (e) => { add(path, pickedFiles(e.target)); e.target.value = ''; };
  function addStream(link, title) {
    try {
      const url = new URL(link);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('Enter an http(s) stream link');
      title = title.replace(/\.m3u$/i, '');
      add(path, [{ file: new File(['#EXTM3U\n#EXTINF:-1,' + title.replace(/[\r\n]/g, ' ') + '\n' + url.href + '\n'], title + '.m3u'), source: title + '.m3u' }]);
      setStream(false);
    } catch (e) { setError(e.message); return false; }
  }
  const limit = limits && ['Audio, video and stream files', limits.limitFileSize && 'up to ' + bytes(limits.maxFileMB * 1e6) + ' a file',
    limits.limitBatchSize && bytes(limits.maxBatchMB * 1e6) + ' at a time'].filter(Boolean).join(', ');
  const list = useCallback(listFolders, [tick]);
  const columns = [
    ['name', 'Name', (e) => e.pending
      ? <><span className="italic text-slate-400">{e.name}</span><span className="text-xs text-amber-300"> · waiting for approval{e.by ? ' · from ' + e.by : ''}</span></>
      : <>{e.name}{e.directory && marked(join(path, e.name)) && <span className="text-xs text-sky-300"> · uploads</span>}</>],
    ['size', 'Size', (e) => e.directory ? '' : bytes(e.size)],
    ['modified', 'Modified', (e) => date(e.modified)],
  ];
  const toolbar = <>
    <Button aria-label="Up one folder" disabled={!path} onClick={() => open(parentOf(path))}>↑</Button>
    <div className="min-w-0 mr-auto"><FolderPath path={path} open={open} /></div>
    <div className="w-full sm:w-64"><SearchInput value={query} onChange={(q) => { setQuery(q); setOffset(0); }} placeholder={'Search ' + (path || 'the library')} /></div>
    {target ? <>
      <label className="button-dark px-2 py-1 cursor-pointer" title={limit}>Choose files<input type="file" multiple hidden aria-label="Choose files" onChange={pick} /></label>
      {target.folders && <label className="button-dark px-2 py-1 cursor-pointer" title={limit}>Choose a folder<input type="file" webkitdirectory="" multiple hidden aria-label="Choose a folder" onChange={pick} /></label>}
      <Button aria-expanded={stream} onClick={() => setStream(!stream)}>Add a stream link</Button>
      <Input aria-label="Your name" placeholder="Your name" title="Shown in chat with your uploads" maxLength={40} value={name} onChange={setName} />
    </> : destinations.length > 0 && <span className="flex flex-wrap items-center gap-1 text-sm"><span className="text-slate-400">Uploads go into</span>
      {destinations.map((d) => <Button key={d.path} onClick={() => open(d.path)}>{d.path || 'Top level'}</Button>)}</span>}
    {stream && target && <div className="w-full"><AddStream nameRequired add={addStream} /></div>}
    {(error || unavailable) && <div className="w-full"><Fail>{error || unavailable}</Fail></div>}
  </>;
  const details = selection.chosen.length > 0 && <div className="flex flex-col gap-3">
    {selection.chosen.length > 1 ? <p>{selection.chosen.length} items selected · {bytes(selection.chosen.reduce((n, e) => n + (e.size || 0), 0))}</p>
      : <Facts rows={[['Name', one.name.split('/').pop()], ['Path', join(path, one.name)], ['Size', !one.directory && bytes(one.size)],
        ['Modified', date(one.modified)], ['From', one.by], ['Uploads', one.directory && accepts(join(path, one.name)) && 'Accepted here']]} />}
    {one?.directory && <Button onClick={() => open(join(path, one.name))}>Open</Button>}
    {one?.id && (preview
      ? <video className="w-full" controls autoPlay preload="metadata" aria-label={'Preview ' + one.name} src={'/download/' + one.id} />
      : <Button onClick={() => setPreview(true)}>Preview</Button>)}
    {one?.id && <a className="button-dark px-2 py-1 text-center" href={'/download/' + one.id} aria-label={'Download ' + one.name}>Download</a>}
    {one?.pending ? <Note>Waiting for the operator’s approval.</Note>
      : one && !one.directory && !one.id && <Note>Downloads are off for this file.</Note>}
  </div>;
  return <Explorer toolbar={toolbar} overlay={overlay} tray={<UploadTray uploads={uploads} />}
    details={details} close={selection.clear}
    tree={<FolderTree list={list} current={path} select={open} tick={tick}
      mark={(folder) => folder && marked(folder) && <span className="text-xs text-sky-300"> · uploads</span>} />}
    list={<>
      {failed ? <div role="alert" className="p-2">Library unavailable. <Button onClick={() => setTick((n) => n + 1)}>Retry</Button></div>
        : !page && <p role="status" className="p-2">Loading…</p>}
      <FileTable entries={entries} columns={columns} sort={sort} setSort={setSort} folder={(e) => join(path, e.name)}
        activate={(e) => e.directory ? open(join(path, e.name)) : (selection.only(e.key), setPreview(!!e.id))}
        selection={{ ...selection, click: (ev, e) => {
          // One click opens a folder; ctrl and shift select it.
          if (e.directory && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) return open(join(path, e.name));
          selection.click(ev, e); setPreview(false);
        } }}>
        {page && !entries.length && <p className="text-sm p-2 text-slate-400">{query ? 'No matching files.' : 'Nothing here yet.'}</p>}
      </FileTable>
      {page && <div className="p-2"><Pager offset={offset} pageSize={page.pageSize} total={page.total} setOffset={setOffset} /></div>}
    </>} />;
}

function Page() {
  const [limits, setLimits] = useState(null), [error, setError] = useState('');
  useEffect(() => {
    fetch('/limits').then(async (r) => { if (!r.ok) throw Error('Library unavailable'); setLimits(await r.json()); })
      .catch((e) => setError(e.message));
  }, []);
  return <main className={getPageThemeClass('black') + ' min-h-screen p-1 text-slate-100'}>
    <Library limits={limits} error={error} />
  </main>;
}
createRoot(document.getElementById('root')).render(<Page />);
