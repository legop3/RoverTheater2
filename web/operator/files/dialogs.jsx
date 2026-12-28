// The Files page's dialogs: move, rename several, delete and new folder.

import React, { useState, useEffect } from 'react';
import { Button, Field, Input } from '../../ui.jsx';
import { parentOf, join, fold } from '../../browser/format.js';
import { Dialog } from '../../browser/dialog.jsx';

// Choose a destination folder.
export function MoveDialog({ list, entries, from, close, move }) {
  const [target, setTarget] = useState(from);
  const [names, setNames] = useState(null);
  useEffect(() => {
    setNames(null);
    list(target).then(setNames, () => setNames([]));
  }, [target]);
  return (
    <Dialog
      title={'Move ' + (entries.length === 1 ? entries[0].name : entries.length + ' items')}
      close={close}
    >
      <nav aria-label="Destination folder" className="text-sm flex flex-col gap-1">
        <div className="flex flex-wrap gap-1 items-center">
          <Button
            aria-label="Parent folder"
            disabled={!target}
            onClick={() => setTarget(parentOf(target))}
          >
            ↑
          </Button>
          <strong className="break-all">{target || 'Top level'}</strong>
        </div>
        <div className="flex flex-col max-h-60 overflow-auto">
          {names === null ? (
            <span className="text-slate-400">Loading…</span>
          ) : !names.length ? (
            <span className="text-slate-400">No subfolders.</span>
          ) : (
            names.map((name) => (
              <button
                key={name}
                type="button"
                className="text-left px-1 rounded hover:bg-neutral-800"
                onClick={() => setTarget(join(target, name))}
              >
                {name}
              </button>
            ))
          )}
        </div>
      </nav>
      <p className="text-xs text-slate-400 mt-2">
        Files moved to another library are copied and verified first. Folders move only within their
        library.
      </p>
      <div className="flex gap-2 mt-2">
        <Button disabled={fold(target) === fold(from)} onClick={() => move(entries, target)}>
          Move here
        </Button>
        <Button onClick={close}>Cancel</Button>
      </div>
    </Dialog>
  );
}

export function RenameDialog({ entries, close, rename }) {
  const [names, setNames] = useState(() => Object.fromEntries(entries.map((e) => [e.key, e.name])));
  const [prefix, setPrefix] = useState('');
  const changed = entries.some((e) => prefix + names[e.key] !== e.name);
  return (
    <Dialog title={'Rename ' + entries.length + ' files'} close={close}>
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          rename(entries.map((x) => ({ entry: x, name: prefix + names[x.key] })));
        }}
      >
        <Field label="Add prefix">
          <Input value={prefix} onChange={setPrefix} />
        </Field>
        {entries.map((x) => (
          <div key={x.key}>
            <Field label={x.name}>
              <Input
                required
                value={names[x.key]}
                onChange={(v) => setNames({ ...names, [x.key]: v })}
              />
            </Field>
            <p className="text-xs text-slate-400">
              → {prefix}
              {names[x.key]}
            </p>
          </div>
        ))}
        <div className="flex gap-2">
          <Button type="submit" disabled={!changed}>
            Rename
          </Button>
          <Button onClick={close}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}

export function DeleteDialog({ entries, close, remove }) {
  return (
    <Dialog title="Move to trash" close={close}>
      <p>
        Move {entries.length === 1 ? entries[0].name : entries.length + ' items'} to private trash?
        Folders go with everything in them. The bytes stay on disk and can be restored from
        Activity.
      </p>
      <ul className="text-sm my-2 max-h-40 overflow-auto">
        {entries.map((e) => (
          <li key={e.key} className="break-all">
            {e.name}
            {e.directory ? '/' : ''}
          </li>
        ))}
      </ul>
      <div className="flex gap-2">
        <Button autoFocus onClick={() => remove(entries)}>
          Move to trash
        </Button>
        <Button onClick={close}>Cancel</Button>
      </div>
    </Dialog>
  );
}

export function NewFolderDialog({ close, create }) {
  const [name, setName] = useState('');
  return (
    <Dialog title="New folder" close={close}>
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          create(name);
        }}
      >
        <Field label="Folder name">
          <Input autoFocus required value={name} onChange={setName} />
        </Field>
        <div className="flex gap-2">
          <Button type="submit" disabled={!name.trim()}>
            Create folder
          </Button>
          <Button onClick={close}>Cancel</Button>
        </div>
      </form>
    </Dialog>
  );
}
