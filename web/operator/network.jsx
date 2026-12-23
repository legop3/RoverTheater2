// Network: the shared library, connections to other installations, network
// settings and the cache this installation keeps for the network.
import React, { useState } from 'react';
import {
  Button,
  Card,
  Field,
  Group,
  Input,
  SizeInput,
  Stat,
  Stats,
  Bar,
  Table,
  Note,
  Warn,
  bytes,
  mbps,
  libraryLabel,
  sectionEditor,
} from '../ui.jsx';
import { StorageBrowser } from './storage-browser.jsx';

function SharedLibrary({ c, save, busy, s }) {
  const n = s?.network,
    lib = s?.sharedLibrary;
  const join = (enabled) => save({ ...c, network: { ...c.network, enabled } });
  if (!n?.enabled)
    return (
      <Card title="Shared library" meta="Not joined">
        <p className="text-sm">
          Exchange media with other installations: folders you share become part of everyone’s
          library.
        </p>
        <Button disabled={busy} onClick={() => join(true)}>
          Join shared library
        </Button>
      </Card>
    );
  const state = !n.shaped
    ? 'Waiting for the bandwidth limiter'
    : !n.repository?.online
      ? 'Starting'
      : n.connectivity?.connected
        ? 'Connected'
        : 'Looking for other installations';
  return (
    <Card
      title="Shared library"
      meta={state}
      actions={
        <Button disabled={busy} onClick={() => join(false)}>
          Leave shared library
        </Button>
      }
    >
      <Stats>
        <Stat
          label="Shared from here"
          value={lib?.published || 0}
          note={lib?.pending ? lib.pending + ' being added' : null}
        />
        <Stat label="From other installations" value={lib?.remoteOriginals || 0} />
        <Stat label="Cached here" value={n.localCount || 0} />
        <Stat label="Titles known" value={n.catalogCount || 0} />
        <Stat label="Installations" value={n.connectivity?.connected ?? 0} note="connected" />
      </Stats>
      <Warn>{n.error}</Warn>
      <Warn>{lib?.error}</Warn>
    </Card>
  );
}

// Installations connect on the LAN, or at the public address an operator
// gives with its port forwarded (PLAN.md 1.4 Sharing item 4).
function Connections({ n }) {
  const x = n.connectivity;
  if (!x) return null;
  return (
    <Card
      title="Connections"
      meta={
        x.connected +
        ' connected' +
        (x.unreachable ? ' · ' + x.unreachable + ' cannot connect' : '')
      }
    >
      <Table
        label="Installations"
        head={['Installation', 'State', 'Free cache']}
        empty="No other installation found yet."
        rows={n.peers.map((p) => ({
          key: p.peer,
          cells: [
            p.name,
            <span className={p.connected ? 'text-green-300' : 'text-amber-300'}>
              {p.connected ? 'Connected' : p.online ? p.error || 'Connecting' : 'Offline'}
            </span>,
            bytes(p.free),
          ],
        }))}
      />
      <Group title="Reaching this installation">
        <div className="text-sm">
          <div>LAN address {x.lanAddress || 'unknown'}</div>
          <div>
            {x.address
              ? 'Public address ' + x.address
              : 'No public address: only installations on this LAN, or with a public address of their own, can connect.'}
          </div>
          <p className="mt-1 text-slate-400">
            To let installations on other LANs connect, forward a TCP and UDP port on the router to
            port 4001 at {x.lanAddress || 'this computer'}, and enter the router's public address
            (with :port if it is not 4001) under Network settings.
          </p>
        </div>
      </Group>
      <Group title="Bandwidth">
        <div className="text-sm">
          Sending {mbps(n.bandwidth?.uploadKbps)} to the internet of {mbps(n.uploadKbps)} allowed ·
          receiving {mbps(n.bandwidth?.downloadKbps)}
        </div>
      </Group>
    </Card>
  );
}

function Settings({ n, edit }) {
  return (
    <Card title="Network settings">
      <Group title="Transfers">
        <Field label="Internet upload limit (Mbps)">
          <Input
            type="number"
            min="0.064"
            step="0.1"
            value={n.uploadKbps / 1000}
            onChange={(v) => edit({ uploadKbps: Math.round(v * 1000) })}
          />
        </Field>
        <Field label="Copies of each title to keep across installations">
          <Input
            type="number"
            min="1"
            value={n.replicas}
            onChange={(replicas) => edit({ replicas })}
          />
        </Field>
      </Group>
      <Group title="Public address">
        <Field label="Address other LANs dial (host or IPv4, :port if not 4001)">
          <Input
            value={n.publicAddress}
            placeholder="None: LAN only"
            onChange={(publicAddress) => edit({ publicAddress })}
          />
        </Field>
      </Group>
    </Card>
  );
}

// One cache location: what it holds against its allocation, and its limits.
function Cache({ c, set, s }) {
  const [moving, setMoving] = useState(false);
  const loc = c.cache,
    x = s?.cache;
  const name = loc.remote
    ? x?.path || libraryLabel(loc)
    : loc.path === '/data/storage'
      ? 'Application storage'
      : loc.path;
  const update = (patch) => set((v) => ({ ...v, cache: { ...v.cache, ...patch } }));
  function move(root) {
    const { path, remote, ...rest } = loc;
    set((v) => ({
      ...v,
      cache: { ...rest, ...(root.remote ? { remote: root.remote } : { path: root.path }) },
    }));
    setMoving(false);
  }
  return (
    <Card
      title="Cache"
      meta={
        x?.online
          ? bytes(x.used) + ' of ' + bytes(x.maxBytes) + ' · ' + bytes(x.available) + ' free'
          : ''
      }
      actions={
        <Button onClick={() => setMoving(!moving)}>{moving ? 'Cancel' : 'Change location'}</Button>
      }
    >
      <Note>
        Space this installation gives to the network so titles stay playable while their owner is
        offline. Attached libraries are never touched. Changing the location starts an empty cache
        there; the old files stay where they are.
      </Note>
      <div className="mt-2">
        <strong className="break-all">{name}</strong>
      </div>
      {x?.online && (
        <>
          <Bar value={x.used} max={x.maxBytes} label="Cache usage" />
          <Note>
            {bytes(x.protectedBytes)} in use · {bytes(x.reclaimableBytes)} can be freed
          </Note>
        </>
      )}
      <Warn>{!x?.online && (x?.error || 'Checking')}</Warn>
      <div className="grid sm:grid-cols-2 gap-2 items-end mt-1">
        <Field label="Allocation">
          <SizeInput value={loc.maxBytes} onChange={(maxBytes) => update({ maxBytes })} />
        </Field>
        <Field label="Keep free on the drive">
          <SizeInput
            value={loc.minFreeBytes}
            onChange={(minFreeBytes) => update({ minFreeBytes })}
          />
        </Field>
      </div>
      {moving && <StorageBrowser writable onAdd={move} />}
    </Card>
  );
}

export function NetworkPage({ c, set, save, busy, s }) {
  return (
    <>
      <SharedLibrary c={c} save={save} busy={busy} s={s} />
      {s?.network.enabled && <Connections n={s.network} />}
      <Settings n={c.network} edit={sectionEditor(set, 'network')} />
      <Cache c={c} set={set} s={s} />
    </>
  );
}
