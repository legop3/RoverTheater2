// The operator's file manager over the one library tree (PLAN.md 1.4 Library
// item 7b): every library attached here, mount points and other
// installations' files in one list, with pending contributions of the open
// folder, search and filters, and uploads into any writable folder.

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { post, libraryLabel, Fail } from '../../ui.jsx';
import { AddStream } from '../../library.jsx';
import { PendingReview } from '../review.jsx';
import { useUploads, droppedFiles, pickedFiles } from '../../uploads.js';
import { parentOf } from '../../browser/format.js';
import { Dialog } from '../../browser/dialog.jsx';
import { FileManager } from '../../browser/file-manager.jsx';
import { UploadTray } from '../../browser/upload-tray.jsx';
import { useFolder, usePages } from '../../browser/folder.js';
import { useWindowDrop } from '../../browser/window-drop.jsx';
import { folderEntries } from './entries.js';
import { fileActions } from './actions.js';
import { fileMenu } from './menu.js';
import { fileDetails } from './details.jsx';
import { covering, folderPages, searchPages, backing, subfolders, FILTERS } from './listing.js';
import { MoveDialog, RenameDialog, DeleteDialog, NewFolderDialog } from './dialogs.jsx';

export function Files({ c, s }) {
  // Writability is found by each scan, so it comes from the live status.
  const live = new Map((s?.library.roots || []).map((r) => [r.id, r.writable]));
  const roots = c.roots.map((r) => ({ ...r, writable: live.get(r.id) === true }));
  const [path, open] = useFolder();
  const [query, setQuery] = useState(''),
    [filter, setFilter] = useState('all');
  const [tick, setTick] = useState(0);
  const [error, setError] = useState(''),
    [busy, setBusy] = useState('');
  const [dialog, setDialog] = useState(null);
  const [preview, setPreview] = useState(null);
  const [reveal, setReveal] = useState(null);
  const [clip, setClip] = useState(null);
  // The one folder MRR replays are saved in (PLAN.md 1.6).
  const [replays, setReplays] = useState(c.replayFolder);
  const replayHere = (folder) =>
    post('library/replay-folder', { path: folder }).then(
      (r) => setReplays(r.replayFolder),
      (e) => setError(e.message),
    );
  const here = covering(roots, path);
  const librariesKey = JSON.stringify(roots.map((r) => [r.id, r.mount, r.enabled, r.writable]));
  const [listing, reloadListing] = usePages(folderPages(here, path), [path, librariesKey]);
  const searching = !!query.trim() || filter !== 'all';
  const [found, reloadFound] = usePages(
    searching ? searchPages(path, query.trim(), filter) : async () => ({ items: [], next: null }),
    [searching, path, query.trim(), filter],
  );
  const reload = () => {
    reloadListing();
    reloadFound();
    setTick((n) => n + 1);
  };
  // The folder and the tree are listed again every 15 s while the page is open.
  useEffect(() => {
    const timer = setInterval(
      () => document.visibilityState === 'visible' && (reloadListing(), setTick((n) => n + 1)),
      15000,
    );
    return () => clearInterval(timer);
  }, [path, librariesKey]);
  useEffect(() => {
    setError('');
    setPreview(null);
    setQuery('');
    setFilter('all');
  }, [path]);
  // Each file publishes when it has arrived; the listing then shows it.
  const uploads = useUploads('/api/files', {
    reviewed: false,
    onArrived: () => setTimeout(reload, 1500),
  });
  const picker = useRef(null);

  const { entries, failures } = folderEntries({
    listing,
    found,
    roots,
    path,
    replays,
    searching,
  });
  const actions = fileActions({ roots, path, setBusy, setError, setDialog, setReveal, reload });
  const { movable, noLibrary, move, remove, rename, renameMany, createFolder, addStream, place } =
    actions;

  // Upload files from the computer into a tree folder. Each file publishes when it has arrived.
  function upload(destination, items) {
    if (!items.length) return;
    if (!backing(roots, destination))
      return setError(
        'No single writable library at ' + (destination || 'Top level') + ' to upload into',
      );
    uploads.add({ destination, folder: destination || 'Top level' }, items);
  }
  const overlay = useWindowDrop(
    path,
    (folder) => noLibrary(folder) || '',
    (folder, transfer) =>
      droppedFiles(transfer).then(
        (items) => upload(folder, items),
        (e) => setError(e.message),
      ),
  );

  const menu = fileMenu({
    path,
    open,
    picker,
    clip,
    setClip,
    setDialog,
    setFilter,
    setError,
    setReveal,
    setPreview,
    reload,
    replays,
    replayHere,
    actions,
  });
  const details = fileDetails({ path, preview, setPreview, readOnly: actions.readOnly });
  const list = useCallback((folder) => subfolders(roots, folder), [librariesKey]);
  const status =
    busy ||
    (searching
      ? found.done
        ? found.items.length + ' found'
        : 'Searching…'
      : listing.done
        ? entries.length + ' items'
        : 'Loading…');
  return (
    <>
      <FileManager
        id="operator"
        path={path}
        open={open}
        entries={entries}
        status={status}
        reveal={reveal}
        empty={
          searching
            ? found.done
              ? 'No matching media.'
              : 'Searching…'
            : !here.length
              ? 'Nothing attached here. Add a library in Library → Libraries.'
              : listing.done
                ? 'Folder is empty.'
                : 'Loading…'
        }
        menu={menu}
        activate={(e) =>
          e.found ? (open(parentOf(e.path)), setReveal(e.path.split('/').pop())) : setPreview(e.key)
        }
        rename={rename}
        draggable={movable}
        drop={place}
        list={list}
        tick={tick}
        search={query}
        setSearch={setQuery}
        details={details}
        overlay={overlay}
        tray={<UploadTray uploads={uploads} />}
        tools={
          <>
            <select
              className="field-input py-1"
              aria-label="Show"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              {FILTERS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              aria-label="Upload files"
              onChange={(e) => {
                upload(path, pickedFiles(e.target));
                e.target.value = '';
              }}
            />
          </>
        }
        notice={
          <>
            {error && (
              <div className="w-full">
                <Fail>{error}</Fail>
              </div>
            )}
            {failures.map((x) => (
              <p key={x.failed.id} role="alert" className="w-full text-amber-300 text-sm break-all">
                {libraryLabel(x.failed)}: {x.error}
              </p>
            ))}
            {filter === 'duplicates' && found.checking > 0 && (
              <p role="status" className="w-full text-sm">
                Comparing {found.checking} files of the same size…
              </p>
            )}
            {!searching && (
              <div className="w-full">
                <PendingReview folder={path} />
              </div>
            )}
          </>
        }
      />
      {dialog?.kind === 'move' && (
        <MoveDialog
          list={list}
          entries={dialog.items}
          from={path}
          close={() => setDialog(null)}
          move={move}
        />
      )}
      {dialog?.kind === 'rename' && (
        <RenameDialog entries={dialog.items} close={() => setDialog(null)} rename={renameMany} />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteDialog entries={dialog.items} close={() => setDialog(null)} remove={remove} />
      )}
      {dialog?.kind === 'folder' && (
        <NewFolderDialog close={() => setDialog(null)} create={createFolder} />
      )}
      {dialog?.kind === 'stream' && (
        <Dialog title="Add stream" close={() => setDialog(null)}>
          <AddStream busy={!!busy} add={addStream} />
        </Dialog>
      )}
    </>
  );
}
