// The public page: the library browser, with uploads into folders that take
// them. Choosing or dropping files starts the upload at once; the operator
// approves each file before it plays. Unfinished uploads are remembered in
// this browser (never their bytes) and resume when the same files are chosen.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { PAGE_THEME_OPTIONS, getPageThemeClass } from '@mrr/themes/catalog.js';
import { themeGapClass } from '@mrr/themes/layout.js';
import { isMediaName } from '../server/storage/paths.mjs';
import { Button, Card, Bar, Input, Note, Fail, bytes } from './ui.jsx';
import { FolderPath, SearchInput, Pager, AddStream, join } from './library.jsx';
import { fold, within, parentOf, date, dropTarget, FolderTree, useSelection, sortEntries, FileTable, Facts, Panes } from './browser.jsx';
import { sendBatch, droppedFiles, newToken } from './uploader.js';
import './style.css';

const SAVED = 'rt2-uploads', NAME = 'rt2-name';
const saved = () => { try { return JSON.parse(localStorage.getItem(SAVED)) || []; } catch { return []; } };
const remember = (list) => localStorage.setItem(SAVED, JSON.stringify(list));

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

// Uploads in this browser: one batch per choice of files, sent one batch at a time.
function useUploads() {
  const [rows, setRows] = useState(() => saved().flatMap((b) => b.files.map((f) =>
    ({ key: b.token + f.source, batch: b.token, folder: b.folder, path: f.path, size: f.size, sent: 0, state: 'paused' }))));
  const queue = useRef(Promise.resolve()), current = useRef(null), held = useRef(new Map()), stopped = useRef(false);
  const update = (token, sources, patch) => setRows((r) => r.map((x) => x.batch === token && (!sources || sources.includes(x.key.slice(token.length))) ? { ...x, ...patch } : x));
  const forget = (token) => remember(saved().filter((b) => b.token !== token));

  function run(batch) {
    queue.current = queue.current.then(async () => {
      if (stopped.current) return;
      const controller = current.current = new AbortController();
      update(batch.token, null, { state: 'uploading', error: '' });
      try {
        const failures = await sendBatch({ base: '/submission', batch, files: held.current.get(batch.token), signal: controller.signal,
          progress: (source, sent) => update(batch.token, [source], { sent }),
          done: (path, state, error) => {
            const f = batch.files.find((x) => x.path.normalize('NFC') === path);
            if (f) update(batch.token, [f.source], error ? { state: 'failed', error }
              : { state: ['rejected', 'rejecting'].includes(state) ? 'declined' : state === 'published' ? 'added' : 'waiting', sent: f.size });
          } });
        if (!failures) { forget(batch.token); held.current.delete(batch.token); }
      } catch (e) {
        if (controller.signal.aborted) update(batch.token, null, { state: 'paused' });
        else if (e.creation && e.status >= 400 && e.status < 500) { forget(batch.token); update(batch.token, null, { state: 'failed', error: e.message }); }
        else update(batch.token, null, { state: 'paused', error: e.message });
      }
    });
  }
  // Start uploading files into a folder: [{file, source}] with source the path below it.
  function start(target, folder, items, name) {
    const batch = { token: newToken(), destination: target.destination, folder, name,
      files: items.map(({ file, source }) => ({ path: join(target.prefix, source), size: file.size, source })) };
    held.current.set(batch.token, new Map(items.map((x) => [x.source, x.file])));
    remember([...saved(), batch]);
    setRows((r) => [...r, ...batch.files.map((f) => ({ key: batch.token + f.source, batch: batch.token, folder, path: f.path, size: f.size, sent: 0, state: 'queued' }))]);
    stopped.current = false;
    run(batch);
  }
  // Continue paused batches; files chosen again replace the ones a reload forgot.
  function resume(items = []) {
    stopped.current = false;
    for (const batch of saved()) {
      const files = held.current.get(batch.token) || new Map();
      // A file picker reports only the name; a folder picker the path below it.
      const base = (p) => p.split('/').pop();
      for (const { file, source } of items) {
        const f = batch.files.find((x) => x.size === file.size && (x.source === source || base(x.source) === base(source)));
        if (f) files.set(f.source, file);
      }
      if (!files.size) continue;
      held.current.set(batch.token, files);
      update(batch.token, null, { state: 'queued' });
      run(batch);
    }
  }
  const stop = () => { stopped.current = true; current.current?.abort(); };
  const clear = () => setRows((r) => r.filter((x) => ['queued', 'uploading', 'paused'].includes(x.state)));
  const forgetPaused = () => { remember([]); held.current.clear(); setRows((r) => r.filter((x) => x.state !== 'paused')); };
  return { rows, start, resume, stop, clear, forgetPaused, needsFiles: rows.some((x) => x.state === 'paused' && !held.current.has(x.batch)) };
}

const STATE = { queued: 'Queued', paused: 'Paused', waiting: 'Waiting for approval', added: 'Added', declined: 'Declined by the operator' };

function UploadList({ u }) {
  if (!u.rows.length) return null;
  const active = u.rows.some((x) => ['queued', 'uploading'].includes(x.state)), paused = u.rows.some((x) => x.state === 'paused');
  return <section aria-label="Your uploads" className="surface p-2 text-sm">
    <div className="flex flex-wrap items-center gap-2 mb-1">
      <strong className="mr-auto">Your uploads</strong>
      {active && <Button onClick={u.stop}>Stop</Button>}
      {paused && !active && !u.needsFiles && <Button onClick={() => u.resume()}>Resume</Button>}
      {!active && <Button onClick={u.clear}>Clear finished</Button>}
    </div>
    {u.needsFiles && <div className="mb-1">
      <Note>The page was reloaded. Choose the same files again to continue, or forget them.</Note>
      <div className="flex flex-wrap gap-2 mt-1">
        <label className="button-dark px-2 py-1 cursor-pointer">Choose files again<input type="file" multiple hidden aria-label="Choose files again"
          onChange={(e) => { u.resume(Array.from(e.target.files, (file) => ({ file, source: file.webkitRelativePath || file.name }))); e.target.value = ''; }} /></label>
        <Button onClick={u.forgetPaused}>Forget</Button>
      </div>
    </div>}
    <ul className="divide-y divide-neutral-700">{u.rows.map((x) => <li key={x.key} className="py-1">
      <div className="flex justify-between gap-2"><span className="break-all">{x.path}</span>
        <span className={'whitespace-nowrap ' + (x.state === 'failed' || x.state === 'declined' ? 'text-amber-300' : x.state === 'waiting' || x.state === 'added' ? 'text-green-300' : 'text-slate-400')}>
          {x.state === 'uploading' ? Math.floor(100 * x.sent / x.size) + '%' : STATE[x.state] || 'Failed'}</span></div>
      {x.state === 'uploading' && <Bar value={x.sent} max={x.size} label={'Uploaded bytes for ' + x.path} />}
      {x.error && <p className="text-xs text-amber-300 break-words">{x.error}</p>}
      <span className="text-xs text-slate-400">{x.folder || 'Top level'} · {bytes(x.size)}</span>
    </li>)}</ul>
  </section>;
}

// What can be uploaded where the contributor is: a bar on folders that take uploads.
function UploadBar({ path, target, destinations, limits, open, add, name, setName, setError }) {
  const [stream, setStream] = useState(false);
  if (!target) return destinations.length ? <div className="surface p-2 text-sm flex flex-wrap items-center gap-2">
    <span className="text-slate-400">Uploads go into</span>
    {destinations.map((d) => <Button key={d.path} onClick={() => open(d.path)}>{d.path || 'Top level'}</Button>)}
  </div> : <Note>Uploads are closed.</Note>;
  const pick = (e) => { add(Array.from(e.target.files, (file) => ({ file, source: file.webkitRelativePath || file.name }))); e.target.value = ''; };
  function addStream(link, title) {
    try {
      const url = new URL(link);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('Enter an http(s) stream link');
      title = title.replace(/\.m3u$/i, '');
      add([{ file: new File(['#EXTM3U\n#EXTINF:-1,' + title.replace(/[\r\n]/g, ' ') + '\n' + url.href + '\n'], title + '.m3u'), source: title + '.m3u' }]);
      setStream(false);
    } catch (e) { setError(e.message); return false; }
  }
  const limit = [limits.limitFileSize && 'up to ' + bytes(limits.maxFileMB * 1e6) + ' a file', limits.limitBatchSize && bytes(limits.maxBatchMB * 1e6) + ' at a time'].filter(Boolean).join(', ');
  return <div className="border border-sky-700 bg-sky-950/40 rounded p-2 flex flex-col gap-2">
    <div className="flex flex-wrap items-center gap-2">
      <strong className="mr-auto break-all">Upload to {path || 'Top level'}</strong>
      <label className="button-dark px-2 py-1 cursor-pointer">Choose files<input type="file" multiple hidden aria-label="Choose files" onChange={pick} /></label>
      {target.folders && <label className="button-dark px-2 py-1 cursor-pointer">Choose a folder<input type="file" webkitdirectory="" multiple hidden aria-label="Choose a folder" onChange={pick} /></label>}
      <Button aria-expanded={stream} onClick={() => setStream(!stream)}>Add a stream link</Button>
    </div>
    {stream && <AddStream nameRequired add={addStream} />}
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-slate-400 hidden sm:inline">Or drop files here.</span>
      <label className="flex items-center gap-1 ml-auto"><span className="text-slate-400">Your name</span>
        <Input aria-label="Your name" placeholder="shown in chat" maxLength={40} value={name} onChange={setName} /></label>
    </div>
    <Note>Audio, video and stream files{limit && ', ' + limit}. The operator approves each upload before it plays.</Note>
  </div>;
}

function Library({ limits }) {
  const destinations = limits?.destinations || [];
  const [path, setPath] = useState(() => saved().at(-1)?.folder ?? '');
  const [query, setQuery] = useState(''), [offset, setOffset] = useState(0);
  const [page, setPage] = useState(null), [failed, setFailed] = useState(false), [tick, setTick] = useState(0);
  const [sort, setSort] = useState({ key: 'name', dir: 1 });
  const [preview, setPreview] = useState(false), [error, setError] = useState('');
  const [name, setNameState] = useState(() => localStorage.getItem(NAME) || '');
  const setName = (v) => { setNameState(v); localStorage.setItem(NAME, v); };
  const uploads = useUploads();
  const open = (next) => { setPath(next); setQuery(''); setOffset(0); setError(''); };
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
      return setError(folder + ' takes files, not folders.');
    if (media.length > 1000) return setError('Choose at most 1000 files at a time.');
    setError(skipped ? 'Skipped ' + skipped + ' file' + (skipped === 1 ? '' : 's') + ' that are not audio, video or stream files.' : '');
    if (media.length) uploads.start(into, folder, media, name.trim());
  }
  const onto = (folder, transfer) => accepts(folder) && transfer.files?.length &&
    droppedFiles(transfer).then((items) => { open(folder); add(folder, items); }, (e) => setError(e.message));
  const list = useCallback(listFolders, [tick]);
  const columns = [
    ['name', 'Name', (e) => e.pending
      ? <><span className="italic text-slate-400">{e.name}</span><span className="text-xs text-amber-300"> · waiting for approval{e.by ? ' · from ' + e.by : ''}</span></>
      : <>{e.name}{e.directory && marked(join(path, e.name)) && <span className="text-xs text-sky-300"> · uploads</span>}</>],
    ['size', 'Size', (e) => e.directory ? '' : bytes(e.size)],
    ['modified', 'Modified', (e) => date(e.modified)],
  ];
  return <Panes
    tree={<div className="hidden lg:block"><Card title="Folders"><FolderTree list={list} current={path} select={open} drop={onto} tick={tick}
      mark={(folder) => folder && marked(folder) && <span className="text-xs text-sky-300"> · uploads</span>} /></Card></div>}
    main={<Card title={path || 'Library'} meta={page ? page.total + (page.total === 1 ? ' file' : ' files') + (query ? ' found' : '') : ''}>
      <div className="flex flex-col gap-2" {...dropTarget(path, onto)}>
        <div className="flex flex-wrap items-center gap-2">
          <Button aria-label="Up one folder" disabled={!path} onClick={() => open(parentOf(path))}>↑</Button>
          <FolderPath path={path} open={open} />
        </div>
        {limits && <UploadBar path={path} target={target} destinations={destinations} limits={limits} open={open} name={name} setName={setName}
          setError={setError} add={(items) => add(path, items)} />}
        <Fail>{error}</Fail>
        <UploadList u={uploads} />
        <SearchInput value={query} onChange={(q) => { setQuery(q); setOffset(0); }} placeholder={'Search ' + (path || 'the library')} />
        {failed ? <div role="alert">Library unavailable. <Button onClick={() => setTick((n) => n + 1)}>Retry</Button></div>
          : !page && <p role="status">Loading…</p>}
        <div className="overflow-x-auto">
          <FileTable entries={entries} columns={columns} sort={sort} setSort={setSort}
            activate={(e) => e.directory ? open(join(path, e.name)) : (selection.only(e.key), setPreview(!!e.id))}
            selection={{ ...selection, click: (ev, e) => {
              // One tap opens a folder; on a narrow screen a file's details are below the list.
              if (e.directory && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) return open(join(path, e.name));
              selection.click(ev, e); setPreview(false);
              if (innerWidth < 1024) requestAnimationFrame(() => document.getElementById('details')?.scrollIntoView({ behavior: 'smooth' }));
            } }}
            rowProps={(e) => e.directory ? dropTarget(join(path, e.name), onto) : {}}>
            {page && !entries.length && <p className="text-sm p-2 text-slate-400">{query ? 'No matching files.' : 'Nothing here yet.'}</p>}
          </FileTable>
        </div>
        {page && <Pager offset={offset} pageSize={page.pageSize} total={page.total} setOffset={setOffset} />}
      </div>
    </Card>}
    details={<div id="details"><Card title="Details">
      <div className="flex flex-col gap-3 text-sm">
        {selection.chosen.length > 1 ? <p>{selection.chosen.length} items selected · {bytes(selection.chosen.reduce((n, e) => n + (e.size || 0), 0))}</p>
          : one ? <Facts rows={[['Name', one.name.split('/').pop()], ['Path', join(path, one.name)], ['Size', !one.directory && bytes(one.size)],
            ['Modified', date(one.modified)], ['From', one.by], ['Uploads', one.directory && accepts(join(path, one.name)) && 'Accepted here']]} />
          : <p>{path || 'Library'}{target ? ' · takes uploads' : ''}</p>}
        {one?.directory && <Button onClick={() => open(join(path, one.name))}>Open</Button>}
        {one?.id && (preview
          ? <video className="w-full" controls autoPlay preload="metadata" aria-label={'Preview ' + one.name} src={'/download/' + one.id} />
          : <Button onClick={() => setPreview(true)}>Preview</Button>)}
        {one?.id && <a className="button-dark px-2 py-1 text-center" href={'/download/' + one.id} aria-label={'Download ' + one.name}>Download</a>}
        {one?.pending ? <Note>Waiting for the operator’s approval. It can be played and downloaded once approved.</Note>
          : one && !one.directory && !one.id && <Note>Downloads are off for this file.</Note>}
      </div>
    </Card></div>} />;
}

function Page() {
  const [theme, setTheme] = useState(() => localStorage.getItem('rt2-theme') || 'black');
  const [limits, setLimits] = useState(null), [error, setError] = useState('');
  useEffect(() => {
    fetch('/limits').then(async (r) => { if (!r.ok) throw Error('Library unavailable'); setLimits(await r.json()); })
      .catch((e) => setError(e.message));
  }, []);
  return <main className={getPageThemeClass(theme) + ' min-h-screen p-1 sm:p-2 text-slate-100'}>
    <div className={'max-w-7xl mx-auto flex flex-col ' + themeGapClass}>
      <CardFrame title="Theater library" bodyClassName="p-2" actions={
        <select aria-label="Theme" className="field-input" value={theme} onChange={(e) => {
          setTheme(e.target.value); localStorage.setItem('rt2-theme', e.target.value);
        }}>{PAGE_THEME_OPTIONS.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}</select>}>
        <p className="text-sm">Browse what the theater plays, and add to it: open a folder that takes uploads and put your files in.
          Only share media you have permission to share.</p>
      </CardFrame>
      <Fail>{error}</Fail>
      <Library limits={limits} />
    </div>
  </main>;
}
createRoot(document.getElementById('root')).render(<Page />);
