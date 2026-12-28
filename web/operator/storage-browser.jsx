// Pick a folder on this computer or on network storage.
// Each kind of network storage is a server-side adapter: this form shows the
// fields it declares and opens folders through it. Credentials go only to the
// private operator API.
import React, { useEffect, useState } from 'react';
import { Button, Field, Input, Tabs, Note, Fail, api, bytes, uid } from '../ui.jsx';
import { Icon } from '../browser/icon.jsx';

const NETWORK = 'Network storage';
const parent = (p) => p.split('/').slice(0, -1).join('/');

const Folders = ({ names, open }) => (
  <div className="max-h-64 overflow-auto my-2 surface">
    {names.map((name) => (
      <button
        type="button"
        key={name}
        className="block w-full text-left px-2 py-1 hover:bg-neutral-700"
        onClick={() => open(name)}
      >
        <Icon folder />
        {name}
      </button>
    ))}
    {!names.length && <p className="text-sm p-2 text-slate-400">No subfolders.</p>}
  </div>
);

export function StorageBrowser({ onAdd, writable = false }) {
  const [adapters, setAdapters] = useState([]),
    [mode, setMode] = useState(null),
    [servers, setServers] = useState([]);
  // Network: the connection being browsed and the ones above it, for Up.
  const [remote, setRemote] = useState(null),
    [trail, setTrail] = useState([]);
  const [listing, setListing] = useState(null),
    [local, setLocal] = useState('/');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [ready, setReady] = useState(false);
  const network = adapters.filter((a) => a.picker === 'connection');
  const drives = adapters.find((a) => a.picker === 'drives');
  const tabs = [drives?.name, network.length && NETWORK].filter(Boolean);
  const adapter = adapters.find((a) => a.protocol === remote?.protocol);

  async function attempt(work) {
    setBusy(true);
    setError('');
    setReady(false);
    try {
      await work();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const discover = () =>
    api('nas/discover').then(
      (d) => {
        setServers(d.servers || []);
        if (d.error) setError(d.error);
      },
      (e) => setError(e.message),
    );
  useEffect(() => {
    api('storage/adapters').then(
      (list) => {
        setAdapters(list);
        switchTo(list.find((a) => a.picker === 'drives')?.name, list);
      },
      (e) => setError(e.message),
    );
    discover();
  }, []);

  // A found server opens at once, and so does its only share or export.
  const browse = (next, above = trail, auto = false) =>
    attempt(async () => {
      const open = (r) => api('nas/browse', { method: 'POST', body: JSON.stringify(r) });
      let d = await open(next);
      if (auto && d.missing && d.items.length === 1) {
        above = [...above, d.remote];
        d = await open(d.items[0].remote);
      }
      setRemote(d.remote);
      setTrail(above);
      setListing(d.items);
      setReady(!d.missing);
    });
  const folder = (p = local) =>
    attempt(async () => {
      const d = await api('setup/host-folders?path=' + encodeURIComponent(p));
      setLocal(d.path || p);
      setListing(d);
      setReady(d.selectable && (!writable || d.writable));
    });
  function switchTo(next, list = adapters) {
    setMode(next);
    setListing(null);
    setReady(false);
    setError('');
    setTrail([]);
    const first = list.find((a) => a.picker === 'connection');
    if (next === NETWORK) setRemote((x) => x || first?.draft);
    else if (next) {
      setLocal('/');
      folder('/');
    }
  }
  const edit = (patch) => {
    setRemote((x) => ({ ...x, ...patch }));
    setListing(null);
    setReady(false);
    setTrail([]);
  };
  const pick = (server) => {
    switchTo(NETWORK);
    setRemote(server.remote);
    browse(server.remote, [], true);
  };
  const label = (protocol) => adapters.find((a) => a.protocol === protocol)?.name || protocol;

  return (
    <div className="surface p-2 mt-2 flex flex-col gap-2">
      {tabs.length > 0 && (
        <Tabs label="Where" tabs={tabs} value={mode} onChange={(k) => switchTo(k)} />
      )}
      {servers.length > 0 && (
        <div className="flex flex-wrap gap-2 items-center text-sm">
          <span className="text-slate-400">Found on the network:</span>
          {Object.entries(Object.groupBy(servers, (x) => x.host)).map(([host, services]) => (
            <span key={host} className="flex flex-wrap items-center gap-1">
              {services[0].name} ({host}){' '}
              {services.map((x) => (
                <Button key={x.protocol + (x.port || '')} onClick={() => pick(x)}>
                  {label(x.protocol)}
                </Button>
              ))}
            </span>
          ))}
          <Button onClick={discover}>Search again</Button>
        </div>
      )}

      {mode === NETWORK && adapter && (
        <>
          <div className="grid sm:grid-cols-3 gap-2">
            <Field label="Kind">
              <select
                className="field-input"
                value={remote.protocol}
                onChange={(e) => edit(network.find((a) => a.protocol === e.target.value).draft)}
              >
                {network.map((a) => (
                  <option key={a.protocol} value={a.protocol}>
                    {a.name}
                  </option>
                ))}
              </select>
            </Field>
            {adapter.fields.map((f) => (
              <Field key={f.key} label={f.label}>
                <Input
                  type={f.secret ? 'password' : 'text'}
                  value={remote[f.key] ?? ''}
                  onChange={(v) => edit({ [f.key]: v })}
                />
              </Field>
            ))}
          </div>
          <div className="flex gap-2">
            <Button disabled={busy} onClick={() => browse(remote, [])}>
              Connect
            </Button>
            <Button
              disabled={busy || !trail.length}
              onClick={() => browse(trail.at(-1), trail.slice(0, -1))}
            >
              Up
            </Button>
          </div>
          {listing && (
            <Folders
              names={listing.map((x) => x.name)}
              open={(name) =>
                browse(listing.find((x) => x.name === name).remote, [...trail, remote])
              }
            />
          )}
          {!adapter.writable && (
            <Note>
              {adapter.name} {writable ? 'cannot hold the cache' : 'libraries are read-only here'}.
            </Note>
          )}
          <Button
            disabled={!ready || busy || (writable && !adapter.writable)}
            onClick={() => onAdd({ id: uid(), remote, enabled: true })}
          >
            Use this folder
          </Button>
        </>
      )}

      {mode && mode !== NETWORK && (
        <>
          <div className="flex gap-2">
            <Input
              aria-label="Folder path"
              value={local}
              onChange={(v) => {
                setLocal(v);
                setReady(false);
              }}
            />
            <Button disabled={busy} onClick={() => folder()}>
              Open
            </Button>
            <Button
              disabled={busy || local === '/'}
              onClick={() => {
                const p = parent(local);
                folder(['/run', '/var'].includes(p) ? '/' : p || '/');
              }}
            >
              Up
            </Button>
          </div>
          {listing?.drives?.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {listing.drives.map((p) => (
                <Button key={p} disabled={busy} onClick={() => folder(p)}>
                  {p}
                </Button>
              ))}
            </div>
          )}
          {listing?.entries && (
            <>
              <Folders
                names={listing.entries.map((x) => x.name)}
                open={(name) => folder(listing.entries.find((x) => x.name === name).path)}
              />
              <Note>
                {bytes(listing.free)} free · {listing.writable ? 'writable' : 'read-only'} · drive{' '}
                {listing.mount}
              </Note>
            </>
          )}
          <Button
            disabled={!ready || busy}
            onClick={() =>
              onAdd({
                id: uid(),
                remote: { protocol: drives.protocol, folder: local, mount: listing.mount },
                enabled: true,
              })
            }
          >
            Use this folder
          </Button>
        </>
      )}

      {busy && <Note>Connecting…</Note>}
      <Fail>{error}</Fail>
      {ready && !busy && <p className="text-sm text-green-300">Folder is reachable.</p>}
    </div>
  );
}
