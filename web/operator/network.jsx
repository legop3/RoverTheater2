// Network: the shared library, connections to other installations, network
// settings and the cache this installation keeps for the network.
import React, { useState } from 'react';
import { Button, Card, Check, Field, Group, Input, SizeInput, Stat, Stats, Bar, Table, Note, Warn, bytes, mbps, libraryLabel, sectionEditor } from '../ui.jsx';
import { StorageBrowser } from './storage-browser.jsx';

function SharedLibrary({ c, save, busy, s }) {
  const n = s?.network, lib = s?.sharedLibrary;
  const join = (enabled) => save({ ...c, network: { ...c.network, enabled } });
  if (!n?.enabled) return <Card title="Shared library" meta="Not joined">
    <p className="text-sm">Exchange media with other installations: folders you share become part of everyone’s library.</p>
    <Button disabled={busy} onClick={() => join(true)}>Join shared library</Button>
  </Card>;
  const state = !n.shaped ? 'Waiting for the bandwidth limiter' : !n.repository?.online ? 'Starting'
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
  const relay = n.repository?.relayEnabled && n.repository.relayLoad?.opened ? n.repository.relayLoad : null;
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
        {x.reachability !== 'verified' && <p className="mt-1">Forward TCP and UDP port 4001 on the router to {x.lanAddress || 'this computer'}, same port number inside and out.</p>}
      </div>
    </Group>
    <Group title="Bandwidth">
      <div className="text-sm">Sending {mbps(n.bandwidth?.uploadKbps)} to the internet of {mbps(n.uploadKbps)} allowed · receiving {mbps(n.bandwidth?.downloadKbps)}</div>
      {relay && <div className="text-sm">Relaying {relay.active} connections · {bytes(relay.bytes)} forwarded</div>}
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
function Cache({ c, set, s }) {
  const [moving, setMoving] = useState(false);
  const loc = c.cache, x = s?.cache;
  const name = loc.remote ? x?.path || libraryLabel(loc) : loc.path === '/data/storage' ? 'Application storage' : loc.path;
  const update = (patch) => set((v) => ({ ...v, cache: { ...v.cache, ...patch } }));
  function move(root) {
    const { path, remote, ...rest } = loc;
    set((v) => ({ ...v, cache: { ...rest, ...(root.remote ? { remote: root.remote } : { path: root.path }), minFreeBytes: root.free === null ? 0 : rest.minFreeBytes } }));
    setMoving(false);
  }
  return <Card title="Cache" meta={x?.online ? bytes(x.used) + ' of ' + bytes(x.maxBytes) + ' · ' + bytes(x.available) + ' free' : ''}
    actions={<Button onClick={() => setMoving(!moving)}>{moving ? 'Cancel' : 'Change location'}</Button>}>
    <Note>Space this installation gives to the network so titles stay playable while their owner is offline. Attached libraries are never touched. Changing the location starts an empty cache there; the old files stay where they are.</Note>
    <div className="mt-2"><strong className="break-all">{name}</strong></div>
    {x?.online && <><Bar value={x.used} max={x.maxBytes} label="Cache usage" />
      <Note>{bytes(x.protectedBytes)} kept · {bytes(x.reclaimableBytes)} can be freed · {bytes(x.reserved)} reserved for writes
        {x.free == null && ' · this storage does not report free space'}</Note></>}
    <Warn>{!x?.online && (x?.error || 'Checking')}</Warn>
    <Warn>{x?.recoveryError}</Warn>
    <div className="grid sm:grid-cols-2 gap-2 items-end mt-1">
      <Field label="Allocation"><SizeInput value={loc.maxBytes} onChange={(maxBytes) => update({ maxBytes })} /></Field>
      <Field label="Keep free on the drive"><SizeInput value={loc.minFreeBytes} onChange={(minFreeBytes) => update({ minFreeBytes })} /></Field>
    </div>
    {moving && <StorageBrowser writable onAdd={move} />}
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
