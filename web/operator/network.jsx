// Network: joining the shared library, connectivity, the upload limit and the
// distributed cache locations.
import React, { useState } from 'react';
import { Button, Card, Check, Field, Input, SizeInput, bytes, uid, libraryLabel } from './ui.jsx';
import { StorageBrowser } from './storage-browser.jsx';

// Separate discovery, peer connections, router mappings and verified inbound reachability.
function Connectivity({ n }) {
  const x = n?.connectivity;
  if (!n?.enabled || !x) return null;
  const starting = !n.shaped || !n.stores.some((s) => s.online);
  const verified = x.reachability === 'verified',
    partial = x.reachability === 'partial';
  const ports = x.activePorts || [],
    checks = x.verified || [];
  let message;
  if (!n.shaped) message = 'Waiting for bandwidth protection.';
  else if (starting) message = 'Starting the shared library network.';
  else if (x.connected)
    message =
      x.connected +
      ' connected installation' +
      (x.connected === 1 ? '' : 's') +
      ' (' +
      x.direct +
      ' direct, ' +
      x.relayed +
      ' relayed).';
  else if (x.discovered)
    message =
      'Found ' +
      x.discovered +
      ' installation' +
      (x.discovered === 1 ? '' : 's') +
      ', but no connection yet. Trying direct and relay connections automatically.';
  else message = 'Waiting for other theater installations to join.';
  return (
    <div className="border-t border-neutral-700 mt-3 pt-2 text-sm">
      <strong>
        Connection: {x.connected ? 'Online' : x.discovered ? 'Connecting' : 'Waiting'}
      </strong>
      <p>{message}</p>
      {!starting && (
        <div className="mt-2">
          <strong className={verified ? 'text-green-300' : 'text-amber-300'}>
            Incoming connections:{' '}
            {verified
              ? 'Verified / optimal'
              : partial
                ? 'Partially verified'
                : x.discovered
                  ? 'Not verified'
                  : 'Waiting for a peer to test'}
          </strong>
          <p>
            {verified
              ? 'Other installations have successfully opened fresh TCP and UDP connections to all active peer ports.'
              : partial
                ? 'Some incoming peer ports have been verified. Forwarding both protocols is recommended for full connectivity.'
                : 'Direct incoming connectivity is preferred. Outbound and relay connections can work without it, but do not prove your ports are reachable.'}
          </p>
          {ports.length > 0 && (
            <p className="text-slate-400">
              Verified: {checks.length} / {ports.length * 2} active port/protocol combinations.{' '}
              {ports
                .map(
                  (port) =>
                    port +
                    ' ' +
                    ['TCP', 'UDP']
                      .map(
                        (protocol) =>
                          protocol +
                          (checks.some((c) => c.port === port && c.protocol === protocol)
                            ? ' ✓'
                            : ' N/A'),
                      )
                      .join(' / '),
                )
                .join(' · ')}
            </p>
          )}
          {x.method && (
            <p className="text-slate-400">
              {x.method}
              {x.address ? ' · ' + x.address : ''}
              {x.tcpPorts?.length || x.udpPorts?.length
                ? ' · router reports ' +
                  (x.tcpPorts?.length || 0) +
                  ' TCP and ' +
                  (x.udpPorts?.length || 0) +
                  ' UDP mappings'
                : ''}
              . Router reports alone do not verify incoming connectivity.
            </p>
          )}
          {!verified && (
            <>
              <p className="text-amber-300">
                {x.error || (!x.method && x.automatic ? 'Checking automatic router mapping.' : '')}{' '}
                {x.privateWAN
                  ? 'Your router may be behind CGNAT or another router. A public IPv4 address or forwarding through both routers may be needed.'
                  : ''}
              </p>
              <details className="mt-1">
                <summary>Recommended: enable direct connectivity</summary>
                <p>
                  Automatic port forwarding is attempted when supported. If incoming connectivity
                  stays unverified, forward TCP and UDP ports 4001–4008 on your router to{' '}
                  {x.lanAddress || 'the LAN IP of this theater computer'}. Use the same internal and
                  external ports. Do not forward the management or upload ports. If no public
                  address is detected, enter your public IP or hostname in Network → Network settings. Other installations will test the peer ports automatically. You
                  can still use the shared library via relays while arranging this.
                </p>
              </details>
            </>
          )}
        </div>
      )}
    </div>
  );
}
// Detailed repository and peer diagnostics, including actual bandwidth and transfer state.
function NetworkStatus({ n }) {
  if (!n) return null;
  return <Card title="Network activity" meta={!n.enabled?'Not joined':!n.shaped?'Waiting for bandwidth protection':'Connected to storage controller'}>
    <div className="grid sm:grid-cols-3 gap-2 text-sm">
      <div>Connected installations: {n.connectivity?.connected ?? 0}</div>
      <div>Upload limit: {n.uploadKbps/1000} Mbps</div>
      <div>Upload: {n.bandwidth?.uploadKbps==null?'N/A':(n.bandwidth.uploadKbps/1000).toFixed(2)+' Mbps'}</div>
      <div>Download: {n.bandwidth?.downloadKbps==null?'N/A':(n.bandwidth.downloadKbps/1000).toFixed(2)+' Mbps'}</div>
    </div>
    {n.stores.filter(r => r.relayEnabled && r.relayLoad).map(r =>
      <p key={r.id} className="mt-2 text-sm">
        Relay · {r.relayLoad.active} active circuits · {r.relayLoad.opened} opened · {bytes(r.relayLoad.bytes)} forwarded since startup
      </p>)}
    {n.error && <p className="text-amber-300 text-sm break-all">{n.error}</p>}
    <details className="mt-2 text-sm"><summary>Connection diagnostics</summary>
      {n.stores.map(r=><div key={r.id} className="border-t border-neutral-700 py-2 break-all">{r.path}: {r.online?'Online':'Offline'} · {r.connections.length} connections{r.error&&<p className="text-amber-300">{r.error}</p>}</div>)}
      {n.peers.map(p=><div key={p.peer} className="border-t border-neutral-700 py-1 break-all">{p.name} · {p.online?'Online':'Offline'} · {p.route||'Not connected'}{p.error&&<p>{p.error}</p>}</div>)}
    </details>
  </Card>;
}
function WritableLocations({ c, set, s }) {
  const [adding, A] = useState(false);
  const update = (id, patch) => set((x) => ({ ...x, storage: x.storage.map((loc) => loc.id === id ? {...loc,...patch} : loc) }));
  return <Card title="Writable storage" actions={<Button disabled={c.storage.length >= 8} onClick={() => A(!adding)}>{adding ? 'Close' : 'Add location'}</Button>}>
    <p className="text-sm text-slate-400">Set the cache allocation and minimum free space for each location.</p>
    {c.storage.map((loc) => {
      const status = s?.storage?.find((v) => v.id === loc.id);
      return <div key={loc.id} className="border border-neutral-700 rounded p-3 mt-2">
        <strong>{loc.remote?(status?.path||libraryLabel(loc)):loc.path === '/data/storage' ? 'Application storage' : loc.path}</strong>
        <LocationUsage status={status} enabled={loc.enabled}/>
        <div className="grid sm:grid-cols-2 gap-2 mt-2">
          <Field label="Managed storage allocation"><SizeInput value={loc.maxBytes} onChange={(maxBytes) => update(loc.id,{maxBytes})}/></Field>
          <Field label="Minimum free space on drive"><SizeInput value={loc.minFreeBytes} onChange={(minFreeBytes) => update(loc.id,{minFreeBytes})}/></Field>
          <Check label="Enabled" value={loc.enabled} onChange={(enabled) => update(loc.id,{enabled})}/>
          <Button disabled={c.storage.length === 1} onClick={() => set((x) => ({...x,storage:x.storage.filter((l) => l.id !== loc.id)}))}>Remove location (keep files)</Button>
        </div>
      </div>;
    })}
    {adding && <StorageBrowser writable onAdd={(root) => {
      const slot = Array.from({length:8},(_,i)=>i).find((i)=>!c.storage.some((l)=>l.slot===i));
      if(slot===undefined||(root.path&&c.storage.some(l=>l.path===root.path)))return;
      const connection=root.remote?{remote:root.remote}:{path:root.path};
      set((x)=>({...x,storage:[...x.storage,{id:uid(),slot,...connection,enabled:true,maxBytes:45e9,minFreeBytes:root.free===null?0:1e9}]}));
      A(false);
    }}/>}
  </Card>;
}
// Network behavior is separate from local storage capacity.
function NetworkConfig({ n, edit }) {
  return (
    <Card title="Network settings">
      <div className="grid sm:grid-cols-2 gap-2">
        <Field label="Installation name">
          <Input value={n.name} onChange={(name) => edit({ name })} />
        </Field>
        <Field label="Total upload limit (Mbps)">
          <Input type="number" min="0.064" step="0.1" value={n.uploadKbps / 1000}
            onChange={(v) => edit({ uploadKbps: Math.round(v * 1000) })} />
        </Field>
        <Field label="Desired installations per file">
          <Input type="number" value={n.replicas} onChange={(replicas) => edit({ replicas })} />
        </Field>
        <Field label="Public address override (normally empty)">
          <Input value={n.publicHost} onChange={(publicHost) => edit({ publicHost })} />
        </Field>
        <Check label="Automatically request router port mappings" value={n.autoMapping}
          onChange={(autoMapping) => edit({ autoMapping })} />
        <Check label="Allow this installation to relay traffic" value={n.relay}
          onChange={(relay) => edit({ relay })} />
      </div>
      <p className="text-sm text-slate-400 mt-2">
        Peer discovery is automatic. Direct inbound connectivity improves transfers.

      </p>
    </Card>
  );
}

// All three pages reuse this presentation of the same measured snapshot.
// Payload estimates are deliberately not added to admission headroom.
function LocationUsage({status:x,enabled=true}){
  if(!enabled)return <p className="text-sm">Disabled</p>;
  if(!x?.online)return <p className="text-sm text-amber-300 break-all">{x?.error||'Checking location'}</p>;
  const segments=[['protectedBytes','bg-amber-500'],['reclaimableBytes','bg-sky-500'],['unclassifiedBytes','bg-slate-500'],['reserved','bg-violet-500']];
  return <div className="text-sm">
    <div>{bytes(x.used)} managed · {bytes(x.maxBytes)} allocation · <strong>{bytes(x.available)} available now</strong></div>
    <div className="flex h-3 rounded overflow-hidden bg-neutral-700 my-2" aria-label="Measured usage and remaining reservations">
      {segments.map(([key,color])=><div key={key} className={color} style={{width:Math.min(100,100*(x[key]||0)/(x.maxBytes||1))+'%'}}/>)}
    </div>
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
      <span>Protected estimate: {bytes(x.protectedBytes)}</span>
      <span>Reclaimable estimate: {bytes(x.reclaimableBytes)}</span>
      <span>Other / unclassified: {bytes(x.unclassifiedBytes)}</span>
      <span>Reserved for writes: {bytes(x.reserved)}</span>
    </div>
    {x.activeReaders>0&&<p className="text-xs">{x.activeReaders} active stored-copy readers</p>}
    {x.free==null&&<p className="text-xs text-amber-300">This service reports no physical free space. Only the configured allocation can be enforced.</p>}
    {x.recoveryError&&<p className="text-amber-300 text-sm break-all">Interrupted transfer cleanup: {x.recoveryError}</p>}
    <details className="text-xs mt-2"><summary>Usage details</summary>
      <p>Network objects {bytes(x.replica)} · other {bytes(x.other)}</p>
      <p>Quota headroom {bytes(Math.max(0,x.quotaHeadroom))} · physical headroom {x.physicalHeadroom==null?'Not reported':bytes(Math.max(0,x.physicalHeadroom))}</p>
      {x.measuredAt&&<p>Last measured {new Date(x.measuredAt).toLocaleTimeString()}</p>}
    </details>
  </div>;
}
export function StorageOverview({status,navigate,detail=false}){
  const s=status?.storageSummary;
  if(!s)return <Card title="Storage">Checking locations…</Card>;
  return <>
    <Card title="Distributed cache" meta={s.unavailable?s.unavailable+' unavailable':s.online+' online'}
      actions={navigate&&<Button onClick={()=>navigate('Network')}>Manage cache</Button>}>
      <div className="grid sm:grid-cols-3 gap-3 text-sm">
        <div><strong className="text-lg">{bytes(s.available)}</strong><p>Available now, before reclamation</p></div>
        <div><strong className="text-lg">{bytes(s.used)}</strong><p>Cache usage / {bytes(s.onlineAllocation)} online allocation</p></div>
        <div><strong className="text-lg">{bytes(s.reserved)}</strong><p>Reserved for remaining writes</p></div>
        <div>{bytes(s.protectedBytes)} protected estimate</div>
        <div>{bytes(s.reclaimableBytes)} reclaimable estimate</div>
        <div>{bytes(s.unclassifiedBytes)} other / unclassified</div>
      </div>
      <p className="text-xs text-slate-400 mt-2">Physical reserve across detected drive groups: {bytes(s.physicalReserve)}. {s.unknownPhysicalVolumes>0&&s.unknownPhysicalVolumes+' groups have incomplete physical capacity measurements. '}Estimates use verified media sizes, not unique disk blocks. Actual reclaimed space is measured before admission. Attached originals are outside managed allocation.</p>
      {s.unavailable>0&&<p className="text-sm text-amber-300">{s.unavailable} enabled {s.unavailable===1?'location is':'locations are'} unavailable. Total configured allocation: {bytes(s.allocation)}. Unavailable usage is not included.</p>}
      {!detail&&status.storage.filter(x=>x.enabled&&!x.online).map(x=><p key={x.id} className="text-sm text-amber-300 break-all">{x.path}: {x.error}</p>)}
    </Card>
    {detail&&<Card title="Physical drive space" meta={status.storageVolumes.length+' drive groups'}>
      {status.storageVolumes.map(v=><div key={v.id} className="border-b border-neutral-700 py-2 text-sm">
        <strong className="break-all">{v.locations.map(id=>{const p=status.storage.find(x=>x.id===id)?.path;return p==='/data/storage'?'Application storage':p;}).join(' + ')}</strong>
        <div className="grid sm:grid-cols-3 gap-2 mt-1">
          <div>{v.free==null?'Free space not reported':bytes(v.free)+' physical free'}{v.capacity!=null?' / '+bytes(v.capacity):''}</div>
          <div>{bytes(v.reserve)} drive reserve</div><div>{bytes(v.reserved)} reserved writes on drive</div>
        </div>
      </div>)}
      <p className="text-xs text-slate-400 mt-2">Locations on the same detected volume share physical free space and the strictest reserve. Native services without reported capacity or reliable shared-volume identity are limited by their known allocation and observations.</p>
    </Card>}
  </>;
}
function StorageConfig({ c, set, s }) {
  return <>
    <StorageOverview status={s} detail/>
    <WritableLocations c={c} set={set} s={s}/>
    <Card title="Cache eviction">
      <p className="text-sm">Idle copies can be reclaimed even when the original is offline. Active readers keep their copies until playback or transfer ends.</p>
    </Card>
  </>;
}

export function NetworkPage({ c, set, save, busy, s }) {
  return <>
    <Card title="Shared library" meta={s?.network.enabled ? 'Joined' : 'Not joined'}>
            {s?.network.enabled ? (
              <>
                <div className="grid sm:grid-cols-3 gap-3 text-sm">
                  <div>
                    <strong>{s.sharedLibrary?.published || 0}</strong> original titles shared
                  </div>
                  <div>
                    <strong>{s.sharedLibrary?.remoteOriginals || 0}</strong> remote originals
                  </div>
                  <div>
                    <strong>{s.network.connectivity?.connected ?? 0}</strong> connected peers
                  </div>
                  <div>
                    {s.sharedLibrary?.copied || 0} originals cached here
                  </div>
                  <div>{s.sharedLibrary?.peerStreams || 0} streams from peers</div>
                  <div>{s.network.localCount} verified media objects stored here</div>
                </div>
                <p className="text-sm mt-2">
                  {!s.network.shaped
                    ? 'Waiting for bandwidth controller.'
                    : !s.network.stores.some((x) => x.online)
                      ? 'Starting storage network…'
                      : s.network.connectivity?.connected
                        ? 'Connected to the shared library.'
                        : 'Waiting for a connection to other installations. Your originals do not need to be copied before they can be shared.'}
                </p>
                {[s.network.error, s.sharedLibrary?.error].filter(Boolean).map((e, i) => (
                  <p key={i} className="text-amber-300 text-sm">
                    {e}
                  </p>
                ))}
                <div className="flex flex-wrap gap-2 mt-2 items-center">
                  <Button onClick={() => save({ ...c, network: { ...c.network, enabled: false } })} disabled={busy}>
                    Leave shared library
                  </Button>
                </div>
              </>
            ) : (
              <>
                <p className="text-sm">Choose shared folders in Library → Folders. Cache participation works without attached media.</p>
                <div className="mt-2">
                  <Button
                    disabled={busy}
                    onClick={() =>
                      save({
                        ...c,
                        network: { ...c.network, enabled: true },
                      })
                    }
                  >
                    Join shared library
                  </Button>
                </div>
              </>
            )}
          </Card>
    <NetworkConfig n={c.network} edit={(patch) => set((x) => ({ ...x, network: { ...x.network, ...patch } }))} />
    <NetworkStatus n={s?.network} />
    {s?.network.enabled && <Card title="Connectivity"><Connectivity n={s.network} /></Card>}
    <StorageConfig c={c} set={set} s={s} />
  </>;
}
