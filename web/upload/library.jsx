// The public file manager over the whole library, with uploads.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Fail, bytes } from '../ui.jsx';
import { AddStream } from '../library.jsx';
import { join } from '../browser/format.js';
import { FileManager } from '../browser/file-manager.jsx';
import { UploadTray } from '../browser/upload-tray.jsx';
import { useFolder, usePages } from '../browser/folder.js';
import { useWindowDrop } from '../browser/window-drop.jsx';
import { useUploads, droppedFiles, pickedFiles } from '../uploads.js';
import { NAME, page, listFolders, uploadTarget } from './catalog.js';
import { publicMenu } from './menu.js';
import { publicDetails } from './details.jsx';
import { UploadTools } from './tools.jsx';

export function Library({ limits, error: unavailable }) {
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

  const menu = publicMenu({
    path,
    open,
    setPreview,
    closed,
    limit,
    filePicker,
    folderPicker,
    stream,
    setStream,
    refresh,
  });
  const details = publicDetails({ path, open, preview, setPreview, accepts });
  const list = useCallback(listFolders, [tick]);
  const tools = (
    <UploadTools
      filePicker={filePicker}
      folderPicker={folderPicker}
      pick={pick}
      target={target}
      name={name}
      setName={setName}
      destinations={destinations}
      open={open}
    />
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
