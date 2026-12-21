// The public page: the library browser, with uploads into folders that take
// them. Choosing or dropping files starts the upload at once; the operator
// approves each file before it plays. A file chosen again after a reload
// resumes where it stopped.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { getPageThemeClass } from '@mrr/themes/catalog.js';
import { themeGapClass } from '@mrr/themes/layout.js';
import { isMediaName } from '../server/storage/paths.mjs';
import { Button, Card, Bar, Input, Note, Fail, bytes } from './ui.jsx';
import { FolderPath, SearchInput, Pager, AddStream, join } from './library.jsx';
import { fold, within, parentOf, date, dropTarget, FolderTree, useSelection, sortEntries, FileTable, Facts, Panes } from './browser.jsx';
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

const STATE = { queued: 'Queued', paused: 'Paused', waiting: 'Waiting for approval', added: 'Added', failed: 'Failed' };
const rate = (n) => n ? bytes(n) + '/s' : '';

function UploadList({ u }) {
  if (!u.files.length) return null;
  const failed = u.files.some((x) => x.state === 'failed'), paused = u.files.some((x) => x.state === 'paused');
  return <section aria-label="Your uploads" className="surface p-2 text-sm">
    <div className="flex flex-wrap items-center gap-2 mb-1">
      <strong className="mr-auto">Your uploads</strong>
      {u.active && <Button onClick={u.pause}>Pause</Button>}
      {paused && <Button onClick={u.resume}>Resume</Button>}
      {failed && <Button onClick={u.retry}>Retry</Button>}
      <Button onClick={u.clear}>Clear finished</Button>
    </div>
    <ul className="divide-y divide-neutral-700">{u.files.map((x) => <li key={x.id} className="py-1">
      <div className="flex justify-between gap-2"><span className="break-all">{x.path}</span>
        <span className={'whitespace-nowrap ' + (x.state === 'failed' ? 'text-amber-300' : x.state === 'waiting' || x.state === 'added' ? 'text-green-300' : 'text-slate-400')}>
          {x.state === 'uploading' ? Math.floor(100 * x.sent / x.size) + '% ' + rate(x.speed) : STATE[x.state]}</span></div>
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
  const pick = (e) => { add(pickedFiles(e.target)); e.target.value = ''; };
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
  const [path, setPath] = useState('');
  const [query, setQuery] = useState(''), [offset, setOffset] = useState(0);
  const [page, setPage] = useState(null), [failed, setFailed] = useState(false), [tick, setTick] = useState(0);
  const [sort, setSort] = useState({ key: 'name', dir: 1 });
  const [preview, setPreview] = useState(false), [error, setError] = useState('');
  const [name, setNameState] = useState(() => localStorage.getItem(NAME) || '');
  const setName = (v) => { setNameState(v); localStorage.setItem(NAME, v); };
  const uploads = useUploads('/files', { reviewed: true, onArrived: () => setTick((n) => n + 1) });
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
    const refused = uploads.add({ destination: into.destination, prefix: into.prefix, folder, by: name.trim() }, media);
    if (refused.length) setError(refused.join(' · '));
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
  const [limits, setLimits] = useState(null), [error, setError] = useState('');
  useEffect(() => {
    fetch('/limits').then(async (r) => { if (!r.ok) throw Error('Library unavailable'); setLimits(await r.json()); })
      .catch((e) => setError(e.message));
  }, []);
  return <main className={getPageThemeClass('black') + ' min-h-screen p-1 sm:p-2 text-slate-100'}>
    <div className={'max-w-7xl mx-auto flex flex-col ' + themeGapClass}>
      <CardFrame title="Theater library" bodyClassName="p-2">
        <p className="text-sm">Browse what the theater plays, and add to it: open a folder that takes uploads and put your files in.
          Only share media you have permission to share.</p>
      </CardFrame>
      <Fail>{error}</Fail>
      <Library limits={limits} />
    </div>
  </main>;
}
createRoot(document.getElementById('root')).render(<Page />);
