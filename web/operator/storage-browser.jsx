// Pick a folder on this computer, in the container, on an SMB share or on other
// network storage. Credentials go only to the private operator API.
import React, { useEffect, useState } from 'react';
import { Button, Field, Input, Tabs, Note, Fail, api, bytes, uid } from '../ui.jsx';
import { Icon } from '../browser.jsx';

const SOURCES = { 'This computer': 'host', SMB: 'smb', 'NFS, WebDAV, SFTP, FTP, S3': 'remote', 'Container folder': 'local' };
const blankSmb = (host = '') => ({ host, share: '', folder: '', user: '', password: '', domain: '' });
const blankRemote = { protocol: 'nfs', host: '', port: '', url: '', bucket: '', region: '', folder: '', user: '', password: '', hostKey: '' };
const parent = (p) => p.split('/').slice(0, -1).join('/');

// Connection fields for each network protocol.
function remoteFields(protocol) {
  return [
    ...(['webdav', 's3'].includes(protocol) ? [['Service URL', 'url']] : [['Server', 'host'], ['Port', 'port']]),
    ...(protocol === 'nfs' ? [['Export', 'export'], ['NFS version (3 or 4)', 'version'], ['Mount port', 'mountPort'], ['UID', 'uid'], ['GID', 'gid']]
      : protocol === 's3' ? [['Bucket', 'bucket'], ['Region', 'region'], ['Access key', 'user'], ['Secret key', 'password']]
      : [['Username', 'user'], ['Password', 'password']]),
    ...(protocol === 'sftp' ? [['SSH known_hosts line', 'hostKey']] : []),
    ['Folder', 'folder'],
  ];
}

const Folders = ({ names, open }) => <div className="max-h-64 overflow-auto my-2 surface">
  {names.map((name) => <button type="button" key={name} className="block w-full text-left px-2 py-1 hover:bg-neutral-700" onClick={() => open(name)}>
    <Icon folder />{name}</button>)}
  {!names.length && <p className="text-sm p-2 text-slate-400">No subfolders.</p>}
</div>;

export function StorageBrowser({ onAdd, writable = false }) {
  const [mode, setMode] = useState('host'), [servers, setServers] = useState([]);
  const [smb, setSmb] = useState(blankSmb()), [remote, setRemote] = useState(blankRemote);
  const [listing, setListing] = useState(null), [local, setLocal] = useState('/');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [ready, setReady] = useState(false);

  async function attempt(work) {
    setBusy(true); setError(''); setReady(false);
    try { await work(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  }
  const discover = () => api('nas/discover').then((d) => { setServers(d.servers || []); if (d.error) setError(d.error); }, (e) => setError(e.message));
  useEffect(() => { discover(); folder('/', 'host'); }, []);

  const browseSmb = (next = smb) => attempt(async () => {
    const d = await api('nas/browse', { method: 'POST', body: JSON.stringify({ protocol: 'smb', ...next }) });
    setSmb(next); setListing(d.items.map((x) => x.name)); setReady(!!next.share);
  });
  const browseRemote = (next = remote) => attempt(async () => {
    const d = await api('nas/browse', { method: 'POST', body: JSON.stringify(next) });
    setRemote(next); setListing(d.items.map((x) => x.name));
    setReady((next.protocol !== 's3' || !!next.bucket) && (next.protocol !== 'nfs' || !!next.export));
  });
  const folder = (p = local, type = mode) => attempt(async () => {
    const host = type === 'host';
    const d = await api((host ? 'setup/host-folders' : 'setup/folders') + '?path=' + encodeURIComponent(p));
    setLocal(d.path || p); setListing(d);
    setReady(host ? d.selectable && (!writable || d.writable) : !writable || (d.writable && d.mounted && p !== '/media'));
  });
  function switchTo(next) {
    setMode(next); setListing(null); setReady(false); setError('');
    if (next === 'host' || next === 'local') { const p = next === 'host' ? '/' : '/media'; setLocal(p); folder(p, next); }
  }
  // A network library must be reachable for writing before it holds the cache.
  const choose = (root) => attempt(async () => {
    const free = writable && root.remote ? (await api('storage/test', { method: 'POST', body: JSON.stringify({ remote: root.remote }) })).free : undefined;
    onAdd(free === undefined ? root : { ...root, free });
  });
  const pick = (service, host) => {
    if (service.protocol === 'SMB') { switchTo('smb'); setSmb(blankSmb(host)); return; }
    const scheme = service.protocol === 'WebDAV' ? 'http' : 'https';
    switchTo('remote');
    setRemote({ ...blankRemote, protocol: service.protocol === 'WebDAVS' ? 'webdav' : service.protocol.toLowerCase(), host, port: service.port || '',
      url: scheme + '://' + host + (service.port ? ':' + service.port : '') + (service.path?.startsWith('/') ? service.path : '/') });
  };
  const top = mode === 'host' ? '/' : '/media';

  return <div className="surface p-2 mt-2 flex flex-col gap-2">
    <Tabs label="Where" tabs={Object.keys(SOURCES)} value={Object.keys(SOURCES).find((k) => SOURCES[k] === mode)} onChange={(k) => switchTo(SOURCES[k])} />
    {servers.length > 0 && <div className="flex flex-wrap gap-2 items-center text-sm">
      <span className="text-slate-400">Found on the network:</span>
      {Object.entries(Object.groupBy(servers, (x) => x.host)).map(([host, services]) => <span key={host} className="flex flex-wrap items-center gap-1">
        {services[0].name} ({host}) {services.map((x) => <Button key={x.protocol + (x.port || '')} onClick={() => pick(x, host)}>{x.protocol}</Button>)}
      </span>)}
      <Button onClick={discover}>Search again</Button>
    </div>}

    {mode === 'smb' && <>
      <div className="grid sm:grid-cols-3 gap-2">
        {[['Server', 'host'], ['Share', 'share'], ['Folder', 'folder'], ['Username', 'user'], ['Password', 'password'], ['Domain', 'domain']].map(([label, k]) =>
          <Field key={k} label={label}><Input type={k === 'password' ? 'password' : 'text'} value={smb[k]}
            onChange={(v) => { setSmb((x) => ({ ...x, [k]: v })); setListing(null); setReady(false); }} /></Field>)}
      </div>
      <div className="flex gap-2">
        <Button disabled={busy || !smb.host} onClick={() => browseSmb()}>Connect</Button>
        <Button disabled={busy || !smb.share} onClick={() => browseSmb({ ...smb, folder: parent(smb.folder), ...(smb.folder ? {} : { share: '' }) })}>Up</Button>
        <span className="text-sm self-center break-all">{[smb.host, smb.share, smb.folder].filter(Boolean).join('/')}</span>
      </div>
      {listing && <Folders names={listing} open={(name) => browseSmb(smb.share ? { ...smb, folder: [smb.folder, name].filter(Boolean).join('/') } : { ...smb, share: name, folder: '' })} />}
      <Button disabled={!ready || busy} onClick={() => choose({ id: uid(), remote: { protocol: 'smb', ...smb }, enabled: true })}>Use this folder</Button>
    </>}

    {mode === 'remote' && <>
      <div className="grid sm:grid-cols-3 gap-2">
        <Field label="Protocol"><select className="field-input" value={remote.protocol}
          onChange={(e) => { setRemote((x) => ({ ...x, protocol: e.target.value, port: '', folder: '', bucket: '' })); setListing(null); setReady(false); }}>
          {['nfs', 'webdav', 'sftp', 'ftp', 'ftps', 's3'].map((v) => <option key={v} value={v}>{v.toUpperCase()}</option>)}
        </select></Field>
        {remoteFields(remote.protocol).map(([label, k]) => <Field key={k} label={label}><Input type={k === 'password' ? 'password' : 'text'}
          value={remote[k] ?? ''} onChange={(v) => { setRemote((x) => ({ ...x, [k]: v })); setListing(null); setReady(false); }} /></Field>)}
      </div>
      <div className="flex gap-2">
        <Button disabled={busy} onClick={() => browseRemote()}>Connect</Button>
        <Button disabled={busy || (!remote.folder && !remote.bucket && !remote.export)}
          onClick={() => browseRemote({ ...remote, folder: parent(remote.folder), ...(remote.folder ? {} : { bucket: '', export: '' }) })}>Up</Button>
      </div>
      {listing && <Folders names={listing} open={(name) => browseRemote(remote.protocol === 's3' && !remote.bucket ? { ...remote, bucket: name }
        : remote.protocol === 'nfs' && !remote.export ? { ...remote, export: name } : { ...remote, folder: [remote.folder, name].filter(Boolean).join('/') })} />}
      <Button disabled={!ready || busy} onClick={() => choose({ id: uid(), remote, enabled: true })}>Use this folder</Button>
    </>}

    {(mode === 'host' || mode === 'local') && <>
      <div className="flex gap-2">
        <Input aria-label="Folder path" value={local} onChange={(v) => { setLocal(v); setReady(false); }} />
        <Button disabled={busy} onClick={() => folder()}>Open</Button>
        <Button disabled={busy || local === top} onClick={() => {
          const p = parent(local);
          folder(mode === 'host' && ['/run', '/var'].includes(p) ? '/' : p || top);
        }}>Up</Button>
      </div>
      {mode === 'host' && listing?.drives?.length > 0 && <div className="flex flex-wrap gap-1">
        {listing.drives.map((p) => <Button key={p} disabled={busy} onClick={() => folder(p)}>{p}</Button>)}</div>}
      {listing?.entries && <>
        <Folders names={listing.entries.map((x) => x.name)} open={(name) => folder(listing.entries.find((x) => x.name === name).path)} />
        <Note>{bytes(listing.free)} free · {listing.writable ? 'writable' : 'read-only'} · {mode === 'host' ? 'drive ' + listing.mount : listing.mounted ? 'separate mount' : 'subfolder'}</Note>
      </>}
      <Button disabled={!ready || busy} onClick={() => mode === 'host'
        ? choose({ id: uid(), remote: { protocol: 'host', folder: local, mount: listing.mount }, enabled: true })
        : choose({ id: uid(), path: local, enabled: true })}>Use this folder</Button>
    </>}

    {busy && <Note>Connecting…</Note>}
    <Fail>{error}</Fail>
    {ready && !busy && <p className="text-sm text-green-300">Folder is reachable.</p>}
  </div>;
}
