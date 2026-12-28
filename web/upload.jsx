// The public page: the whole library in the shared file manager, with uploads
// into every writable folder. Choosing or dropping files starts the upload at
// once; the operator approves each file before it plays (PLAN.md 1.5).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { getPageThemeClass } from '@mrr/themes/catalog.js';
import { Button, Input, Note, Fail, bytes } from './ui.jsx';
import { AddStream } from './library.jsx';
import { fold, within, join, date } from './browser/format.js';
import { Facts } from './browser/dialog.jsx';
import { FileManager } from './browser/file-manager.jsx';
import { UploadTray } from './browser/upload-tray.jsx';
import { useFolder, usePages } from './browser/folder.js';
import { useWindowDrop } from './browser/window-drop.jsx';
import { useUploads, droppedFiles, pickedFiles } from './uploads.js';
import './style.css';

const NAME = 'rt2-name';

const catalog = async (params, signal) => {
  const response = await fetch('/catalog?' + new URLSearchParams(params), { signal });
  if (!response.ok) throw Error('Library unavailable');
  return response.json();
};
// Every page of a folder or a search: folders come with the first.
const page = (path, q) => async (offset, signal) => {
  const data = await catalog({ path, q, offset: offset || 0 }, signal);
  const next = (offset || 0) + data.pageSize;
  return { folders: data.folders, items: data.items, next: next < data.total ? next : null };
};
const listFolders = async (path) => (await catalog({ path })).folders;

// The contribution folder a library folder uploads into, and the path below it.
function uploadTarget(destinations, path) {
  const d =
    destinations.find((x) => fold(x.path) === fold(path)) ||
    destinations.find((x) => within(x.path, path));
  return d && { destination: d.path, prefix: path.slice(d.path.length).replace(/^\//, '') };
}

function Library({ limits, error: unavailable }) {
  const destinations = limits?.destinations || [];
  const [path, open] = useFolder();
  const [query, setQuery] = useState('');
  const [listing, reload] = usePages(page(path, query.trim()), [path, query.trim()]);
  const [tick, setTick] = useState(0);
  const [preview, setPreview] = useState(null),
    [error, setError] = useState(''),
    [stream, setStream] = useState(false);
  const [name, setNameState] = useState(() => localStorage.getItem(NAME) || '');
  const setName = (v) => {
    setNameState(v);
    localStorage.setItem(NAME, v);
  };
  const refresh = () => {
    reload();
    setTick((n) => n + 1);
  };
  const uploads = useUploads('/files', { reviewed: true, onArrived: refresh });
  const filePicker = useRef(null),
    folderPicker = useRef(null);
  useEffect(() => {
    setQuery('');
    setError('');
    setStream(false);
    setPreview(null);
  }, [path]);

  const target = uploadTarget(destinations, path);
  const accepts = (folder) => !!uploadTarget(destinations, folder);
  // Mark folders that take uploads only when some do not.
  const everywhere = destinations.some((d) => d.path === '');
  const marked = (folder) => !everywhere && accepts(folder);
  const entries = [
    ...(query.trim() ? [] : listing.folders || []).map((n) => ({
      key: 'd:' + n,
      name: n,
      directory: true,
      notes: marked(join(path, n)) ? ['uploads'] : [],
    })),
    ...listing.items.map((item, i) =>
      item.pending
        ? { key: 'g:' + i + ':' + item.name, ...item, ghost: true, notes: ['waiting for approval'] }
        : { key: 'f:' + item.id, ...item },
    ),
  ];

  // Upload files and folders into a folder.
  function add(folder, items) {
    const into = uploadTarget(destinations, folder);
    if (!items.length) return;
    if (!into) return setError(refuses(folder) || 'Uploads are closed');
    if (items.length > 1000) return setError('Choose at most 1000 files at a time.');
    setError('');
    uploads.add(
      { destination: into.destination, prefix: into.prefix, folder, by: name.trim() },
      items,
    );
  }
  const refuses = (folder) =>
    !limits
      ? 'Uploads are unavailable'
      : !destinations.length
        ? 'Uploads are closed'
        : accepts(folder)
          ? ''
          : (folder || 'Top level') + ' does not take uploads';
  const overlay = useWindowDrop(path, refuses, (folder, transfer) =>
    droppedFiles(transfer).then(
      (items) => {
        open(folder);
        add(folder, items);
      },
      (e) => setError(e.message),
    ),
  );
  const pick = (e) => {
    add(path, pickedFiles(e.target));
    e.target.value = '';
  };
  function addStream(link, title) {
    try {
      const url = new URL(link);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw Error('Enter an http(s) stream link');
      title = title.replace(/\.m3u$/i, '');
      add(path, [
        {
          file: new File(
            ['#EXTM3U\n#EXTINF:-1,' + title.replace(/[\r\n]/g, ' ') + '\n' + url.href + '\n'],
            title + '.m3u',
          ),
          source: title + '.m3u',
        },
      ]);
      setStream(false);
    } catch (e) {
      setError(e.message);
      return false;
    }
  }
  const limit =
    limits &&
    'Audio, video and stream files' +
      (limits.maxFileMB ? ', up to ' + bytes(limits.maxFileMB * 1e6) + ' a file' : '');
  const closed = !target && (refuses(path) || 'Uploads are closed');

  // What can be done with each kind of target (PLAN.md 1.4 Library item 7b).
  const menu = ({ kind, chosen }) => {
    const one = chosen[0];
    if (kind === 'folder')
      return [
        { id: 'open', label: 'Open', shortcut: 'Enter', run: () => open(join(path, one.name)) },
      ];
    if (kind === 'file')
      return one.ghost
        ? []
        : [
            { id: 'preview', label: 'Preview', shortcut: 'Enter', run: () => setPreview(one.key) },
            {
              id: 'download',
              label: 'Download',
              run: () => {
                location.href = '/download/' + one.id;
              },
            },
          ];
    if (kind === 'several') return [];
    return [
      {
        id: 'upload',
        label: 'Upload files',
        disabled: closed,
        title: limit,
        run: () => filePicker.current?.click(),
      },
      {
        id: 'upload-folder',
        label: 'Upload a folder',
        disabled: closed,
        run: () => folderPicker.current?.click(),
      },
      { id: 'stream', label: 'Add a stream link', disabled: closed, run: () => setStream(!stream) },
      { id: 'refresh', label: 'Refresh', run: refresh },
    ];
  };
  const details = (chosen) => {
    const one = chosen.length === 1 ? chosen[0] : null;
    if (!one)
      return (
        <p>
          {chosen.length} items selected · {bytes(chosen.reduce((n, e) => n + (e.size || 0), 0))}
        </p>
      );
    return (
      <div className="flex flex-col gap-3">
        <Facts
          rows={[
            ['Name', one.name.split('/').pop()],
            ['Path', join(path, one.name)],
            ['Size', !one.directory && bytes(one.size)],
            ['Modified', date(one.modified)],
            ['Where', one.where],
            ['Uploads', one.directory && accepts(join(path, one.name)) && 'Accepted here'],
          ]}
        />
        {one.directory && <Button onClick={() => open(join(path, one.name))}>Open</Button>}
        {one.id &&
          (preview === one.key ? (
            <video
              className="w-full"
              controls
              autoPlay
              preload="metadata"
              aria-label={'Preview ' + one.name}
              src={'/download/' + one.id}
            />
          ) : (
            <Button onClick={() => setPreview(one.key)}>Preview</Button>
          ))}
        {one.id && (
          <a
            className="button-dark px-2 py-1 text-center"
            href={'/download/' + one.id}
            aria-label={'Download ' + one.name}
          >
            Download
          </a>
        )}
        {one.ghost && <Note>Waiting for the operator’s approval.</Note>}
      </div>
    );
  };
  const list = useCallback(listFolders, [tick]);
  const tools = (
    <>
      <input
        ref={filePicker}
        type="file"
        multiple
        hidden
        aria-label="Choose files"
        onChange={pick}
      />
      <input
        ref={folderPicker}
        type="file"
        webkitdirectory=""
        multiple
        hidden
        aria-label="Choose a folder"
        onChange={pick}
      />
      {target ? (
        <Input
          aria-label="Your name"
          placeholder="Your name"
          title="Shown in chat with your uploads"
          maxLength={40}
          value={name}
          onChange={setName}
        />
      ) : (
        destinations.length > 0 && (
          <span className="flex flex-wrap items-center gap-1 text-sm">
            <span className="text-slate-400">Uploads go into</span>
            {destinations.map((d) => (
              <Button key={d.path} onClick={() => open(d.path)}>
                {d.path || 'Top level'}
              </Button>
            ))}
          </span>
        )
      )}
    </>
  );
  const failed = listing.error || error || unavailable;
  return (
    <FileManager
      id="public"
      path={path}
      open={open}
      entries={entries}
      search={query}
      setSearch={setQuery}
      status={!listing.done ? 'Loading…' : entries.length + ' items'}
      empty={!listing.done ? 'Loading…' : query.trim() ? 'No matching files.' : 'Nothing here yet.'}
      menu={menu}
      activate={(e) => !e.ghost && setPreview(e.key)}
      details={details}
      list={list}
      tick={tick}
      mark={(folder) =>
        folder && marked(folder) && <span className="text-xs text-sky-300"> · uploads</span>
      }
      tools={tools}
      overlay={overlay}
      tray={<UploadTray uploads={uploads} />}
      notice={
        <>
          {stream && target && (
            <div className="w-full">
              <AddStream nameRequired add={addStream} />
            </div>
          )}
          {failed && (
            <div className="w-full">
              <Fail>
                {failed}
                {listing.error && (
                  <>
                    {' '}
                    <Button onClick={refresh}>Retry</Button>
                  </>
                )}
              </Fail>
            </div>
          )}
        </>
      }
    />
  );
}

function Page() {
  const [limits, setLimits] = useState(null),
    [error, setError] = useState('');
  useEffect(() => {
    fetch('/limits')
      .then(async (r) => {
        if (!r.ok) throw Error('Library unavailable');
        setLimits(await r.json());
      })
      .catch((e) => setError(e.message));
  }, []);
  return (
    <main className={getPageThemeClass('black') + ' min-h-screen p-1 text-slate-100'}>
      <Library limits={limits} error={error} />
    </main>
  );
}
createRoot(document.getElementById('root')).render(<Page />);
