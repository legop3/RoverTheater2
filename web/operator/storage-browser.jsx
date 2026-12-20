// Pick a folder on this computer, a mounted folder, an SMB share or other network
// storage. Credentials are only sent to the private operator API.
import React, { useEffect, useState } from 'react';
import { Button, Field, Input, api, bytes, uid } from '../ui.jsx';

export function StorageBrowser({ onAdd, writable = false }) {
  const [mode, M] = useState('host'),
    [servers, S] = useState([]),
    [smb, U] = useState({ host: '', share: '', folder: '', user: '', password: '', domain: '' }),
    [remote, R] = useState({ protocol: 'webdav', host: '', port: '', url: '', bucket: '', region: '', folder: '', user: '', password: '', hostKey: '' }),
    [listing, L] = useState(null),
    [local, P] = useState('/'),
    [busy, B] = useState(false),
    [err, E] = useState(''),
    [tested, T] = useState(false);
  const update = (patch) => {
    U((x) => ({ ...x, ...patch }));
    L(null);
    T(false);
  };
  async function discover() {
    try {
      const d = await api('nas/discover');
      S(d.servers || []);
      if (d.error) E(d.error);
    } catch (e) {
      E(e.message);
    }
  }
  useEffect(() => {
    discover();
    folder('/', 'host');
  }, []);
  async function browse(next = smb) {
    B(true);
    E('');
    T(false);
    try {
      const d = await api('nas/browse', { method: 'POST', body: JSON.stringify({ protocol: 'smb', ...next }) });
      U(next);
      L(d.items);
      T(!!next.share);
    } catch (e) {
      E(e.message);
    } finally {
      B(false);
    }
  }
  async function browseRemote(next = remote) {
    B(true); E(''); T(false);
    try {
      const d = await api('nas/browse', { method: 'POST', body: JSON.stringify(next) });
      R(next); L(d.items); T((next.protocol !== 's3' || !!next.bucket) && (next.protocol !== 'nfs' || !!next.export));
    } catch (e) { E(e.message); } finally { B(false); }
  }
  const changeRemote = (patch) => { R((x) => ({ ...x, ...patch })); L(null); T(false); };
  async function choose(root){
    if(!writable||!root.remote){onAdd(root);T(false);return;}
    B(true);E('');
    try{
      const result=await api('storage/test',{method:'POST',body:JSON.stringify({remote:root.remote})});
      onAdd({...root,free:result.free});T(false);
    }catch(e){E(e.message);}finally{B(false);}
  }
  async function folder(p = local, type = mode) {
    B(true);
    E('');
    T(false);
    try {
      const host=type==='host';
      const d = await api((host?'setup/host-folders':'setup/folders')+'?path=' + encodeURIComponent(p));
      P(d.path||p);
      L(d);
      T(host?d.selectable&&(!writable||d.writable):(!writable || (d.writable && d.mounted && p !== '/media')));
    } catch (e) {
      E(e.message);
    } finally {
      B(false);
    }
  }
  function switchMode(v) {
    M(v);
    L(null);
    T(false);
    E('');
    if (v === 'local'||v==='host') {const p=v==='host'?'/':'/media';P(p);folder(p,v);}
  }
  return (
    <div className="border border-neutral-700 p-3 rounded mt-2">
      <div className="flex gap-2 mb-2">
        <Button onClick={() => switchMode('host')}>This computer</Button>
        <Button onClick={() => switchMode('smb')}>SMB</Button>
        <Button onClick={() => switchMode('remote')}>Other network storage</Button>
        <Button onClick={() => switchMode('local')}>Mounted folder</Button>
      </div>
      {writable && <p className="text-sm text-slate-400 mb-2">Choose a folder on this computer or network storage. The application writes only to its own private media directory.</p>}
      {<div className="flex flex-wrap gap-2 mb-2">
        <Button onClick={discover}>Refresh discovered devices</Button>
        {Object.entries(Object.groupBy(servers, (x) => x.host)).map(([host, services]) => (
          <div key={host} className="border border-neutral-700 p-2 rounded">
            <strong>{services[0].name} ({host})</strong>
            <div className="flex flex-wrap gap-1 mt-1">
              {services.map((x) => <Button key={x.protocol + ':' + (x.port || '')} onClick={() => {
                if (x.protocol === 'SMB') { switchMode('smb'); U({ host, share: '', folder: '', user: '', password: '', domain: '' }); return; }
                const protocol = x.protocol === 'WebDAVS' ? 'webdav' : x.protocol.toLowerCase();
                const scheme = x.protocol === 'WebDAV' ? 'http' : 'https';
                switchMode('remote');
                R({ protocol, host, port: x.port || '', url: scheme + '://' + host + (x.port ? ':' + x.port : '') + (x.path?.startsWith('/') ? x.path : '/'), bucket: '', region: '', folder: '', user: '', password: '', hostKey: '' });
              }}>{x.protocol}</Button>)}
            </div>
          </div>
        ))}
      </div>}
      {mode === 'smb' ? (
        <>
          <div className="mt-2">
            <strong>Connection / credentials</strong>
            <div className="grid sm:grid-cols-2 gap-2 my-2">
              {[
                ['NAS address', 'host'],
                ['Share (or browse)', 'share'],
                ['Folder', 'folder'],
                ['Username (optional)', 'user'],
                ['Password (optional)', 'password'],
                ['Domain (optional)', 'domain'],
              ].map(([label, k]) => (
                <Field key={k} label={label}>
                  <Input
                    type={k === 'password' ? 'password' : 'text'}
                    value={smb[k]}
                    onChange={(v) => update({ [k]: v })}
                  />
                </Field>
              ))}
            </div>
          </div>
          {smb.host && (
            <p className="text-sm mt-2">
              Selected: {smb.host}/{smb.share}/{smb.folder}
            </p>
          )}
          <div className="flex gap-2">
            <Button disabled={busy || !smb.host} onClick={() => browse()}>
              Browse / test connection
            </Button>
            <Button
              disabled={busy || !smb.share}
              onClick={() =>
                browse({
                  ...smb,
                  folder: smb.folder.split('/').slice(0, -1).join('/'),
                  ...(smb.folder ? {} : { share: '' }),
                })
              }
            >
              Up
            </Button>
          </div>
          {Array.isArray(listing) && (
            <div className="max-h-64 overflow-auto mt-2">
              {listing.map((x) => (
                <button
                  type="button"
                  className="block w-full text-left px-2 py-1 hover:bg-neutral-700"
                  key={x.name}
                  onClick={() =>
                    browse(
                      smb.share
                        ? { ...smb, folder: [smb.folder, x.name].filter(Boolean).join('/') }
                        : { ...smb, share: x.name, folder: '' },
                    )
                  }
                >
                  📁 {x.name}
                </button>
              ))}
              {!listing.length && <p className="text-sm">No subfolders.</p>}
            </div>
          )}
          <Button
            disabled={!tested || busy || !smb.share}
            onClick={() => {
              void choose({ id: uid(), remote: { protocol: 'smb', ...smb }, enabled: true });
            }}
          >
            Use selected folder
          </Button>
        </>
      ) : mode === 'remote' ? (
        <>
          <Field label="Protocol">
            <select className="w-full bg-neutral-800 p-2 rounded" value={remote.protocol} onChange={(e) => changeRemote({ protocol: e.target.value, port: '', folder: '', bucket: '' })}>
              {['nfs', 'webdav', 'sftp', 'ftp', 'ftps', 's3'].map((v) => <option key={v} value={v}>{v.toUpperCase()}</option>)}
            </select>
          </Field>
          <div className="grid sm:grid-cols-2 gap-2 my-2">
            {([
              ...(['webdav','s3'].includes(remote.protocol) ? [['Service URL','url']] : [['Server','host'],['Port (optional)','port']]),
              ...(remote.protocol === 'nfs' ? [['Export (or browse)','export'],['NFS version (3 or 4)','version'],['Mount port (optional)','mountPort'],['UID (default 1000)','uid'],['GID (default 1000)','gid']] : remote.protocol === 's3' ? [['Bucket (or browse)','bucket'],['Region','region'],['Access key','user'],['Secret key','password']] : [['Username','user'],['Password','password']]),
              ...(remote.protocol === 'sftp' ? [['Trusted SSH known_hosts line','hostKey']] : []),
              ['Folder','folder'],
            ]).map(([label,k]) => <Field key={k} label={label}><Input type={k === 'password' ? 'password' : 'text'} value={remote[k] ?? ''} onChange={(v) => changeRemote({[k]:v})}/></Field>)}
          </div>
          <div className="flex gap-2 flex-wrap">
            <Button disabled={busy} onClick={() => browseRemote()}>Browse / test connection</Button>
            <Button disabled={busy || (!remote.folder && !remote.bucket && !remote.export)} onClick={() => browseRemote({...remote, folder: remote.folder.split('/').slice(0,-1).join('/'), ...(remote.folder ? {} : {bucket:'',export:''})})}>Up</Button>
          </div>
          {Array.isArray(listing) && <div className="max-h-64 overflow-auto mt-2">{listing.map((x) => <button type="button" className="block w-full text-left px-2 py-1 hover:bg-neutral-700" key={x.name} onClick={() => browseRemote(remote.protocol === 's3' && !remote.bucket ? {...remote,bucket:x.name} : remote.protocol === 'nfs' && !remote.export ? {...remote,export:x.name} : {...remote,folder:[remote.folder,x.name].filter(Boolean).join('/')})}>📁 {x.name}</button>)}{!listing.length && <p className="text-sm">No subfolders.</p>}</div>}
          <Button disabled={!tested || busy} onClick={() => { void choose({id:uid(),remote,enabled:true}); }}>Use selected folder</Button>
        </>
      ) : (
        <>
          <div className="flex gap-2">
            <Input
              value={local}
              onChange={(v) => {
                P(v);
                T(false);
              }}
            />
            <Button disabled={busy} onClick={() => folder()}>
              Browse / test
            </Button>
            <Button
              disabled={local === (mode==='host'?'/':'/media') || busy}
              onClick={() => {const parent=local.split('/').slice(0,-1).join('/');folder(mode==='host'&&['/run','/var'].includes(parent)?'/':parent||(mode==='host'?'/':'/media'));}}
            >
              Up
            </Button>
          </div>
          {mode==='host'&&listing?.drives?.length>0&&<div className="flex flex-wrap gap-2 my-2">{listing.drives.map(p=><Button key={p} disabled={busy} onClick={()=>folder(p)}>{p}</Button>)}</div>}
          {listing?.entries?.map((x) => (
            <button
              type="button"
              className="block w-full text-left px-2 py-1 hover:bg-neutral-700"
              key={x.path}
              onClick={() => folder(x.path)}
            >
              📁 {x.name}
            </button>
          ))}
          {listing?.entries && (
            <p className="text-sm">
              {bytes(listing.free)} free · {listing.writable ? 'Writable' : 'Read-only'} ·{' '}
              {mode==='host'?'Drive: '+listing.mount:listing.mounted ? 'Separate mount' : 'Subfolder'}
            </p>
          )}
          <Button
            disabled={!tested || busy}
            onClick={() => {
              if(mode==='host')void choose({id:uid(),remote:{protocol:'host',folder:local,mount:listing.mount},enabled:true});
              else {onAdd({ id: uid(), path: local, enabled: true });T(false);}
            }}
          >
            Use selected folder
          </Button>
        </>
      )}
      {busy && <p>Connecting…</p>}
      {err && <p className="text-red-300 text-sm break-all">{err}</p>}
      {tested && <p className="text-green-300 text-sm">Folder is accessible.</p>}
    </div>
  );
}
