// Network: the shared library, connections to other installations, network
// settings and the cache this installation keeps for the network.
import React, { useState } from 'react';
import { Button, Card, Check, Field, Group, Input, SizeInput, Stat, Stats, Bar, Table, Note, Warn, bytes, mbps, uid, libraryLabel, sectionEditor } from '../ui.jsx';
import { StorageBrowser } from './storage-browser.jsx';

function SharedLibrary({ c, save, busy, s }) {
  const n = s?.network, lib = s?.sharedLibrary;
  const join = (enabled) => save({ ...c, network: { ...c.network, enabled } });
  if (!n?.enabled) return <Card title="Shared library" meta="Not joined">
    <p className="text-sm">Exchange media with other installations: folders you share become part of everyone’s library.</p>
    <Button disabled={busy} onClick={() => join(true)}>Join shared library</Button>
  </Card>;
  const state = !n.shaped ? 'Waiting for the bandwidth limiter' : !n.stores.some((x) => x.online) ? 'Starting'
    : n.connectivity?.connected ? 'Connected' : 'Looking for other installations';
  return <Card title="Shared library" meta={state} actions={<Button disabled={busy} onClick={() => join(false)}>Leave shared library</Button>}>
    <Stats>
      <Stat label="Shared from here" value={lib?.published || 0} />
      <Stat label="From other installations" value={lib?.remoteOriginals || 0} />
      <Stat label="Cached here" value={lib?.copied || 0} />
      <Stat label="Titles known" value={n.catalogCount || 0} />
      <Stat label="Installations" value={n.connectivity?.connected ?? 0} note="connected" />
    </Stats>
    <Warn>{n.error}</Warn><Warn>{lib?.error}</Warn>
    <Note>Choose which folders are shared in Library → Files → Folder settings.</Note>
  </Card>;
}

const REACH = { verified: 'Verified', partial: 'Partly verified', unverified: 'Not verified' };

function Connections({ n }) {
  const x = n.connectivity;
  if (!x) return null;
  const checked = (port, protocol) => x.verified?.some((v) => v.port === port && v.protocol === protocol) ? '✓' : '–';
  const relays = n.stores.filter((r) => r.relayEnabled && r.relayLoad?.opened);
  return <Card title="Connections" meta={x.connected + ' connected · ' + x.direct + ' direct · ' + x.relayed + ' relayed'}>
    <Table label="Installations" head={['Installation', 'Route', 'State', 'Free cache']} empty="No other installation found yet."
      rows={n.peers.map((p) => ({ key: p.peer, cells: [p.name, p.route || '–',
        <span className={p.online ? 'text-green-300' : 'text-amber-300'}>{p.online ? 'Online' : p.error || 'Offline'}</span>, bytes(p.free)] }))} />
    <Group title={'Incoming connections · ' + (REACH[x.reachability] || x.reachability)}>
      <Table label="Peer ports" head={['Port', 'TCP', 'UDP']} rows={(x.activePorts || []).map((port) =>
        ({ key: port, cells: [port, checked(port, 'TCP'), checked(port, 'UDP')] }))} />
      <div className="text-sm">
        <div>LAN address {x.lanAddress || 'unknown'}</div>
        {x.method && <div className="text-slate-400">{x.method}{x.address ? ' · ' + x.address : ''}</div>}
        <Warn>{x.error}</Warn>
        <Warn>{x.privateWAN && 'The router has a private WAN address (CGNAT or a second router). Forward through both, or get a public IPv4 address.'}</Warn>
        {x.reachability !== 'verified' && <p className="mt-1">Forward TCP and UDP ports 4001–4008 on the router to {x.lanAddress || 'this computer'}, same port numbers inside and out.</p>}
      </div>
    </Group>
    <Group title="Bandwidth">
      <div className="text-sm">Sending {mbps(n.bandwidth?.uploadKbps)} to the internet of {mbps(n.uploadKbps)} allowed · receiving {mbps(n.bandwidth?.downloadKbps)}</div>
      {relays.map((r) => <div key={r.id} className="text-sm">Relaying {r.relayLoad.active} connections · {bytes(r.relayLoad.bytes)} forwarded</div>)}
    </Group>
  </Card>;
}

function Settings({ n, edit }) {
  return <Card title="Network settings">
    <Group title="Transfers">
      <Field label="Internet upload limit (Mbps)">
        <Input type="number" min="0.064" step="0.1" value={n.uploadKbps / 1000} onChange={(v) => edit({ uploadKbps: Math.round(v * 1000) })} />
      </Field>
      <Field label="Copies of each title to keep across installations"><Input type="number" min="1" value={n.replicas} onChange={(replicas) => edit({ replicas })} /></Field>
    </Group>
    <Group title="Reachability">
      <Field label="Public address (only if detection fails)"><Input value={n.publicHost} placeholder="Detected automatically" onChange={(publicHost) => edit({ publicHost })} /></Field>
      <div className="flex flex-col gap-1">
        <Check label="Ask the router to forward ports (UPnP)" value={n.autoMapping} onChange={(autoMapping) => edit({ autoMapping })} />
        <Check label="Relay for installations that cannot connect directly" value={n.relay} onChange={(relay) => edit({ relay })} />
      </div>
    </Group>
  </Card>;
}

// One cache location: what it holds against its allocation, and its limits.
function Location({ loc, x, update, remove, last }) {
  const name = loc.remote ? x?.path || libraryLabel(loc) : loc.path === '/data/storage' ? 'Application storage' : loc.path;
  return <div className="border-t border-neutral-700 pt-2 mt-2 first:border-0 first:mt-0">
    <div className="flex justify-between gap-2 flex-wrap"><strong className="break-all">{name}</strong>
      <span className="text-sm">{!loc.enabled ? 'Off' : x?.online ? bytes(x.used) + ' of ' + bytes(x.maxBytes) + ' · ' + bytes(x.available) + ' free' : ''}</span></div>
    {loc.enabled && x?.online && <><Bar value={x.used} max={x.maxBytes} label={name + ' usage'} />
      <Note>{bytes(x.protectedBytes)} kept · {bytes(x.reclaimableBytes)} can be freed · {bytes(x.reserved)} reserved for writes
        {x.free == null && ' · this storage does not report free space'}</Note></>}
    <Warn>{loc.enabled && !x?.online && (x?.error || 'Checking')}</Warn>
    <Warn>{x?.recoveryError}</Warn>
    <div className="grid sm:grid-cols-4 gap-2 items-end mt-1">
      <Field label="Allocation"><SizeInput value={loc.maxBytes} onChange={(maxBytes) => update({ maxBytes })} /></Field>
      <Field label="Keep free on the drive"><SizeInput value={loc.minFreeBytes} onChange={(minFreeBytes) => update({ minFreeBytes })} /></Field>
      <Check label="Use" value={loc.enabled} onChange={(enabled) => update({ enabled })} />
      <Button disabled={last} onClick={remove}>Remove (keeps files)</Button>
    </div>
  </div>;
}

function Cache({ c, set, s }) {
  const [adding, setAdding] = useState(false);
  const sum = s?.storageSummary;
  const update = (id, patch) => set((x) => ({ ...x, storage: x.storage.map((l) => l.id === id ? { ...l, ...patch } : l) }));
  function add(root) {
    const slot = Array.from({ length: 8 }, (_, i) => i).find((i) => !c.storage.some((l) => l.slot === i));
    if (slot === undefined || (root.path && c.storage.some((l) => l.path === root.path))) return;
    set((x) => ({ ...x, storage: [...x.storage, { id: uid(), slot, ...(root.remote ? { remote: root.remote } : { path: root.path }),
      enabled: true, maxBytes: 45e9, minFreeBytes: root.free === null ? 0 : 1e9 }] }));
    setAdding(false);
  }
  return <Card title="Cache" meta={sum ? bytes(sum.used) + ' of ' + bytes(sum.onlineAllocation) + ' · ' + bytes(sum.available) + ' free' : ''}
    actions={<Button disabled={c.storage.length >= 8} onClick={() => setAdding(!adding)}>{adding ? 'Cancel' : 'Add location'}</Button>}>
    <Note>Space this installation gives to the network so titles stay playable while their owner is offline. Attached libraries are never touched.</Note>
    <Warn>{sum?.unavailable > 0 && sum.unavailable + ' location' + (sum.unavailable === 1 ? ' is' : 's are') + ' unavailable'}</Warn>
    <div className="mt-2">{c.storage.map((loc) => <Location key={loc.id} loc={loc} x={s?.storage?.find((v) => v.id === loc.id)}
      update={(patch) => update(loc.id, patch)} last={c.storage.length === 1}
      remove={() => set((x) => ({ ...x, storage: x.storage.filter((l) => l.id !== loc.id) }))} />)}</div>
    {s?.storageVolumes?.length > 0 && <details className="mt-2 text-sm"><summary className="cursor-pointer text-slate-400">Drives</summary>
      <Table label="Drives" head={['Locations', 'Free', 'Capacity', 'Reserve']} rows={s.storageVolumes.map((v) => ({ key: v.id, cells: [
        v.locations.map((id) => { const p = s.storage.find((x) => x.id === id)?.path; return p === '/data/storage' ? 'Application storage' : p; }).join(' + '),
        bytes(v.free), bytes(v.capacity), bytes(v.reserve)] }))} />
    </details>}
    {adding && <StorageBrowser writable onAdd={add} />}
  </Card>;
}

export function NetworkPage({ c, set, save, busy, s }) {
  return <>
    <SharedLibrary c={c} save={save} busy={busy} s={s} />
    {s?.network.enabled && <Connections n={s.network} />}
    <Settings n={c.network} edit={sectionEditor(set, 'network')} />
    <Cache c={c} set={set} s={s} />
  </>;
}
