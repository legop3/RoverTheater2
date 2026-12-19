import { defaultModes, roomModes } from '../server/access-modes.mjs';
// Private operator application. Uses the actual pinned MRR CardFrame components and theme styles. Playback is controlled through MRR chat, not this UI.

import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { PAGE_THEME_OPTIONS, getPageThemeClass } from '@mrr/themes/catalog.js';
import { themeGapClass } from '@mrr/themes/layout.js';
import './style.css';
import { supportsLibraryWrites } from '../server/library-paths.mjs';
// Capacity totals come from the storage coordinator, never from browser-side summation.
const uid = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) =>
    v.toString(16).padStart(2, '0'),
  ).join('');
const bytes = (n) =>
  n == null
    ? 'N/A'
    : n >= 1e12
      ? (n / 1e12).toFixed(2) + ' TB'
      : n >= 1e9
        ? (n / 1e9).toFixed(2) + ' GB'
        : (n / 1e6).toFixed(1) + ' MB';
const time = (n) =>
  Number.isFinite(n) ? Math.floor(n / 60) + ':' + String(Math.floor(n % 60)).padStart(2, '0') : 'N/A';
// Common same-origin operator API helper; surface backend error messages.
async function api(p, o) {
  const r = await fetch('/api/' + p, { ...o, headers: { 'Content-Type': 'application/json' } }),
    d = await r.json();
  if (!r.ok) throw Error(d.error || r.statusText);
  return d;
}
// Shared styling wrappers keep form components consistent with the upstream theme.
const Button = ({ children, ...p }) => (
  <button type="button" className="button-dark px-2 py-1 disabled:opacity-50" {...p}>
    {children}
  </button>
);
const Field = ({ label, children }) => (
  <label className="flex flex-col gap-1 text-sm">
    <span className="text-slate-300">{label}</span>
    {children}
  </label>
);
const Input = ({ value, onChange, ...p }) => (
  <input
    className="field-input min-w-0 px-2 py-1"
    value={value}
    onChange={(e) => onChange(p.type === 'number' ? Number(e.target.value) : e.target.value)}
    {...p}
  />
);
const Check = ({ label, value, onChange }) => (
  <label className="flex items-center gap-2 text-sm">
    <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />
    {label}
  </label>
);
const Card = ({ children, ...props }) => (
  <CardFrame {...props} bodyClassName="p-2">
    {children}
  </CardFrame>
);
// Summarize current playback, setup readiness, storage/network activity and diagnostics.
function Overview({ s, c, navigate }) {
  if (!s) return <Card title="Connecting">Waiting for backend…</Card>;
  return (
    <>
      <Card
        title="Your theater"
        meta={
          s.theaters.some((t) => t.state === 'playing')
            ? 'Playing'
            : s.theaters.some((t) => t.mrr.connected)
              ? 'Connected'
              : 'Setup'
        }
      >
        <div className="grid sm:grid-cols-3 gap-2 text-sm">
          <div>
            <div className="text-lg font-semibold">
              {s.theaters.filter((t) => t.mrr.connected).length} connected
            </div>
            <p className="text-slate-400">Theaters on MRR</p>
          </div>
          <div>
            <div className="text-lg font-semibold">{s.library.available} local files</div>
            <p className="text-slate-400">
              {s.library.scanning
                ? 'Scanning your folders…'
                : (s.sharedLibrary?.remoteOriginals || 0) + ' remote originals'}
            </p>
          </div>
          <div>
            <div className="text-lg font-semibold">
              {s.network.enabled
                ? (s.network.connectivity?.connected ?? 0) + ' connected'
                : 'Not joined'}
            </div>
            <p className="text-slate-400">Shared library</p>
          </div>
        </div>
        {navigate && (
          <div className="mt-3 space-y-2">
            {!c?.theaters.some((t) => t.enabled && t.mrrUrl) && (
              <div className="flex justify-between gap-2 items-center">
                <span>1. Connect a theater to MRR.</span>
                <Button onClick={() => navigate('Theaters')}>Set up theater</Button>
              </div>
            )}
            {s.headless && (
              <p className="text-amber-300 text-sm">
                No desktop detected. Log into your graphical desktop for playback.
              </p>
            )}
            {!s.library.available && (
              <div className="flex justify-between gap-2 items-center">
                <span>
                  {s.library.scanning
                    ? 'Indexing media…'
                    : '2. Add your movies or NAS folder (or use shared media).'}
                </span>
                <Button onClick={() => navigate('Libraries')}>Open libraries</Button>
              </div>
            )}
            {!s.network.enabled && (
              <div className="flex justify-between gap-2 items-center">
                <span>Join the shared library to exchange media with other theaters.</span>
                <Button onClick={() => navigate('Distributed cache')}>Join network</Button>
              </div>
            )}
            {s.network.enabled && (
              <p className="text-sm">
                {s.network.shaped
                  ? s.network.connectivity?.connected
                    ? 'Connected to the media network.'
                    : 'Connecting to other installations…'
                  : 'Waiting for bandwidth protection.'}{' '}
                {s.sharedLibrary?.published || 0} original titles ready to share. {' '}
                {s.network.catalogCount} replicated titles known.
              </p>
            )}
          </div>
        )}
        <p className="mt-3 text-sm text-slate-400">
          In MRR chat, use <code>theater help</code> for commands or <code>show theaters</code> for screen names.
        </p>
      </Card>
      {s.theaters.map((t) => (
        <Card
          key={t.id}
          title={t.name}
          meta={t.state}
          color={t.error ? '#f87171' : t.state === 'playing' ? '#22c55e' : null}
        >
          <div className="text-lg break-all">{t.current || 'Nothing playing'}</div>
          <div className="mt-2 h-2 rounded bg-neutral-700 overflow-hidden">
            <div
              className="bg-sky-500 h-full"
              style={{
                width:
                  (t.duration > 0 ? Math.min(100, (100 * (t.position || 0)) / t.duration) : 0) +
                  '%',
              }}
            />
          </div>
          <div className="text-xs text-slate-400">
            {time(t.position)} / {time(t.duration)} · MRR:{' '}
            {t.mrr.url
              ? t.mrr.connected
                ? t.mrr.mode || 'connected'
                : 'disconnected'
              : 'not configured'}
          </div>
          {t.display && (
            <div className="text-xs mt-2">
              Display: {t.display.requested || 'Index ' + t.display.index} · Actual: {t.display.actual.join(', ') || 'Not reported yet'}
              {t.display.fullscreen !== null && (t.display.fullscreen ? ' · Fullscreen' : ' · Windowed')}
              {t.display.mismatch && <p className="text-amber-300">Player is on a different display than requested.</p>}
            </div>
          )}
          {t.autoplay !== undefined && <p className="text-xs text-slate-400">Requests {t.requestsAllowed ? 'on' : 'off'} · Autoplay {t.autoplay ? 'on' : 'off'} · Player {t.playerRunning ? 'running' : 'not running'}{t.preparing ? ' · Preparing ' + t.preparing : ''}</p>}
          {t.synchronization && <p className="text-xs text-sky-300 mt-2">Synchronized group · {t.synchronization.phase}</p>}
          {t.statusScreen && (
            <div className="text-sm text-sky-300 mt-2">
              {t.statusScreen.state}{t.statusScreen.title ? ' · ' + t.statusScreen.title : ''}
              {t.statusScreen.progress?.total > 0 && Number.isFinite(t.statusScreen.progress.bytes) && <div>{Math.floor(100*t.statusScreen.progress.bytes/t.statusScreen.progress.total)}% received</div>}
              {t.statusScreen.group && <div>{t.statusScreen.group.ready} / {t.statusScreen.group.total} theaters ready</div>}
            </div>
          )}
          {t.statusScreenError && <p className="text-amber-300 text-sm">{t.statusScreenError}</p>}
          {t.prefetch && (
            <div className="text-sm text-sky-300 mt-2">Preparing next: {t.prefetch}</div>
          )}
          {t.queue.length > 0 && <div className="mt-2 text-sm">Queue: {t.queue.join(', ')}</div>}
          {t.error && <div className="text-red-300 text-sm mt-2 break-all">{t.error}</div>}
          {t.diagnostics && <details className="text-xs mt-2"><summary>Player diagnostics</summary><pre className="whitespace-pre-wrap break-all">{t.diagnostics}</pre></details>}
        </Card>
      ))}
      <TheaterDirectoryView d={s.theaterDirectory} />
      <StorageOverview status={s} navigate={navigate} />
    </>
  );
}
// List discovered local and remote players and their stable chat addresses.
function TheaterDirectoryView({ d }) {
  if (!d) return null;
  return (
    <Card title="Theater network" meta={d.entries.length + ' theaters'}>
      <p className="text-sm text-slate-400">
        Use <code>show theaters all</code> to list every room. <code>play movie on all theaters</code> starts synchronized playback.
        Use <code>shuffle all theaters</code> to return to independent autoplay.
      </p>
      {d.entries.map((t) => {
        const unique = d.entries.filter((x) => x.room === t.room &&
          x.name.trim().toLowerCase() === t.name.trim().toLowerCase()).length === 1;
        const selector = unique ? t.name : t.handle;
        const qualified = selector + ' at ' + new URL(t.room).host;
        return (
        <div key={t.address} className="border-t border-neutral-700 py-2 text-sm">
          <div className="flex justify-between gap-2">
            <span className="font-semibold">{t.name}</span>
            <span>{t.available ? t.state : 'Unavailable'}</span>
          </div>
          <div className="break-all text-slate-400">
            {t.room} · {t.installation}
          </div>
          <div className="break-all">
            Chat name: {qualified}{' '}
            <Button onClick={() => navigator.clipboard?.writeText((t.requirePrefix ? '!' : '') + 'play movie on ' + qualified)}>Copy play example</Button>
          </div>
          {t.current && <div className="break-all">{t.current}</div>}
        </div>
      );})}
      {!!d.groups?.length && <div className="text-sm border-t border-neutral-700 pt-2 space-y-2">
        <strong>Synchronized playback groups</strong>
        {d.groups.map((g) => <div key={g.id} className="border border-neutral-700 p-2">
          <div>{g.room} · {g.members.map((t) => t.name).join(', ')}</div>
          <div>{g.state} · {g.ready}/{g.members.length} ready · {g.title}</div>
          {!!g.queue.length && <div>Group queue: {g.queue.join(' · ')}</div>}
        </div>)}
      </div>}
      {!!d.externalRequests?.length && <div className="text-sm border-t border-neutral-700 pt-2">
        <strong>External requests awaiting local votes</strong>
        {d.externalRequests.map((r) => <p key={r.id}>{r.theater}: {r.cmd} {r.q} / yes {r.id} / no {r.id}</p>)}
      </div>}
      {d.error && <p className="text-amber-300 text-sm">Directory: {d.error}</p>}
      {d.rooms.map((r) => (
        <div key={r.url} className="text-xs text-slate-400">
          {r.url} · {r.connected ? 'Connected' : r.error || 'Connecting'}
        </div>
      ))}
    </Card>
  );
}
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
                  address is detected, enter your public IP or hostname in Distributed cache → Network settings. Other installations will test the peer ports automatically. You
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
// Advanced shared-library settings, repository slots and writable storage budgets.
// Persist byte sizes while displaying decimal units.
function SizeInput({ value, onChange }) {
  const units = { MB: 1e6, GB: 1e9, TB: 1e12 };
  const [unit, U] = useState(value >= 1e12 ? 'TB' : value >= 1e9 ? 'GB' : 'MB');
  return <div className="flex gap-1">
    <Input type="number" min="0" step="any" value={value / units[unit]}
      onChange={(n) => onChange(Math.round(n * units[unit]))} />
    <select className="field-input px-2" value={unit} onChange={(e) => U(e.target.value)}>
      {Object.keys(units).map((u) => <option key={u}>{u}</option>)}
    </select>
  </div>;
}
function WritableLocations({ c, set, s }) {
  const [adding, A] = useState(false);
  const update = (id, patch) => set((x) => ({ ...x, storage: x.storage.map((loc) => loc.id === id ? {...loc,...patch} : loc) }));
  return <Card title="Writable storage" actions={<Button disabled={c.storage.length >= 8} onClick={() => A(!adding)}>{adding ? 'Close' : 'Add location'}</Button>}>
    <p className="text-sm text-slate-400">Set the cache allocation and minimum free space for each location.</p>
    {c.storage.map((loc) => {
      const status = s?.storage?.find((v) => v.id === loc.id);
      return <div key={loc.id} className="border border-neutral-700 rounded p-3 mt-2">
        <strong>{loc.type==='remote'?(status?.path||(loc.remote.protocol==='host'?loc.remote.folder:loc.remote.protocol.toUpperCase()+' storage')):loc.path === '/data/storage' ? 'Application storage' : loc.path}</strong>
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
      const connection=root.type==='smb'?{type:'remote',remote:{protocol:'smb',...root.smb}}:root.type==='remote'?{type:'remote',remote:root.remote}:{path:root.path};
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
const priorityLabel={playback:'Playback',queued:'Queued playback',autoplay:'Autoplay',prefetch:'Prefetch',background:'Background distribution'};
function StorageActivity({status:s}){
  if(!s)return null;
  const jobs=s.storageJobs||[],failure=s.storageFailure;
  const upload=s.contributions?.active,reviewing=s.contributions?.reviewing||0,serving=s.sharedLibrary?.sourceTransfers||0;
  return <Card title="Transfer activity" meta={jobs.length||upload||reviewing||serving?'Active':'Idle'}>
    <div className="text-sm space-y-2">
      {jobs.map(j=><div key={j.id} className="border-b border-neutral-700 pb-2">
        <div className="flex justify-between gap-2"><strong className="break-all">{j.name}</strong><span>{j.state}</span></div>
        <div>{priorityLabel[j.priority]||'Finishing'} · {j.consumers} {j.consumers===1?'consumer':'consumers'} · {j.stage}</div>
        {j.location&&<p className="text-xs break-all">Destination: {j.location}</p>}
        {j.state!=='Waiting'&&j.total>0&&<><progress aria-label={j.name+" transfer"} className="w-full" max={j.total} value={Math.min(j.total,j.bytes||0)}/><p>{bytes(j.bytes)} / {bytes(j.total)}</p></>}
      </div>)}
      {!!s.recentTransfers?.length && <details>
        <summary>Recent cache transfers ({s.recentTransfers.length})</summary>
        <ol className="divide-y divide-neutral-700">
          {s.recentTransfers.map(job=><li key={job.id} className="py-2 break-words">
            <strong>{job.name || 'Media'}</strong> · {job.kind} · {job.outcome}
            <p>{bytes(job.bytes)}{job.total>0 && ' / '+bytes(job.total)}
              {job.kbps!=null && ' · '+(job.kbps/1000).toFixed(2)+' Mbps average'}</p>
            <p>Waited {(job.waitMs/1000).toFixed(1)} s · Active {(job.elapsedMs/1000).toFixed(1)} s
              {' · Longest gap between progress updates '+(job.longestGapMs/1000).toFixed(1)+' s'}</p>
            {job.error && <p className="break-all text-amber-300">{job.error}</p>}
          </li>)}
        </ol>
      </details>}
      {upload&&<p>Receiving a contribution</p>}
      {reviewing>0&&<p>{reviewing} contribution approvals or recoveries in progress</p>}
      {serving>0&&<p>Serving {serving} media {serving===1?'request':'requests'} to other installations</p>}
      {!jobs.length&&!upload&&!reviewing&&!serving&&<p>No media transfers in progress.</p>}
      {failure&&<div className="text-amber-300 border-t border-neutral-700 pt-2">
        <strong>Last allocation failure</strong>
        <p>{bytes(failure.requested)} requested · {new Date(failure.at).toLocaleTimeString()}</p>
        {!failure.locations.length&&<p>No eligible writable location was available.</p>}
        {failure.locations.map(x=><div key={x.location} className="mt-1 break-all">
          {x.label}: {x.reason}{x.error&&' ('+x.error+')'}{Number.isFinite(x.available)&&' · '+bytes(x.available)+' available now'}
          {Number.isFinite(x.reserved)&&x.reserved>0&&' · '+bytes(x.reserved)+' reserved'}
        </div>)}
        <details className="text-xs"><summary>Allocation diagnostics</summary><pre className="whitespace-pre-wrap break-all">{failure.message}</pre></details>
      </div>}
      {s.storageError&&<p className="text-amber-300 break-all">{s.storageError}</p>}
    </div>
  </Card>;
}
function StorageOverview({status,navigate,detail=false}){
  const s=status?.storageSummary;
  if(!s)return <Card title="Storage">Checking locations…</Card>;
  return <>
    <Card title="Distributed cache" meta={s.unavailable?s.unavailable+' unavailable':s.online+' online'}
      actions={navigate&&<Button onClick={()=>navigate('Distributed cache')}>Manage cache</Button>}>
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
    <StorageActivity status={status}/>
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
// Configure supported playback sources and explicit trust for remote URLs; manage stream aliases.
function PlaybackConfig({ p, edit, streamsOnly = false }) {
  const update = (i, patch) =>
    edit({ streams: p.streams.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  return (
    <Card title={streamsOnly ? 'Your live streams' : 'Playback preferences'}>
      {!streamsOnly && (
        <>
          <div className="grid sm:grid-cols-2 gap-2">
            <Check
              label="YouTube search and fallback"
              value={p.youtube}
              onChange={(youtube) => edit({ youtube })}
            />
            <Check
              label="Prefetch upcoming shared media"
              value={p.prefetch}
              onChange={(prefetch) => edit({ prefetch })}
            />
            <Check
              label="Allow arbitrary viewer HTTP(S) URLs"
              value={p.directUrls}
              onChange={(directUrls) => edit({ directUrls })}
            />
          </div>
          <p className="text-sm text-amber-300 mt-2">
            Arbitrary URLs are disabled by default: viewers could cause the player to access
            internal network services. Enable only in a trusted, network-isolated deployment.
            Configured aliases and YouTube remain available.
          </p>
        </>
      )}
      {streamsOnly && (
        <>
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
        </>
      )}
    </Card>
  );
}
function libraryLabel(r) {
    const smb = r.smb || (r.remote?.protocol === 'smb' && r.remote);
    if (smb) return 'smb://' + [smb.host,smb.share,smb.folder].filter(Boolean).join('/');
    if (r.remote?.protocol === 'nfs') return 'nfs://' + r.remote.host + r.remote.export + (r.remote.folder ? '/' + r.remote.folder : '');
    return r.path || r.remote?.folder || r.remote?.bucket || r.remote?.host || r.remote?.protocol;
}

// Set public upload URL and admission limits without exposing management routes.
function ContributionConfig({ u, roots, edit }) {
  const eligible=roots.filter(r=>r.enabled && r.writable && supportsLibraryWrites(r));
  const label = libraryLabel;
  return (
    <Card title="Public media contributions">
      <div className="grid sm:grid-cols-2 gap-2">
        <Check
          label="Accept contributions"
          value={u.enabled}
          onChange={(enabled) => edit({ enabled })}
        />
        <Check label="Allow downloads from publicly listed libraries"
          value={u.publicDownloads === true} onChange={(publicDownloads) => edit({ publicDownloads })} />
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
      <Field label="Contribution library">
        <select className="w-full bg-neutral-800 p-2 rounded" value={u.destinationRoot||''} onChange={e=>edit({destinationRoot:e.target.value})}>
          <option value="">No library selected</option>
          {eligible.map(r=><option key={r.id} value={r.id}>{label(r)}</option>)}
          {u.destinationRoot&&!eligible.some(r=>r.id===u.destinationRoot)&&<option value={u.destinationRoot}>Unavailable selected folder</option>}
        </select>
      </Field>
      <Check label="Allow proposed subfolders" value={u.allowFolders} onChange={allowFolders=>edit({allowFolders})}/>
      <Field label="Folders contributors can select (one per line, / for the library root)">
        <textarea className="field-input" rows={3} value={u.destinations.map(d=>d || '/').join('\n')}
          onChange={e=>edit({destinations:e.target.value.split('\n').map(d=>d==='/'?'':d)})}/>
      </Field>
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
// Select a mounted path or browse native SMB servers, shares and directories; credentials are only sent to the private API.
function StorageBrowser({ onAdd, shared = false, writable = false }) {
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
      const d = await api('nas/browse', { method: 'POST', body: JSON.stringify(next) });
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
    if(!writable||!root.type){onAdd(root);T(false);return;}
    B(true);E('');
    try{
      const remote=root.type==='smb'?{protocol:'smb',...root.smb}:root.remote;
      const result=await api('storage/test',{method:'POST',body:JSON.stringify({remote})});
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
              void choose({ id: uid(), type: 'smb', smb, enabled: true, shareOriginals: shared });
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
          <Button disabled={!tested || busy} onClick={() => { void choose({id:uid(),type:'remote',remote,enabled:true,shareOriginals:shared}); }}>Use selected folder</Button>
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
              if(mode==='host')void choose({id:uid(),type:'remote',remote:{protocol:'host',folder:local,mount:listing.mount},enabled:true,shareOriginals:false});
              else {onAdd({ id: uid(), path: local, enabled: true, shareOriginals: shared });T(false);}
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
// Edit configuration sections; persisted changes are applied by the parent save callback.
function Config({ c, set, save, busy, section, s, navigate }) {
  const [hw, H] = useState(null),
    [rooms, R] = useState([]),
    [probeError, E] = useState('');
  async function probe() {
    try {
      H(await api('setup/hardware'));
    } catch (e) {
      E(e.message);
    }
    try {
      R((await api('setup/instances')).instances);
    } catch (e) {
      E(e.message);
    }
  }
  useEffect(() => {
    if (section === 'Theaters') probe();
  }, [section]);
  const [libraryPage,changeLibraryPage] = useState('Browse');
  const [shareOnJoin, J] = useState(false),
    [showAdd, A] = useState(false);
  const edit = (k, id, patch) =>
    set((x) => ({ ...x, [k]: x[k].map((v) => (v.id === id ? { ...v, ...patch } : v)) }));
  const remove = (k, id) => set((x) => ({ ...x, [k]: x[k].filter((v) => v.id !== id) }));
  return (
    <>
      {section === 'Libraries' && <nav aria-label="Library tools" className="flex flex-wrap gap-2">
        {['Browse','Attached libraries','Replays','Live streams'].map(tab =>
          <Button key={tab} aria-pressed={libraryPage===tab} onClick={()=>changeLibraryPage(tab)}>
            {libraryPage===tab ? <strong>{tab}</strong> : tab}
          </Button>)}
      </nav>}
      {section === 'Theaters' && (
        <>
          <Card title="YouTube support">
            <p className="text-sm">Updates automatically from the official nightly releases.</p>
            <div className="text-sm mt-1">Version: {s?.youtubeRuntime?.version || 'Unknown'}
              {s?.youtubeRuntime?.checking ? ' / Checking for updates' : ''}</div>
            {s?.youtubeRuntime?.lastCheck && <p className="text-xs text-slate-400">
              Last checked {new Date(s.youtubeRuntime.lastCheck).toLocaleString()}
            </p>}
            {s?.youtubeRuntime?.error && <p className="text-amber-300 text-sm">{s.youtubeRuntime.error}. Retaining the existing version.</p>}
          </Card>
          <PlaybackConfig
            p={c.playback}
            edit={(patch) => set((x) => ({ ...x, playback: { ...x.playback, ...patch } }))}
          />
        </>
      )}
      {section === 'Libraries' && libraryPage === 'Replays' && (
          <Card title="MRR replay capture">
            <Check label="Save completed replays from enabled theater rooms"
              value={c.replays.enabled}
              onChange={enabled => set(x => ({ ...x, replays: { ...x.replays, enabled } }))} />
            <Field label="Replay library">
              <select className="w-full bg-neutral-800 p-2 rounded" value={c.replays.destinationRoot}
                onChange={({target: {value}}) => set(x => ({ ...x, replays: { ...x.replays, destinationRoot: value } }))}>
                <option value="">Choose a writable library</option>
                {c.roots.filter(r => r.enabled && r.writable && supportsLibraryWrites(r))
                  .map(r => <option key={r.id} value={r.id}>{libraryLabel(r)}</option>)}
              </select>
            </Field>
            {s?.replays && <p>{s.replays.saved} saved · {s.replays.pending} pending</p>}
            {s?.replays?.failure && <p role="alert">{s.replays.failure.name} · {s.replays.failure.error}</p>}
          </Card>
      )}
      {section === 'Submissions' && (
        <>
          <ContributionsPage />
          <ContributionConfig
            u={c.contributions}
            roots={c.roots}
            edit={(patch) =>
              set((x) => ({ ...x, contributions: { ...x.contributions, ...patch } }))
            }
          />
        </>
      )}
      {section === 'Libraries' && libraryPage === 'Attached libraries' && <>
          <Card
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
                    {r.type === 'smb'
                      ? 'smb://' + r.smb.host + '/' + r.smb.share + '/' + r.smb.folder
                      : r.type === 'remote' ? (health?.path || (r.remote.protocol==='host'?r.remote.folder:r.remote.protocol + '://' + (r.remote.host || r.remote.url) + '/' + r.remote.folder)) : r.path}
                  </div>
                  <p className="text-xs text-slate-400">
                    {health?.scanning
                      ? 'Scanning…'
                      : health?.online
                        ? (health.count || 0) + ' files · ' + bytes(health.bytes)
                        : health?.error || 'Not scanned'}{' '}
                    ·{' '}
                    {r.enabled
                      ? c.network.enabled && c.network.shareOriginals && r.shareOriginals !== false
                        ? 'Shared'
                        : 'Local only'
                      : 'Disabled'}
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
                    <Check label="Share with other theaters when original sharing is enabled"
                      value={r.shareOriginals !== false}
                      onChange={shareOriginals => edit('roots',r.id,{shareOriginals})}/>
                    <Check label="List files on the public contribution page"
                      value={r.publicCatalog === true}
                      onChange={(publicCatalog) => edit('roots', r.id, { publicCatalog })} />
                    <Button onClick={() => remove('roots', r.id)}>Remove</Button>
                  </div>
                  {r.type === 'remote' && r.remote.protocol!=='host' && <div className="grid sm:grid-cols-2 gap-2 mt-2">{Object.entries(r.remote).filter(([k]) => k !== 'protocol').map(([k,v]) => <Field key={k} label={k === 'hostKey' ? 'Trusted SSH known_hosts line' : k}><Input type={k === 'password' ? 'password' : 'text'} value={v} onChange={(value) => edit('roots', r.id, {remote:{...r.remote,[k]:value}})}/></Field>)}</div>}
                  {r.type === 'smb' && (
                    <div className="mt-2 text-sm">
                      <strong>Connection</strong>
                      <div className="grid sm:grid-cols-2 gap-2">
                        {[
                          ['Server', 'host'],
                          ['Share', 'share'],
                          ['Folder', 'folder'],
                          ['Username', 'user'],
                          ['Password', 'password'],
                          ['Domain', 'domain'],
                        ].map(([label, k]) => (
                          <Field key={k} label={label}>
                            <Input
                              type={k === 'password' ? 'password' : 'text'}
                              value={r.smb[k]}
                              onChange={(v) => edit('roots', r.id, { smb: { ...r.smb, [k]: v } })}
                            />
                          </Field>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            {showAdd && (
              <StorageBrowser
                shared={c.network.enabled && c.network.shareOriginals}
                onAdd={(root) => {
                  save({ ...c, roots: [...c.roots, root] });
                  A(false);
                }}
              />
            )}
            {!c.roots.length && !showAdd && (
              <Button onClick={() => A(true)}>Add your first folder</Button>
            )}
          </Card>
        </>}
      {section === 'Distributed cache' && (
        <>
          {c.network.enabled && <Card title="Original sharing">
            <Check label="Share originals from libraries marked for sharing"
              value={c.network.shareOriginals}
              onChange={shareOriginals => set(x=>({...x,network:{...x.network,shareOriginals}}))}/>
          </Card>}
          <NetworkConfig n={c.network}
            edit={(patch) => set((x) => ({ ...x, network: { ...x.network, ...patch } }))} />
          <NetworkStatus n={s?.network} />
          {s?.network.enabled && <Card title="Connectivity"><Connectivity n={s.network} /></Card>}
        </>
      )}
      {section === 'Distributed cache' && (
        <>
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
                <Check label="Share originals from libraries marked for sharing" value={shareOnJoin} onChange={J} />
                <p className="text-sm">Review sharing under Libraries → Attached libraries. Cache participation works without attached media.</p>
                <div className="mt-2">
                  <Button
                    disabled={busy}
                    onClick={() =>
                      save({
                        ...c,
                        network: { ...c.network, enabled: true, shareOriginals: shareOnJoin },
                      })
                    }
                  >
                    Join shared library
                  </Button>
                </div>
              </>
            )}
          </Card>
          <StorageConfig c={c} set={set} s={s}/>
        </>
      )}
      {section === 'Libraries' && libraryPage === 'Browse' && <>
        <LibraryBrowser manage={()=>changeLibraryPage('Attached libraries')}/>
        <AttachedFolders roots={c.roots}/>
      </>}
      {section === 'Libraries' && libraryPage === 'Live streams' &&
        <PlaybackConfig streamsOnly p={c.playback}
          edit={(patch) => set((x) => ({ ...x, playback: { ...x.playback, ...patch } }))}/>
      }
      {section === 'Theaters' && (
        <>
          <Card
            title="Setup diagnostics"
            actions={<Button onClick={probe}>Detect devices again</Button>}
          >
            <div>
              {hw?.headless
                ? 'No desktop detected / log in to the theater computer’s graphical desktop.'
                : hw
                  ? 'Host display socket detected'
                  : 'Detecting hardware…'}
            </div>
            <div>
              {hw?.outputs.length || 0} outputs · {hw?.audio.length || 0} audio devices ·{' '}
              {rooms.length} MRR instances
            </div>
            {[...(hw?.errors || []), probeError].filter(Boolean).map((e, i) => (
              <p key={i} className="text-amber-300 text-sm break-all">
                {e}
              </p>
            ))}
          </Card>
          <Card
            title="Theaters"
            actions={
              <Button
                onClick={() =>
                  set((x) => ({
                    ...x,
                    theaters: [
                      ...x.theaters,
                      {
                        id: uid(),
                        name: 'Theater ' + (x.theaters.length + 1),
                        enabled: false,
                        autoplay: true,
                        autoplayAudio: false,
                        externalRequests: 'ask',
                        mrrUrl: '',
                        prefix: '!',
                        requirePrefix: false,
                        screenName: '',
                        screen: 0,
                        fullscreen: true,
                        audioDevice: '',
                        volume: 100,
                      },
                    ],
                  }))
                }
              >
                Add theater
              </Button>
            }
          >
            {c.theaters.map((t) => (
              <CardFrame
                key={t.id}
                title={t.name}
                className="mb-2"
                actions={<Button onClick={() => remove('theaters', t.id)}>Remove</Button>}
                bodyClassName="p-2"
              >
                <div className="grid sm:grid-cols-2 gap-2">
                  <Field label="Theater name">
                    <Input value={t.name} onChange={(name) => edit('theaters', t.id, { name })} />
                  </Field>
                  <Field label="MRR instance">
                    <Input
                      list="mrr-instances"
                      value={t.mrrUrl}
                      placeholder="Select or enter URL"
                      onChange={(mrrUrl) => edit('theaters', t.id, { mrrUrl })}
                    />
                  </Field>
                  <Field label="Display output">
                    <select
                      className="field-input"
                      value={t.screenName}
                      onChange={(e) => edit('theaters', t.id, { screenName: e.target.value })}
                    >
                      <option value="">Use fallback display index</option>
                      {t.screenName && !hw?.outputs.some((x) => x.id === t.screenName) &&
                        <option value={t.screenName}>{t.screenName} (not detected)</option>}
                      {hw?.outputs.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                    </select>
                    {hw?.outputs.length === 0 && <p className="text-xs text-amber-300">No outputs detected. Check desktop diagnostics.</p>}
                  </Field>
                  <Field label="Audio output">
                    <Input
                      list="audio-outputs"
                      value={t.audioDevice}
                      placeholder="System default"
                      onChange={(audioDevice) => edit('theaters', t.id, { audioDevice })}
                    />
                  </Field>
                  <Field label="Volume (%)">
                    <Input
                      type="number"
                      value={t.volume}
                      onChange={(volume) => edit('theaters', t.id, { volume })}
                    />
                  </Field>
                  {[
                    ['enabled', 'Enable theater'],
                    ['autoplay', 'Autoplay when queue is empty'],
                    ['fullscreen', 'Fullscreen'],
                  ].map(([k, label]) => (
                    <Check
                      key={k}
                      label={label}
                      value={t[k]}
                      onChange={(v) => edit('theaters', t.id, { [k]: v })}
                    />
                  ))}
                  {t.mrrUrl && [['requestModes', 'Accept requests'], ['autoplayModes', 'Allow autoplay']].map(([key, label]) => {
                    const modes = t[key] ?? defaultModes;
                    return (
                      <fieldset key={key}>
                        <legend className="mb-2">{label} in MRR modes</legend>
                        <div className="flex flex-wrap gap-3">
                          {roomModes.map((mode) => (
                            <Check key={mode} label={mode[0].toUpperCase() + mode.slice(1)}
                              value={modes.includes(mode)}
                              onChange={(checked) => edit('theaters', t.id, {
                                [key]: checked ? [...modes, mode] : modes.filter((m) => m !== mode),
                              })} />
                          ))}
                        </div>
                      </fieldset>
                    );
                  })}
                  {t.autoplay && (
                    <div>
                      <Check
                        label="Include audio files in autoplay"
                        value={t.autoplayAudio === true}
                        onChange={(autoplayAudio) => edit('theaters', t.id, { autoplayAudio })}
                      />
                      <p className="text-xs text-slate-400">
                        Audio remains searchable and can still be requested or queued manually.
                      </p>
                    </div>
                  )}
                  <Field label="Require command prefix">
                    <input type="checkbox" checked={t.requirePrefix ?? false}
                      onChange={(e) => edit('theaters', t.id, { requirePrefix: e.target.checked })} />
                    <p className="text-xs text-slate-400">
                      {t.requirePrefix ? 'Use !play or the configured prefix for this theater.' :
                        'Viewers can use ordinary phrases like “play movie on '+t.name+'” and “show queue on '+t.name+'”.'}
                    </p>
                  </Field>
                  <Field label="Requests from other MRR instances">
                    <select className="field-input" value={t.externalRequests || 'ask'}
                      onChange={(e) => edit('theaters', t.id, { externalRequests: e.target.value })}>
                      <option value="ask">Ask local viewers when occupied</option>
                      <option value="allow">Always allow external requests</option>
                      <option value="disabled">Disable external requests</option>
                    </select>
                    <p className="text-xs text-slate-400">Local viewers can always request playback when the MRR mode allows it.</p>
                  </Field>
                  <div className="sm:col-span-2 grid sm:grid-cols-2 gap-2 border-t border-neutral-700 pt-2">
                    <Field label="Command prefix">
                      <Input
                        value={t.prefix}
                        onChange={(prefix) => edit('theaters', t.id, { prefix })}
                      />
                    </Field>
                    <Field label="Fallback display index">
                      <Input
                        type="number"
                        value={t.screen}
                        onChange={(screen) => edit('theaters', t.id, { screen })}
                      />
                    </Field>
                  </div>
                </div>
              </CardFrame>
            ))}
          </Card>
          <datalist id="mrr-instances">
            {rooms.map((x) => (
              <option key={x.url} value={x.url}>
                {x.name}
              </option>
            ))}
          </datalist>
          <datalist id="display-outputs">
            {hw?.outputs.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </datalist>
          <datalist id="audio-outputs">
            {hw?.audio.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </datalist>
        </>
      )}
    </>
  );
}
function LibraryHistory({root,refresh,perform,busy}) {
  const [offset,setOffset] = useState(0);
  const [log,setLog] = useState(null);
  const [error,setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const load = () => api('library/operations?' + new URLSearchParams({root,offset}),{signal:controller.signal})
      .then(data => { if (!controller.signal.aborted) { setLog(data); setError(''); } })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); });
    load();
    const timer = setInterval(load,10000);
    return () => { controller.abort(); clearInterval(timer); };
  },[root,offset,refresh]);
  return <details className="my-2">
    <summary>Trash and operation history</summary>
    {error && <p role="alert">{error}</p>}
    {log?.items.length === 0 && <p>No operations recorded.</p>}
    {log?.items.map(item => <div key={item.id} className="py-2 break-all">
      {item.action} · {item.source} {item.action === 'move' && '→ '+(item.targetRoot ? item.targetRoot+' / ' : '')+item.destination}
      {' · '}{item.targetRoot && item.state === 'trashed' ? 'Moved, source in trash' : item.state}
      {item.phase && !['trashed','cancelled'].includes(item.state) && <span> · {item.phase} · {bytes(item.bytes||0)} / {bytes(item.size)}</span>}
      {item.error && <p role="alert">{item.error}</p>}
      {item.state === 'trashed' && <Button disabled={busy}
        onClick={()=>perform({id:item.id,action:'restore'})}>Restore {item.source}</Button>}
      {item.state === 'failed' && <Button disabled={busy}
        onClick={()=>perform({id:item.id,action:'retry'})}>Retry {item.phase==='discarding' ? 'discard' : item.action}</Button>}
      {item.canDiscard &&
        <Button disabled={busy} onClick={()=>{
          if (window.confirm('Discard the staged copy of '+item.source+'? The original and any published file will remain.'))
            perform({id:item.id,action:'discard',confirmation:item.source});
        }}>Discard staged copy</Button>}
    </div>)}
    {offset>0 && <Button onClick={()=>setOffset(offset-50)}>Previous operations</Button>}
    {log?.more && <Button onClick={()=>setOffset(offset+50)}>More operations</Button>}
  </details>;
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

function AttachedFolders({ roots }) {
  const available = roots.filter(r => r.enabled);
  const [location, setLocation] = useState(null);
  const [page, setPage] = useState(null);
  const [previous, setPrevious] = useState([]);
  const [error, setError] = useState('');
  const [rename,setRename]=useState(null);
  const [batch,setBatch]=useState([]);
  const [outcomes,setOutcomes]=useState([]);
  const [prefix,setPrefix]=useState('');
  const [folderName, setFolderName] = useState('');
  const [saving, setSaving] = useState(false);
  const selected = available.find(r => r.id === location?.root);
  useEffect(() => {
    setPage(null);
    setError('');
    if (!selected || !location) return;
    const controller = new AbortController();
    api('library/directory?' + new URLSearchParams(location), {signal: controller.signal})
      .then(result => { if (!controller.signal.aborted) setPage(result); })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [selected?.id, location]);
  if (!available.length) return null;
  const open = (root, path = '') => {
    setRename(null);
    setPrevious([]);
    setBatch([]);
    setPrefix('');
    setOutcomes([]);
    setPage(null);
    setLocation({ root, path });
  };
  const label = libraryLabel;
  const canEdit = selected?.writable && (selected.path || selected.remote?.protocol === 'host');
  async function perform(request) {
    setSaving(true);
    try {
      await api('library/operations',{method:'POST',body:JSON.stringify({
        root:selected.id,version:page?.version,...request,
      })});
      open(selected.id,location.path);
    } catch(e) { setError(e.message); }
    finally { setSaving(false); }
  }
  const canMove = canEdit || (selected?.writable && (selected.smb || selected.remote?.protocol === 'smb'));
  return <Card title="Attached folders">
    {selected ? <>
      <nav aria-label="Folder path" className="flex flex-wrap items-center gap-2">
        <Button onClick={() => setLocation(null)}>All folders</Button>
        <Button onClick={() => open(selected.id)}>{label(selected)}</Button>
        {location.path.split('/').filter(Boolean).map((name, index, parts) =>
          <Button key={index} onClick={() => open(selected.id, parts.slice(0, index + 1).join('/'))}>{name}</Button>)}
      </nav>
      {canMove && <LibraryHistory key={selected.id} root={selected.id} refresh={location} perform={perform} busy={saving}/>}
      {error ? <p role="alert">{error} <Button onClick={() => open(selected.id, location.path)}>Refresh</Button></p>
        : !page ? <p role="status">Loading folder…</p>
        : <>
          {selected.writable && supportsLibraryWrites(selected) && <form className="flex items-end gap-2" onSubmit={async event => {
            event.preventDefault();
            setSaving(true);
            try {
              await api('library/directory', {method:'POST', body:JSON.stringify({
                root:selected.id, path:location.path, name:folderName, version:page.version,
              })});
              setFolderName('');
              open(selected.id, location.path);
            } catch (e) {
              setError(e.message);
            } finally {
              setSaving(false);
            }
          }}>
            <Field label="New folder name"><Input value={folderName} onChange={setFolderName} required /></Field>
            <Button type="submit" disabled={saving || !folderName}>Create folder</Button>
          </form>}
          {outcomes.length > 0 && <ul role="status">{outcomes.map(x =>
            <li key={x.name}>{x.name} → {x.newName} · {x.ok ? 'Renamed' : x.error}</li>)}</ul>}
          {canEdit && !rename && !batch.length && page.items.some(item=>!item.directory) &&
            <Button disabled={saving} onClick={()=>setBatch(page.items.filter(item=>!item.directory)
              .slice(0,100).map(({name})=>({name,newName:name})))}>
              Select files on this page
            </Button>}
          {canEdit && batch.length > 0 && <form onSubmit={async event => {
            event.preventDefault();
            setSaving(true);
            try {
              const entries = batch.map(({name,newName}) => ({name,newName:prefix+newName}));
              const result = await api('library/rename-batch',{method:'POST',body:JSON.stringify({
                root:selected.id,path:location.path,version:page.version,entries,
              })});
              open(selected.id,location.path);
              setOutcomes(result.results);
            } catch (e) { setError(e.message); } finally { setSaving(false); }
          }}>
            <h3>Rename preview</h3>
            <Field label="Add prefix"><Input value={prefix} onChange={setPrefix}/></Field>
            {batch.map(entry => <div key={entry.name}>
              <Field label={entry.name}><Input required value={entry.newName} onChange={newName =>
                setBatch(batch.map(x => x === entry ? {...x,newName} : x))}/></Field>
              <p>→ {prefix}{entry.newName}</p>
            </div>)}
            <Button type="submit" disabled={saving || batch.some(x => x.name === prefix+x.newName)}>
              Rename selected ({batch.length})
            </Button>
            <Button disabled={saving} onClick={()=>{setBatch([]);setPrefix('');}}>Clear selection</Button>
          </form>}
          <ul className="divide-y divide-neutral-700">{page.items.map(item =>
            <li key={item.name} className="py-1 break-all">{item.directory
              ? <Button onClick={() => open(selected.id, [location.path, item.name].filter(Boolean).join('/'))}>{item.name}/</Button>
              : rename?.name===item.name ? <form className="flex gap-2" onSubmit={async e=>{
                e.preventDefault();
                setSaving(true);
                try {
                  await api('library/rename',{method:'POST',body:JSON.stringify({
                    root:selected.id,path:location.path,name:item.name,newName:rename.value,version:page.version,
                  })});
                  open(selected.id,location.path);
                } catch(error){setError(error.message);} finally {setSaving(false);}
              }}>
                <Input aria-label="New filename" required value={rename.value} onChange={value=>setRename({...rename,value})}/>
                <Button type="submit" disabled={saving}>Save</Button>
                <Button onClick={()=>setRename(null)}>Cancel</Button>
              </form> : <>{canEdit && <input type="checkbox" aria-label={'Select '+item.name} disabled={saving}
                  checked={batch.some(x=>x.name===item.name)}
                  onChange={e=>setBatch(e.target.checked ? [...batch,{name:item.name,newName:item.name}] :
                    batch.filter(x=>x.name!==item.name))}/>} {item.name} {canEdit && !batch.length && <Button onClick={()=>setRename({name:item.name,value:item.name})}>Rename</Button>}</>}
              {canMove && !batch.length && !rename && <LibraryAction root={selected.id} roots={available} item={item} folder={location.path} perform={perform} busy={saving}/>}
            </li>)}</ul>
          {!page.items.length && <p>Folder is empty.</p>}
          {previous.length>0 && <Button disabled={saving || !!batch.length || !!rename} onClick={()=>{
            setPage(null);
            setLocation(previous.at(-1));
            setPrevious(previous.slice(0,-1));
          }}>Previous page</Button>}
          {page.next && <Button disabled={saving || !!batch.length || !!rename} onClick={() => {
            setPrevious([...previous,{...location,version:page.version}]);
            setPage(null);
            setLocation({...location, after: page.next, version: page.version});
          }}>Next page</Button>}
        </>}
    </> : available.map(r => <Button key={r.id} onClick={() => open(r.id)}>{label(r)}</Button>)}
  </Card>;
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
// Review quarantined uploads through the private API, independently of the public upload listener.
function ContributionsPage() {
  const [page,setPage] = useState({offset:0,batch:''});
  return <SubmissionReview key={page.batch+':'+page.offset} page={page} setPage={setPage}/>;
}

function SubmissionReview({page,setPage}) {
  const [preview, setPreview] = useState(null);
  const [data, D] = useState(null),
    [error, E] = useState(''),
    [busy, B] = useState(null);
  const [selection,setSelection]=useState([]);
  const [paths,setPaths]=useState({});
  const [folder,setFolder]=useState('');
  const latest=React.useRef(0);
  async function load() {
    const seq=++latest.current;
    try {
      const result=await api('contributions?'+new URLSearchParams(page));
      if (seq !== latest.current) return;
      D(result);
      const pending = new Set(result.items.filter(x=>x.state==='pending').map(x=>x.id));
      setSelection(ids=>ids.filter(id=>pending.has(id)));
    } catch (e) {
      if (seq === latest.current) E(e.message);
    }
  }
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => {clearInterval(t);latest.current++;};
  }, []);
  function groupPaths() {
    const prefix=folder.trim().replace(/\/+$/,'');
    if (!prefix) return;
    const selected=new Set(selection);
    setPaths(previous=>{
      const next={...previous};
      for (const x of data.items) if(selected.has(x.id)) next[x.id]=prefix+'/'+(previous[x.id]??x.name);
      return next;
    });
    setFolder('');
  }
  async function scanPending() {
    try {
      E('');
      await api('library/duplicates',{method:'POST',body:JSON.stringify({
        includePending:true,cancel:data.scan.state==='running',
      })});
      await load();
    } catch(e) { E(e.message); }
  }
  async function review(ids, action) {
    if (action==='reject' && !window.confirm('Discard '+ids.length+' pending file(s)? This permanently removes their pending bytes.')) return;
    B(action);
    E('');
    const failures=[];
    try {
      const names = new Map(data.items.map(item => [item.id, item.name]));
      const files = ids.map(id => ({ id, path: paths[id] ?? names.get(id) }));
      const { results } = await api('contributions/review', {
        method:'POST', body:JSON.stringify({files,action}),
      });
      const completed = new Set();
      for (const result of results) {
        if (result.ok) completed.add(result.id);
        else failures.push(names.get(result.id) + ' · ' + result.error);
      }
      setSelection(previous => previous.filter(id => !completed.has(id)));
      setPaths(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !completed.has(id))));
      await load();
      E(failures.join(' · '));
    } catch (e) {
      E(e.message);
    } finally { B(null); }
  }
  return (
    <Card
      title="Media contributions"
      meta={data ? data.stats.pending + ' pending · ' + (data.stats.published||0) + ' in media folders · ' + bytes(data.stats.bytes) + ' awaiting review' : 'Loading'}
    >
      <p className="text-sm text-slate-400">
        Approved files inherit library sharing settings. Rejecting an upload removes its pending bytes.
      </p>
      {error && <p className="text-red-300 break-all">{error}</p>}
      {data?.items.some(x => x.state === 'pending') && <Button disabled={!!busy}
        onClick={() => setSelection(data.items.filter(x => x.state === 'pending').map(x => x.id))}>
        {data.total>data.pageSize?'Select pending on page':'Select all pending'}
      </Button>}
      {page.batch && <Button disabled={!!busy} onClick={()=>setPage({offset:0,batch:''})}>All submissions</Button>}
      {data?.items.some(x=>x.state==='pending') && <Button disabled={!!busy} onClick={scanPending}>
        {data.scan.state==='running' ? 'Cancel duplicate scan' : 'Compare pending files with libraries'}
      </Button>}
      {data?.scan.includePending && <p>Duplicate scan {data.scan.state} · {data.scan.checked} of {data.scan.total} checked · {data.scan.skipped} skipped</p>}
      {selection.length>0 && <div className="flex flex-wrap gap-2">
        <Button disabled={!!busy} onClick={() => setSelection([])}>Clear selection</Button>
        <Field label="Parent folder for selected paths"><Input value={folder} onChange={setFolder}/></Field>
        <Button disabled={!!busy || !folder.trim()} onClick={groupPaths}>Group in folder</Button>
        <Button disabled={!!busy} onClick={()=>review(selection,'rename')}>Save selected paths</Button>
        <Button disabled={!!busy} onClick={()=>review(selection,'approve')}>Approve selected ({selection.length})</Button>
        <Button disabled={!!busy} onClick={()=>review(selection,'reject')}>Reject selected</Button>
      </div>}
      {data?.items.map((x,index) => (
        <React.Fragment key={x.id}>
        {data.items[index-1]?.batch !== x.batch && <div className="flex items-center flex-wrap gap-2 mt-3">
          <strong>Batch {x.batch.slice(0,8)}</strong>
          {!page.batch && <Button disabled={!!busy} onClick={()=>setPage({batch:x.batch,offset:0})}>Open batch</Button>}
        </div>}
        <div
          key={x.id}
          className="border-b border-neutral-700 py-2 flex flex-wrap gap-2 items-center"
        >
          <div className="flex-1 min-w-0">
            <div className="break-all">{x.name}</div>
            {x.duplicate && <p className="break-all text-amber-300">Same bytes as {x.duplicate}
              {x.otherCopies>1 && ' and '+(x.otherCopies-1)+' more'}</p>}
            <div className="text-xs text-slate-400">
              {bytes(x.size)} · {x.state==='published'?'In media folder':x.state} · {new Date(x.created).toLocaleString()}
            </div>
            <div className="text-xs break-all">{x.destination_root} · {x.destination || 'Library root'}</div>
            {x.review_error&&<p className="text-sm text-amber-300 break-all">{x.review_error}</p>}
          </div>
          {x.batch && x.state==='uploading' && <Button disabled={!!busy} onClick={()=>review([x.id],'reject')}>Discard partial upload</Button>}
          {x.state === 'pending' && (
            <>
              <Check label="Select" value={selection.includes(x.id)} onChange={on=>
                setSelection(previous=>on?[...previous,x.id]:previous.filter(id=>id!==x.id))}/>
              {x.batch && <Field label="Publish as"><Input value={paths[x.id] ?? x.name}
                onChange={value=>setPaths(previous=>({...previous,[x.id]:value}))}/></Field>}
              <Button disabled={!!busy || !paths[x.id]} onClick={() => review([x.id], 'rename')}>Save path</Button>
              <Button onClick={() => setPreview(preview === x.id ? null : x.id)}>
                {preview === x.id ? 'Close preview' : 'Preview'}
              </Button>
              {preview === x.id && <video className="w-full max-h-80" controls preload="metadata"
                aria-label={'Preview ' + x.name}
                src={'/api/contributions/file?preview=1&id=' + encodeURIComponent(x.id)} />}
              <a
                className="button-dark px-2 py-1 text-sm"
                href={'/api/contributions/file?id=' + encodeURIComponent(x.id)}
                download
              >
                Download for review
              </a>
              <Button disabled={busy !== null} onClick={() => review([x.id], 'approve')}>
                Approve
              </Button>
              <Button disabled={busy !== null} onClick={() => review([x.id], 'reject')}>
                Reject
              </Button>
            </>
          )}
        </div>
        </React.Fragment>
      ))}
      {data && !data.items.length && <p>No contributions yet.</p>}
      {data && data.total>data.pageSize && <div className="flex items-center gap-2">
        <Button disabled={!!busy || !page.offset} onClick={()=>setPage({...page,offset:page.offset-data.pageSize})}>Previous submissions</Button>
        <span>{page.offset+1}–{page.offset+data.items.length} of {data.total}</span>
        <Button disabled={!!busy || page.offset+data.pageSize>=data.total} onClick={()=>setPage({...page,offset:page.offset+data.pageSize})}>More submissions</Button>
      </div>}
    </Card>
  );
}
// Own the operator configuration draft, saved snapshot, status polling, navigation and theme.
function App() {
  const readOnly = location.pathname === '/status';
  const [page, P] = useState('Home'),
    [s, S] = useState(null),
    [c, C] = useState(null),
    [saved, SetSaved] = useState(null),
    [error, E] = useState(''),
    [notice, N] = useState(''),
    [busy, B] = useState(false),
    [theme, T] = useState(() => localStorage.getItem('rt2-theme') || 'black');
  useEffect(() => {
    let live = true,
      active = false;
    async function poll() {
      if (active) return;
      active = true;
      try {
        const x = await api('status');
        if (live) {
          S(x);
          E('');
        }
      } catch (e) {
        if (live) E(e.message);
      } finally {
        active = false;
      }
    }
    poll();
    const id = setInterval(poll, 2000);
    if (!readOnly)
      api('config')
        .then((x) => {
          if (live) {
            C(x);
            SetSaved(JSON.stringify(x));
          }
        })
        .catch((e) => {
          if (live) N(e.message);
        });
    return () => {
      live = false;
      clearInterval(id);
    };
  }, []);
  // Persist the current draft and replace it with the server-validated configuration.
  async function save(next = c) {
    B(true);
    N('');
    try {
      const value = await api('config', { method: 'PUT', body: JSON.stringify(next) });
      C(value);
      SetSaved(JSON.stringify(value));
      N('Changes saved.');
    } catch (e) {
      N('Save failed: ' + e.message);
    } finally {
      B(false);
    }
  }
  // Compare the current draft to the last successfully saved snapshot.
  const dirty = c && saved !== JSON.stringify(c);
  return (
    <main className={getPageThemeClass(theme) + ' min-h-screen p-1 sm:p-2 text-slate-100'}>
      <div className={'max-w-7xl mx-auto flex flex-col ' + themeGapClass}>
        <CardFrame
          title="RoverTheater2"
          meta={readOnly ? 'Status' : 'Operator'}
          actions={
            <select
              className="field-input"
              value={theme}
              onChange={(e) => {
                T(e.target.value);
                localStorage.setItem('rt2-theme', e.target.value);
              }}
            >
              {PAGE_THEME_OPTIONS.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.label}
                </option>
              ))}
            </select>
          }
        >
          {!readOnly && (
            <nav className="flex flex-wrap gap-1 p-1">
              {['Home', 'Theaters', 'Libraries', 'Submissions', 'Distributed cache'].map((p) => (
                <button
                  key={p}
                  className={(page === p ? 'button-dark' : 'surface') + ' px-2 py-1 text-sm'}
                  onClick={() => P(p)}
                >
                  {p}
                </button>
              ))}
              <a className="surface px-2 py-1 text-sm" href="/status">
                Status page
              </a>
            </nav>
          )}
        </CardFrame>
        {error && (
          <Card title="Connection error">
            <span className="text-red-300">{error}</span>
          </Card>
        )}
        {notice && <Card title="Configuration">{notice}</Card>}
        {(readOnly || page === 'Home') && <Overview s={s} c={c} navigate={readOnly ? null : P} />}
        {!readOnly && dirty && (
          <div className="sticky top-0 z-20 bg-neutral-900 border border-neutral-600 p-2 flex justify-between items-center gap-2">
            <span>Unsaved changes</span>
            <div className="flex gap-2">
              <Button disabled={busy} onClick={() => C(JSON.parse(saved))}>
                Discard
              </Button>
              <Button disabled={busy} onClick={() => save()}>
                {busy ? 'Saving…' : 'Save changes'}
              </Button>
            </div>
          </div>
        )}
        {!readOnly &&
          ['Theaters', 'Libraries', 'Submissions', 'Distributed cache'].includes(page) &&
          (c ? (
            <Config c={c} set={C} save={save} busy={busy} section={page} s={s} navigate={P} />
          ) : (
            <Card title="Loading">Waiting for configuration…</Card>
          ))}
        <p className="text-xs text-slate-400">Playback requests and controls are in MRR chat.</p>
      </div>
    </main>
  );
}
createRoot(document.getElementById('root')).render(<App />);
