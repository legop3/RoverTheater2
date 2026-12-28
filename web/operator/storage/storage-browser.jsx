// Pick a folder on this computer or on network storage.
// Each kind of network storage is a server-side adapter: this form shows the
// fields it declares and opens folders through it. Credentials go only to the
// private operator API.
import React, { useEffect, useState } from 'react';
import { Tabs, Note, Fail, api } from '../../ui.jsx';
import { FoundServers, NetworkFolder, HostFolder } from './forms.jsx';

const NETWORK = 'Network storage';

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
        <FoundServers servers={servers} label={label} pick={pick} discover={discover} />
      )}
      {mode === NETWORK && adapter && (
        <NetworkFolder
          network={network}
          adapter={adapter}
          remote={remote}
          edit={edit}
          busy={busy}
          browse={browse}
          trail={trail}
          listing={listing}
          ready={ready}
          writable={writable}
          onAdd={onAdd}
        />
      )}
      {mode && mode !== NETWORK && (
        <HostFolder
          local={local}
          setLocal={setLocal}
          setReady={setReady}
          busy={busy}
          folder={folder}
          listing={listing}
          ready={ready}
          drives={drives}
          onAdd={onAdd}
        />
      )}
      {busy && <Note>Connecting…</Note>}
      <Fail>{error}</Fail>
      {ready && !busy && <p className="text-sm text-green-300">Folder is reachable.</p>}
    </div>
  );
}
