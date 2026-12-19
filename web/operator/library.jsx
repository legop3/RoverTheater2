// Library: one tree of every attached library, with folder settings and review
// in place, search across the merged catalog, attached libraries and the public page.
import React, { useEffect, useState } from 'react';
import { supportsLibraryWrites } from '../../server/storage/paths.mjs';
import { Button, Card, Check, Field, Input, SizeInput, Tabs, api, post, usePoll, bytes, libraryLabel } from './ui.jsx';
import { StorageBrowser } from './storage-browser.jsx';
import { PendingReview } from './review.jsx';

// Set public upload URL and admission limits without exposing management routes.
function ContributionConfig({ u, edit }) {
  return (
    <Card title="Public media contributions">
      <p className="text-sm text-slate-400">Contributors choose among folders that accept contributions in Library → Folders.</p>
      <div className="grid sm:grid-cols-2 gap-2">
        <Field label="Public HTTPS upload page URL">
          <Input value={u.publicUrl} onChange={(publicUrl) => edit({ publicUrl })} />
        </Field>
        <div>
          <Check
            label="Limit individual upload size"
            value={u.limitFileSize}
            onChange={(limitFileSize) => edit({ limitFileSize })}
          />
          {u.limitFileSize && (
            <Field label="Maximum file size">
              <SizeInput value={u.maxFileMB*1e6} onChange={(n)=>edit({maxFileMB:Math.max(1,Math.round(n/1e6))})} />
            </Field>
          )}
        </div>
      </div>
      <Check label="Limit total size per submission" value={u.limitBatchSize}
        onChange={limitBatchSize=>edit({limitBatchSize})}/>
      {u.limitBatchSize && <Field label="Maximum batch size"><SizeInput value={u.maxBatchMB*1e6}
        onChange={n=>edit({maxBatchMB:Math.max(1,Math.round(n/1e6))})}/></Field>}
      <p className="text-sm text-slate-400 mt-2">
        Use HTTPS for the public page on port 8081. Keep the management port 8080 private.
        Viewers can ask “how to contribute” in MRR chat.
      </p>
    </Card>
  );
}
function LibraryAction({item,folder,perform,busy,root,roots}) {
  const [targetRoot,setTargetRoot] = useState(root);
  const source = [folder,item.name].filter(Boolean).join('/');
  const [action,setAction] = useState('');
  const [destination,setDestination] = useState(source);
  const [confirmation,setConfirmation] = useState('');
  if (!action) return <>
    <Button disabled={busy} aria-label={'Move '+item.name} onClick={()=>setAction('move')}>
      {item.directory ? 'Move or rename' : 'Move'}
    </Button>
    <Button disabled={busy} aria-label={'Delete '+item.name} onClick={()=>setAction('trash')}>Delete</Button>
  </>;
  return <form className="p-2" onSubmit={event=>{
    event.preventDefault();
    perform({source,destination,action,confirmation,targetRoot});
  }}>
    {action === 'trash' ? <>
      <p>Move {source}{item.directory ? ' and all its contents' : ''} to private trash? This keeps the bytes on disk.</p>
      <Field label="Type the full relative path to confirm"><Input required value={confirmation} onChange={setConfirmation}/></Field>
      <Button type="submit" disabled={busy || confirmation !== source}>Move to trash</Button>
    </> : <>
      {!item.directory && <Field label="Destination library">
        <select className="field-input" value={targetRoot} onChange={e=>setTargetRoot(e.target.value)}>
          {roots.filter(r=>r.writable && supportsLibraryWrites(r)).map(r =>
            <option key={r.id} value={r.id}>{libraryLabel(r)}</option>)}
        </select>
      </Field>}
      {targetRoot!==root && <p>Choose an existing folder. The original goes to private trash after the copy is verified.</p>}
      <Field label="New relative path, including the name">
        <Input required value={destination} onChange={setDestination}/>
      </Field>
      <Button type="submit" disabled={busy || (targetRoot===root && destination === source)}>Confirm move</Button>
    </>}
    <Button disabled={busy} onClick={()=>{setAction('');setConfirmation('');}}>Cancel</Button>
  </form>;
}
const fold = (v) => v.normalize('NFC').toLowerCase();
const join = (...parts) => parts.filter(Boolean).join('/');
const within = (folder, path) => !folder || fold(path) === fold(folder) || fold(path).startsWith(fold(folder) + '/');
const canRename = (r) => r.writable && (r.path || r.remote?.protocol === 'host');
const canMove = (r) => canRename(r) || (r.writable && r.remote?.protocol === 'smb');

// Libraries whose mount contains a tree folder, with the folder's path inside each.
function covering(roots, path) {
  return roots.filter((r) => r.enabled && within(r.mount || '', path))
    .map((root) => ({ root, relative: path.slice((root.mount || '').length).replace(/^\//, '') }));
}
// The one writable library new folders go into: the deepest mount containing the folder.
function backing(list) {
  const depth = Math.max(-1, ...list.map(({ root }) => (root.mount || '').length));
  const writable = list.filter(({ root }) => (root.mount || '').length === depth && root.writable && supportsLibraryWrites(root));
  return writable.length === 1 ? writable[0] : null;
}

// Folder settings for the open folder. Unset values inherit from the nearest parent.
const INHERITED = [['shared', 'Shared with peers', true], ['publicList', 'Listed publicly', false], ['publicDownload', 'Public download', false]];
function FolderPanel({ path, folders, edit, open }) {
  const own = folders.find((f) => fold(f.path) === fold(path)) || { path };
  const parent = (p) => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
  const inherited = (key, fallback) => {
    if (!path) return fallback;
    for (let p = parent(path); ; p = parent(p)) {
      const value = folders.find((f) => fold(f.path) === fold(p))?.[key];
      if (value !== undefined) return value;
      if (!p) return fallback;
    }
  };
  // Only one folder receives replays; an entry with nothing set is dropped.
  const change = (patch) => {
    const next = { ...own, ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    const rest = folders.filter((f) => fold(f.path) !== fold(path)).map(({ replays, ...f }) => patch.replays ? f : { ...f, ...(replays ? { replays } : {}) });
    edit([...rest, ...(Object.keys(next).length > 1 ? [next] : [])]);
  };
  const others = folders.filter((f) => fold(f.path) !== fold(path));
  return <Card title={'Folder settings · ' + (path || 'Top level')}>
    <div className="grid sm:grid-cols-3 gap-2">
      {INHERITED.map(([key, label, fallback]) => <Field key={key} label={label}>
        <select className="field-input" value={own[key] === undefined ? '' : String(own[key])}
          onChange={(e) => change({ [key]: e.target.value === '' ? undefined : e.target.value === 'true' })}>
          <option value="">Inherit ({inherited(key, fallback) ? 'yes' : 'no'})</option>
          <option value="true">Yes</option><option value="false">No</option>
        </select>
      </Field>)}
      <Field label="Accepts contributions">
        <select className="field-input" value={own.contributions || 'off'}
          onChange={(e) => change({ contributions: e.target.value === 'off' ? undefined : e.target.value })}>
          <option value="off">No</option><option value="files">Files</option><option value="folders">Files and proposed subfolders</option>
        </select>
      </Field>
      <Check label="Save MRR replays here" value={!!own.replays} onChange={(on) => change({ replays: on || undefined })} />
    </div>
    <p className="text-xs text-slate-400 mt-1">Contributions and replays need exactly one writable library mounted at or above this folder. Replays are saved in room/date subfolders. Save changes to apply.</p>
    {!!others.length && <p className="text-sm mt-2">Other folders with settings: {others.map((f) =>
      <Button key={f.path} onClick={() => open(f.path)}>{f.path || 'Top level'}</Button>)}</p>}
  </Card>;
}

// One tree over every attached library. Each folder lists what every library
// mounted there holds; actions apply to the library that holds the item.
function FolderTree({ c, set }) {
  const roots = c.roots;
  const [path, setPath] = useState('');
  const [listings, setListings] = useState({});
  const [tick, setTick] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [rename, setRename] = useState(null);
  const [batch, setBatch] = useState(null);
  const [prefix, setPrefix] = useState('');
  const [outcomes, setOutcomes] = useState([]);
  const [folderName, setFolderName] = useState('');
  const [pending] = usePoll('contributions?' + new URLSearchParams({ folder: path }), 10000);
  const here = covering(roots, path);
  const key = JSON.stringify(here.map(({ root, relative }) => [root.id, relative]));
  useEffect(() => {
    const controller = new AbortController();
    setListings({});
    for (const { root, relative } of here)
      api('library/directory?' + new URLSearchParams({ root: root.id, path: relative }), { signal: controller.signal })
        .then((page) => setListings((x) => ({ ...x, [root.id]: page })))
        .catch((e) => !controller.signal.aborted && setListings((x) => ({ ...x, [root.id]: { error: e.message, items: [] } })));
    return () => controller.abort();
  }, [key, tick]);
  const open = (next) => { setPath(next); setRename(null); setBatch(null); setPrefix(''); setOutcomes([]); setError(''); };
  const reload = () => setTick((n) => n + 1);
  // Run a change and list the folder again; loading more entries does not relist.
  async function run(request, relist = true) {
    setBusy(true);
    setError('');
    try { return await request(); } catch (e) { setError(e.message); } finally { setBusy(false); if (relist) reload(); }
  }
  const more = (root, relative) => run(async () => {
    const page = listings[root.id];
    const next = await api('library/directory?' + new URLSearchParams({ root: root.id, path: relative, after: page.next, version: page.version }));
    setListings((x) => ({ ...x, [root.id]: { ...next, items: [...page.items, ...next.items] } }));
  }, false);

  // Subfolders from every library, mount points below this folder and folders proposed by pending uploads.
  const folderMap = new Map();
  const addFolder = (name, note) => {
    const k = fold(name);
    const entry = folderMap.get(k) || { name, notes: new Set() };
    if (note) entry.notes.add(note);
    folderMap.set(k, entry);
  };
  for (const { root } of here) for (const item of listings[root.id]?.items || []) if (item.directory) addFolder(item.name);
  for (const r of roots) if (r.enabled && r.mount && within(path, r.mount) && fold(r.mount) !== fold(path))
    addFolder(r.mount.slice(path ? path.length + 1 : 0).split('/')[0], 'library ' + libraryLabel(r));
  for (const x of pending?.items || []) {
    const rest = join(x.folder, x.name).slice(path ? path.length + 1 : 0).split('/');
    if (rest.length > 1) addFolder(rest[0], 'pending uploads');
  }
  const folders = [...folderMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  const files = here.flatMap(({ root, relative }) => (listings[root.id]?.items || []).filter((i) => !i.directory)
    .map((item) => ({ item, root, relative })));
  // A library mounted above this folder may simply not have it; say so only if nothing here could be listed.
  const listed = here.some(({ root }) => listings[root.id] && !listings[root.id].error);
  const target = backing(here);
  const several = here.filter(({ root }) => listings[root.id] && !listings[root.id].error).length > 1;
  const parts = path.split('/').filter(Boolean);

  return <>
    <Card title="Folders" meta={path || 'Top level'}>
      <nav aria-label="Folder path" className="flex flex-wrap items-center gap-2">
        <Button onClick={() => open('')}>Top level</Button>
        {parts.map((name, i) => <Button key={i} onClick={() => open(parts.slice(0, i + 1).join('/'))}>{name}</Button>)}
      </nav>
      {!here.length && !folders.length && <p className="text-sm">No library is mounted here. Attach one in Attached libraries.</p>}
      {here.filter(({ root }) => listings[root.id]?.error && (fold(root.mount || '') === fold(path) || !listed)).map(({ root }) =>
        <p key={root.id} role="alert" className="text-amber-300 text-sm break-all">{libraryLabel(root)}: {listings[root.id].error}</p>)}
      {error && <p role="alert" className="text-red-300 break-all">{error}</p>}
      {target && <form className="flex items-end gap-2" onSubmit={(e) => {
        e.preventDefault();
        run(async () => {
          await post('library/directory', { root: target.root.id, path: target.relative, name: folderName, version: listings[target.root.id]?.version });
          setFolderName('');
        });
      }}>
        <Field label="New folder name"><Input value={folderName} onChange={setFolderName} required /></Field>
        <Button type="submit" disabled={busy || !folderName || !listings[target.root.id]?.version}>Create folder</Button>
      </form>}
      {!batch && !rename && here.filter(({ root }) => canRename(root) && files.some((f) => f.root === root)).map(({ root, relative }) =>
        <Button key={root.id} disabled={busy} onClick={() => setBatch({ root, relative, entries: files.filter((f) => f.root === root)
          .slice(0, 100).map(({ item }) => ({ name: item.name, newName: item.name })) })}>
          {several ? 'Select files in ' + libraryLabel(root) : 'Select files on this page'}</Button>)}
      {outcomes.length > 0 && <ul role="status">{outcomes.map((x) => <li key={x.name}>{x.name} → {x.newName} · {x.ok ? 'Renamed' : x.error}</li>)}</ul>}
      {batch && <form onSubmit={(e) => {
        e.preventDefault();
        run(async () => {
          const { root, relative, entries } = batch;
          const result = await post('library/rename-batch', { root: root.id, path: relative, version: listings[root.id].version,
            entries: entries.map(({ name, newName }) => ({ name, newName: prefix + newName })) });
          setBatch(null); setPrefix(''); setOutcomes(result.results);
        });
      }}>
        <h3>Rename preview</h3>
        <Field label="Add prefix"><Input value={prefix} onChange={setPrefix} /></Field>
        {batch.entries.map((entry) => <div key={entry.name}>
          <Field label={entry.name}><Input required value={entry.newName} onChange={(newName) =>
            setBatch({ ...batch, entries: batch.entries.map((x) => x === entry ? { ...x, newName } : x) })} /></Field>
          <p>→ {prefix}{entry.newName}</p>
        </div>)}
        <Button type="submit" disabled={busy || batch.entries.some((x) => x.name === prefix + x.newName)}>Rename selected ({batch.entries.length})</Button>
        <Button disabled={busy} onClick={() => { setBatch(null); setPrefix(''); }}>Clear selection</Button>
      </form>}
      <ul className="divide-y divide-neutral-700">
        {folders.map((f) => <li key={'d:' + f.name} className="py-1 break-all">
          <Button onClick={() => open(join(path, f.name))}>{f.name}/</Button>
          {[...f.notes].map((n) => <span key={n} className="text-xs text-slate-400"> · {n}</span>)}
          {here.filter(({ root }) => canMove(root) && listings[root.id]?.items.some((i) => i.directory && i.name === f.name))
            .map(({ root, relative }) => <LibraryAction key={root.id} root={root.id} roots={roots.filter((r) => r.enabled)}
              item={{ name: f.name, directory: true }} folder={relative} busy={busy}
              perform={(request) => run(() => post('library/operations', { root: root.id, version: listings[root.id].version, ...request }))} />)}
        </li>)}
        {files.map(({ item, root, relative }) => <li key={root.id + ':' + item.name} className="py-1 break-all">
          {rename?.root === root && rename.name === item.name ? <form className="flex gap-2" onSubmit={(e) => {
            e.preventDefault();
            run(async () => {
              await post('library/rename', { root: root.id, path: relative, name: item.name, newName: rename.value, version: listings[root.id].version });
              setRename(null);
            });
          }}>
            <Input aria-label="New filename" required value={rename.value} onChange={(value) => setRename({ ...rename, value })} />
            <Button type="submit" disabled={busy}>Save</Button>
            <Button onClick={() => setRename(null)}>Cancel</Button>
          </form> : <>
            {canRename(root) && (!batch || batch.root === root) && <input type="checkbox" aria-label={'Select ' + item.name} disabled={busy}
              checked={!!batch?.entries.some((x) => x.name === item.name)}
              onChange={(e) => {
                const entries = (batch?.entries || []).filter((x) => x.name !== item.name);
                if (e.target.checked) entries.push({ name: item.name, newName: item.name });
                setBatch(entries.length ? { root, relative, entries } : null);
              }} />}
            {' '}{item.name} <span className="text-xs text-slate-400">{bytes(item.size)}{several ? ' · ' + libraryLabel(root) : ''}</span>
            {canRename(root) && !batch && <Button onClick={() => setRename({ root, name: item.name, value: item.name })}>Rename</Button>}
            {canMove(root) && !batch && <LibraryAction root={root.id} roots={roots.filter((r) => r.enabled)} item={item} folder={relative} busy={busy}
              perform={(request) => run(() => post('library/operations', { root: root.id, version: listings[root.id].version, ...request }))} />}
          </>}
        </li>)}
      </ul>
      {here.filter(({ root }) => listings[root.id]?.next).map(({ root, relative }) =>
        <Button key={root.id} disabled={busy} onClick={() => more(root, relative)}>More from {libraryLabel(root)}</Button>)}
      {here.length > 0 && !folders.length && !files.length && here.every(({ root }) => listings[root.id]) && <p>Folder is empty.</p>}
      <p className="text-xs text-slate-400 mt-2">Moves, transfers and deletions appear in Activity, where failed work can be retried and deleted items restored.</p>
    </Card>
    <PendingReview folder={path} />
    <FolderPanel path={path} folders={c.folders} edit={(folders) => set((x) => ({ ...x, folders }))} open={open} />
  </>;
}

// Poll the unified catalog, reset pagination when filters change and keep search server-side.
function LibraryBrowser({manage}) {
  const [sort, setSort] = useState('auto');
  const [refresh, setRefresh] = useState(0);
  async function scanDuplicates() {
    try {
      await api('library/duplicates', {method:'POST', body:JSON.stringify({cancel:d?.scan?.state === 'running'})});
      F('duplicates');
      Q('');
      O(0);
      setRefresh(n => n+1);
    } catch (error) { E(error.message); }
  }
  const [preview, setPreview] = useState(null);
  const [q, Q] = useState(''),
    [filter, F] = useState('all'),
    [offset, O] = useState(0),
    [d, D] = useState(null),
    [err, E] = useState('');
  useEffect(() => {
    let live = true,
      active = false;
    const run = () => {
      if (active) return;
      active = true;
      api('library?q=' + encodeURIComponent(q) + '&filter=' + filter + '&offset=' + offset + '&sort=' + sort)
        .then((x) => {
          if (live) {
            D(x);
            E('');
          }
        })
        .catch((e) => {
          if (live) E(e.message);
        })
        .finally(() => {
          active = false;
        });
    };
    run();
    const t = setInterval(run, 5000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [q, filter, offset, sort, refresh]);
  return (
    <Card
      title="Browse library"
      meta={(d?.total ?? 'N/A') + ' titles'}
      actions={<div className="flex flex-wrap gap-1">
        <Button onClick={scanDuplicates}>{d?.scan?.state === 'running' ? 'Cancel duplicate scan' : 'Find duplicates'}</Button>
        <Button onClick={manage}>Manage libraries</Button>
        <Button onClick={() => api('rescan', { method: 'POST', body: '{}' }).catch((e) => E(e.message))}>Rescan folders</Button>
      </div>}
    >
      <div className="flex flex-wrap gap-2">
        <Input
          value={q}
          onChange={(v) => {
            Q(v);
            O(0);
          }}
          placeholder="Find a movie, video or stream"
        />
        <select
          className="field-input"
          value={filter}
          onChange={(e) => {
            F(e.target.value);
            O(0);
          }}
        >
          {[
            ['all', 'All media'],
            ['duplicates', 'Verified duplicates'],
            ['here', 'On this installation'],
            ['stored', 'Stored network copies'],
            ['network', 'Shared library'],
            ['streams', 'Live streams'],
            ['offline', 'Unavailable / approval needed'],
          ].map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </div>
      {err && <p className="text-red-300">{err}</p>}
      {filter === 'duplicates' && d?.scan && <p role="status">
        Duplicate scan {d.scan.state} · {d.scan.checked} of {d.scan.total} equal-size candidates checked · {d.scan.skipped} skipped
        {d.scan.error && ' · ' + d.scan.error}
      </p>}
      <select className="field-input" aria-label="Sort library" value={sort}
        onChange={e => { setSort(e.target.value); O(0); }}>
        <option value="auto">Best match</option>
        <option value="name">Name A–Z</option>
        <option value="size">Largest first</option>
      </select>
      {d?.items.map((x) => (
        <div
          key={x.id}
          className="border-b border-neutral-700 py-2 text-sm flex justify-between gap-2"
        >
          <div className="min-w-0">
            {x.kind === 'file' && x.id.startsWith('local:') && <>
              <Button onClick={() => setPreview(preview === x.id ? null : x.id)}>
                {preview === x.id ? 'Close preview' : 'Preview'}
              </Button>
              {preview === x.id && <video className="w-full max-h-80" controls preload="metadata"
                aria-label={'Preview ' + x.name} src={'/api/library/preview?id=' + encodeURIComponent(x.id)} />}
            </>}
            <div className="font-semibold break-all">{x.name}</div>
            <div className="text-slate-400">
              {x.kind === 'stream' ? 'Stream' : bytes(x.size)} · {x.location}
              {x.duplicate && <span title={x.duplicate}> · SHA-256 {x.duplicate.slice(0,12)}</span>}
              {x.stored&&x.state!=='Stored here'?' · Verified network copy here':''}
              {x.onlineCopies > 0 ? ' · ' + x.onlineCopies + ' installations with copies' : ''}
            </div>
          </div>
          <span className={x.available ? 'text-green-300 shrink-0' : 'text-amber-300 shrink-0'}>
            {x.state}
          </span>
        </div>
      ))}
      {d?.total === 0 && (
        <p className="text-sm py-4 text-slate-400">
          No matching media. Add a folder, join the network or change your filter.
        </p>
      )}
      <div className="flex justify-between mt-2">
        <Button disabled={!offset} onClick={() => O(Math.max(0, offset - 100))}>
          Previous
        </Button>
        <span className="text-sm">
          {d?.total ? offset + 1 : 0}–{Math.min(offset + 100, d?.total || 0)} of {d?.total || 0}
        </span>
        <Button disabled={!d || offset + 100 >= d.total} onClick={() => O(offset + 100)}>
          Next
        </Button>
      </div>
    </Card>
  );
}

// Named live streams viewers can request, and trust for streams from peers.
function LiveStreams({ p, edit }) {
  const update = (i, patch) => edit({ streams: p.streams.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  return (
    <Card title="Live streams">
          <div className="grid gap-2 mb-2">
            <Check
              label="Share my public stream aliases with the library"
              value={p.shareStreams}
              onChange={(shareStreams) => edit({ shareStreams })}
            />
            <Check
              label="Allow playback of stream URLs from other installations"
              value={p.trustPeerStreams}
              onChange={(trustPeerStreams) => edit({ trustPeerStreams })}
            />
          </div>
          <p className="text-sm text-slate-400">
            Streams are discovered automatically when joined. Enable remote stream playback only if
            you trust the other operators: URLs and redirects may access private network services.
            Private addresses and URLs with query strings are not published.
          </p>
          <div className="flex justify-between items-center mt-2">
            <span>Stream aliases</span>
            <Button onClick={() => edit({ streams: [...p.streams, { name: '', url: '' }] })}>
              Add stream
            </Button>
          </div>
          {p.streams.map((s, i) => (
            <div key={i} className="grid sm:grid-cols-[1fr_2fr_auto] gap-2 py-1">
              <Input
                value={s.name}
                placeholder="Stream name"
                onChange={(name) => update(i, { name })}
              />
              <Input
                value={s.url}
                placeholder="https://..."
                onChange={(url) => update(i, { url })}
              />
              <Button onClick={() => edit({ streams: p.streams.filter((_, j) => j !== i) })}>
                Remove
              </Button>
            </div>
          ))}
    </Card>
  );
}

// Each attached library and where it is mounted in the tree.
function AttachedLibraries({ c, set, save, s }) {
  const [showAdd, A] = useState(false);
  const edit = (k, id, patch) =>
    set((x) => ({ ...x, [k]: x[k].map((v) => (v.id === id ? { ...v, ...patch } : v)) }));
  const remove = (k, id) => set((x) => ({ ...x, [k]: x[k].filter((v) => v.id !== id) }));
  return <Card
            title="Attached libraries"
            actions={
              <Button onClick={() => A((v) => !v)}>
                {showAdd ? 'Close browser' : 'Add folder'}
              </Button>
            }
          >
            <p className="text-sm text-slate-400">
              Local and NAS folders are part of the same library. Choose which folders other
              theaters can access.
            </p>
            <Field label="Rescan interval (seconds)">
              <Input type="number" min="10" value={c.scanSeconds}
                onChange={(scanSeconds) => set((x) => ({ ...x, scanSeconds }))} />
            </Field>
            {c.roots.map((r) => {
              const health = s?.library.roots.find((x) => x.id === r.id);
              return (
                <div key={r.id} className="py-2 border-b border-neutral-700">
                  <div className="break-all font-semibold">
                    {health?.path || libraryLabel(r)}
                  </div>
                  <p className="text-xs text-slate-400">
                    {health?.scanning
                      ? 'Scanning…'
                      : health?.online
                        ? (health.count || 0) + ' files · ' + bytes(health.bytes)
                        : health?.error || 'Not scanned'}{' '}
                    ·{' '}
                    {r.enabled ? 'In use' : 'Disabled'}
                  </p>
                  <Field label="Location in library (blank for top level)">
                    <Input value={r.mount || ''} placeholder="Movies/Animated"
                      onChange={(mount) => edit('roots', r.id, { mount })} />
                  </Field>
                  <div className="flex flex-wrap items-center gap-3 mt-1">
                    <Check
                      label="Use folder"
                      value={r.enabled}
                      onChange={(enabled) => edit('roots', r.id, { enabled })}
                    />
                    {supportsLibraryWrites(r) && <Check
                      label="Allow library writes"
                      value={r.writable === true}
                      onChange={(writable) => edit('roots', r.id, { writable })}
                    />}
                    <Button onClick={() => remove('roots', r.id)}>Remove</Button>
                  </div>
                  {r.remote && r.remote.protocol!=='host' && <div className="grid sm:grid-cols-2 gap-2 mt-2">{Object.entries(r.remote).filter(([k]) => k !== 'protocol').map(([k,v]) => <Field key={k} label={k === 'hostKey' ? 'Trusted SSH known_hosts line' : k}><Input type={k === 'password' ? 'password' : 'text'} value={v} onChange={(value) => edit('roots', r.id, {remote:{...r.remote,[k]:value}})}/></Field>)}</div>}
                </div>
              );
            })}
            {showAdd && (
              <StorageBrowser
                onAdd={(root) => {
                  save({ ...c, roots: [...c.roots, root] });
                  A(false);
                }}
              />
            )}
            {!c.roots.length && !showAdd && (
              <Button onClick={() => A(true)}>Add your first folder</Button>
            )}
          </Card>;
}

export function LibraryPage(props) {
  const { c, set } = props;
  const [tab, setTab] = useState('Folders');
  const playback = (patch) => set((x) => ({ ...x, playback: { ...x.playback, ...patch } }));
  return <>
    <Tabs label="Library tools" tabs={['Folders', 'Search', 'Attached libraries', 'Public page', 'Live streams']} value={tab} onChange={setTab} />
    {tab === 'Folders' && <FolderTree c={c} set={set} />}
    {tab === 'Search' && <LibraryBrowser manage={() => setTab('Attached libraries')} />}
    {tab === 'Attached libraries' && <AttachedLibraries {...props} />}
    {tab === 'Public page' && <ContributionConfig u={c.contributions} edit={(patch) => set((x) => ({ ...x, contributions: { ...x.contributions, ...patch } }))} />}
    {tab === 'Live streams' && <LiveStreams p={c.playback} edit={playback} />}
  </>;
}
