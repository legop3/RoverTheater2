// Private operator application. Uses the actual pinned MRR CardFrame components and theme styles. Playback is controlled through MRR chat, not this UI.

import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { PAGE_THEME_OPTIONS, getPageThemeClass } from '@mrr/themes/catalog.js';
import { themeGapClass } from '@mrr/themes/layout.js';
import './style.css';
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
                <Button onClick={() => navigate('Library')}>Open library</Button>
              </div>
            )}
            {!s.network.enabled && (
              <div className="flex justify-between gap-2 items-center">
                <span>Join the shared library to exchange media with other theaters.</span>
                <Button onClick={() => navigate('Library')}>Join library</Button>
              </div>
            )}
            {s.network.enabled && (
              <p className="text-sm">
                {s.network.shaped
                  ? s.network.connectivity?.connected
                    ? 'Connected to the media network.'
                    : 'Connecting to other installations…'
                  : 'Waiting for bandwidth protection.'}{' '}
                {s.sharedLibrary?.published || 0} original titles ready to share;{' '}
                {s.network.catalogCount} replicated titles known.
              </p>
            )}
          </div>
        )}
        <p className="mt-3 text-sm text-slate-400">
          In MRR chat, start with !help or !theaters. Use play movie, or play movie on a theater name.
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
          {t.autoplay !== undefined && <p className="text-xs text-slate-400">Autoplay {t.autoplay ? 'on' : 'off'} · Player {t.playerRunning ? 'running' : 'not running'}{t.preparing ? ' · Preparing ' + t.preparing : ''}</p>}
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
        Chat: !help shows commands; !theaters lists names here and !theaters all lists every room.
        Use !play movie on all theaters to play together, or !shuffle all theaters for independent autoplay.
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
            <Button onClick={() => navigator.clipboard?.writeText('!play movie on ' + qualified)}>Copy play example</Button>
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
        {d.externalRequests.map((r) => <p key={r.id}>{r.theater}: {r.cmd} {r.q} / !yes {r.id} / !no {r.id}</p>)}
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
                  address is detected, enter your public IP or hostname in Settings → Advanced
                  network settings. Other installations will test the peer ports automatically. You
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
    <p className="text-sm text-slate-400">One shared limit per location for verified network media and retained contributions. Space is managed automatically.</p>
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
        Disk limits are on the Storage page.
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
    {x.conditionalContributionBytes>0&&<p className="text-xs text-slate-400">Some contribution copies may be reclaimed only after verifying their permanent originals.</p>}
    {x.activeReaders>0&&<p className="text-xs">{x.activeReaders} active stored-copy readers</p>}
    {x.free==null&&<p className="text-xs text-amber-300">This service reports no physical free space. Only the configured allocation can be enforced.</p>}
    {x.recoveryError&&<p className="text-amber-300 text-sm break-all">Interrupted transfer cleanup: {x.recoveryError}</p>}
    <details className="text-xs mt-2"><summary>Usage details</summary>
      <p>Network objects {bytes(x.replica)} · retained uploads {bytes(x.contributions)} · other {bytes(x.other)}</p>
      {x.cache>0&&<p>Retired application cache: {bytes(x.cache)} (recognized unused files are reclaimed automatically).</p>}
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
  return <Card title="Storage activity" meta={jobs.length||upload||reviewing||serving?'Active':'Idle'}>
    <div className="text-sm space-y-2">
      {jobs.map(j=><div key={j.id} className="border-b border-neutral-700 pb-2">
        <div className="flex justify-between gap-2"><strong className="break-all">{j.name}</strong><span>{j.state}</span></div>
        <div>{priorityLabel[j.priority]||'Finishing'} · {j.consumers} {j.consumers===1?'consumer':'consumers'} · {j.stage}</div>
        {j.location&&<p className="text-xs break-all">Destination: {j.location}</p>}
        {j.state!=='Waiting'&&j.total>0&&<><progress className="w-full" max={j.total} value={Math.min(j.total,j.bytes||0)}/><p>{bytes(j.bytes)} / {bytes(j.total)}</p></>}
      </div>)}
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
    <Card title="Managed storage" meta={s.unavailable?s.unavailable+' unavailable':s.online+' online'}
      actions={navigate&&<Button onClick={()=>navigate('Storage')}>Manage storage</Button>}>
      <div className="grid sm:grid-cols-3 gap-3 text-sm">
        <div><strong className="text-lg">{bytes(s.available)}</strong><p>Available now, before reclamation</p></div>
        <div><strong className="text-lg">{bytes(s.used)}</strong><p>Managed usage / {bytes(s.onlineAllocation)} online allocation</p></div>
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
    <Card title="Automatic storage management">
      <p className="text-sm">Ordinary unused network copies are reclaimed automatically, even when their original is offline. Playback takes priority over background distribution. Originals, active readers and retained contributions are protected.</p>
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
// Set public upload URL and admission limits without exposing management routes.
function ContributionConfig({ u, roots, edit }) {
  const eligible=roots.filter(r=>r.enabled&&(!r.type||r.type==='local'||r.type==='remote'&&['host','nfs'].includes(r.remote.protocol)));
  const label=r=>r.remote?.protocol==='host'?r.remote.folder:r.remote?.protocol==='nfs'?'nfs://'+r.remote.host+r.remote.export+(r.remote.folder?'/'+r.remote.folder:''):r.path;
  return (
    <Card title="Public media contributions">
      <div className="grid sm:grid-cols-2 gap-2">
        <Check
          label="Accept contributions"
          value={u.enabled}
          onChange={(enabled) => edit({ enabled })}
        />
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
      <Field label="Approved contributions go to">
        <select className="w-full bg-neutral-800 p-2 rounded" value={u.destinationRoot||''} onChange={e=>edit({destinationRoot:e.target.value})}>
          <option value="">Protected managed storage</option>
          {eligible.map(r=><option key={r.id} value={r.id}>{label(r)}</option>)}
          {u.destinationRoot&&!eligible.some(r=>r.id===u.destinationRoot)&&<option value={u.destinationRoot}>Unavailable selected folder</option>}
        </select>
      </Field>
      <p className="text-sm text-slate-400">
        Selecting a media folder permits only approved contribution publication there. Existing files are never overwritten.
        Host folders, explicitly writable mounted folders and native NFS destinations can be selected. Other native shares remain read-only media sources.
        Uploads use managed storage until approval. If the selected folder is unavailable or full, the upload remains pending.
      </p>
      <p className="text-sm text-slate-400 mt-2">
        Reverse proxy the separate upload port 8081, not the management port 8080. Users can request
        its link with their theater's contribute command. Uploads are quarantined until approved in
        the Contributions tab. Configure proxy upload-size limits and HTTPS.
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
  const [shareOnJoin, J] = useState(true),
    [showAdd, A] = useState(false),
    [showStreams, L] = useState(false);
  const edit = (k, id, patch) =>
    set((x) => ({ ...x, [k]: x[k].map((v) => (v.id === id ? { ...v, ...patch } : v)) }));
  const remove = (k, id) => set((x) => ({ ...x, [k]: x[k].filter((v) => v.id !== id) }));
  return (
    <>
      {section === 'Settings' && (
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
          <ContributionConfig
            u={c.contributions}
            roots={c.roots}
            edit={(patch) =>
              set((x) => ({ ...x, contributions: { ...x.contributions, ...patch } }))
            }
          />
        </>
      )}
      {section === 'Storage' && <>
          <StorageConfig c={c} set={set} s={s} />
          <Card
            title="Your media folders"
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
                  <div className="flex flex-wrap items-center gap-3 mt-1">
                    <Check
                      label="Use folder"
                      value={r.enabled}
                      onChange={(enabled) => edit('roots', r.id, { enabled })}
                    />
                    <Check
                      label="Share with other theaters"
                      value={c.network.shareOriginals && r.shareOriginals !== false}
                      onChange={(v) =>
                        set((x) => ({
                          ...x,
                          network: { ...x.network, shareOriginals: true },
                          roots: x.roots.map((z) => ({
                            ...z,
                            shareOriginals:
                              z.id === r.id
                                ? v
                                : x.network.shareOriginals && z.shareOriginals !== false,
                          })),
                        }))
                      }
                    />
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
      {section === 'Network' && (
        <>
          <NetworkConfig n={c.network}
            edit={(patch) => set((x) => ({ ...x, network: { ...x.network, ...patch } }))} />
          <NetworkStatus n={s?.network} />
          {s?.network.enabled && <Card title="Connectivity"><Connectivity n={s.network} /></Card>}
        </>
      )}
      {section === 'Library' && (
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
                    {s.sharedLibrary?.copied || 0} originals copied into local shared storage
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
                        ? 'Library is connected. Original titles are available directly from their owners; replicas improve offline availability.'
                        : 'Waiting for a connection to other installations. Your originals do not need to be copied before they can be shared.'}
                </p>
                <p className="text-sm text-slate-400 mt-1">See Network for connectivity settings.</p>
                {[s.network.error, s.sharedLibrary?.error].filter(Boolean).map((e, i) => (
                  <p key={i} className="text-amber-300 text-sm">
                    {e}
                  </p>
                ))}
                <div className="flex flex-wrap gap-2 mt-2 items-center">
                  <Button onClick={() => save({ ...c, network: { ...c.network, enabled: false } })} disabled={busy}>
                    Leave shared library
                  </Button>
                  <span className="text-sm text-slate-400">Disk limits: Storage. Upload and connectivity: Network.</span>
                </div>
              </>
            ) : (
              <>
                <p>
                  Join the same library as other theaters. No accounts, peer addresses or separate
                  server setup. We automatically request temporary peer-only port mappings if your
                  router supports them. Your selected folders and public stream aliases can be
                  shared; other theaters contribute their own media.
                </p>
                <div className="grid sm:grid-cols-2 gap-2 mt-3">
                  <Check label="Share my enabled media folders" value={shareOnJoin} onChange={J} />
                </div>
                <p className="text-xs text-slate-400 mt-2">
                  Share only media you intend other theaters to access. Original files stay where
                  they are. Adjust replica limits on Storage and upload limits on Network before joining if desired.
                </p>
                <div className="mt-2">
                  <Button
                    disabled={busy}
                    onClick={() =>
                      save({
                        ...c,
                        roots: c.roots.map((r) => ({
                          ...r,
                          shareOriginals: r.enabled && shareOnJoin,
                        })),
                        network: { ...c.network, enabled: true, shareOriginals: true },
                      })
                    }
                  >
                    Join shared library
                  </Button>
                </div>
              </>
            )}
          </Card>
          <LibraryBrowser navigate={navigate}/>
          <StorageOverview status={s} navigate={navigate}/>
          <Card
            title="Live stream settings"
            actions={
              <Button onClick={() => L((v) => !v)}>
                {showStreams ? 'Close' : 'Manage streams'}
              </Button>
            }
          >
            <p className="text-sm">
              Your stream aliases and shared aliases appear in the same library above. Other
              theaters discover your public aliases when you join.
            </p>
          </Card>
          {showStreams && (
            <PlaybackConfig
              streamsOnly
              p={c.playback}
              edit={(patch) => set((x) => ({ ...x, playback: { ...x.playback, ...patch } }))}
            />
          )}
        </>
      )}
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
                      Off: playback requests like play movie on {t.name} work without !.
                      Help, listings and other generic chat commands still need a prefix.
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
// Poll the unified catalog, reset pagination when filters change and keep search server-side.
function LibraryBrowser({navigate}) {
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
      api('library?q=' + encodeURIComponent(q) + '&filter=' + filter + '&offset=' + offset)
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
  }, [q, filter, offset]);
  return (
    <Card
      title="Browse library"
      meta={(d?.total ?? 'N/A') + ' titles'}
      actions={<div className="flex flex-wrap gap-1">
        <Button onClick={()=>navigate('Storage')}>Manage folders</Button>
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
      {d?.items.map((x) => (
        <div
          key={x.id}
          className="border-b border-neutral-700 py-2 text-sm flex justify-between gap-2"
        >
          <div className="min-w-0">
            <div className="font-semibold break-all">{x.name}</div>
            <div className="text-slate-400">
              {x.kind === 'stream' ? 'Stream' : bytes(x.size)} · {x.location}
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
  const [data, D] = useState(null),
    [error, E] = useState(''),
    [busy, B] = useState(null);
  async function load() {
    try {
      D(await api('contributions'));
    } catch (e) {
      E(e.message);
    }
  }
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);
  async function review(id, action) {
    B(id);
    E('');
    try {
      await api('contributions/review', { method: 'POST', body: JSON.stringify({ id, action }) });
      await load();
    } catch (e) {
      E(e.message);
    } finally {
      B(null);
    }
  }
  return (
    <Card
      title="Media contributions"
      meta={data ? data.stats.pending + ' pending · ' + (data.stats.published||0) + ' in media folders · ' + bytes(data.stats.bytes) + ' managed' : 'Loading'}
    >
      <p className="text-sm text-slate-400">
        Approve only media you intend to add to the library. The selected contribution destination in Settings is used on approval.
        Rejection deletes only an unapproved upload. Existing library sharing preferences still apply to published files.
      </p>
      {error && <p className="text-red-300 break-all">{error}</p>}
      {data?.items.map((x) => (
        <div
          key={x.id}
          className="border-b border-neutral-700 py-2 flex flex-wrap gap-2 items-center"
        >
          <div className="flex-1 min-w-0">
            <div className="break-all">{x.name}</div>
            <div className="text-xs text-slate-400">
              {bytes(x.size)} · {x.state==='published'?'In media folder':x.state==='approved'?'Retained in managed storage':x.state} · {new Date(x.created).toLocaleString()}
            </div>
            {x.destination&&<div className="text-xs break-all">{x.state==='published'?'Saved to: ':'Destination: '}{x.destination}{x.published_name?'/'+x.published_name:''}</div>}
            {x.review_error&&<p className="text-sm text-amber-300 break-all">{x.review_error}</p>}
          </div>
          {x.state === 'pending' && (
            <>
              <a
                className="button-dark px-2 py-1 text-sm"
                href={'/api/contributions/file?id=' + encodeURIComponent(x.id)}
                download
              >
                Download for review
              </a>
              <Button disabled={busy !== null} onClick={() => review(x.id, 'approve')}>
                {busy===x.id?'Reviewing…':'Approve'}
              </Button>
              <Button disabled={busy !== null} onClick={() => review(x.id, 'reject')}>
                Reject
              </Button>
            </>
          )}
        </div>
      ))}
      {data && !data.items.length && <p>No contributions yet.</p>}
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
              {['Home', 'Theaters', 'Library', 'Storage', 'Network', 'Settings', 'Contributions'].map((p) => (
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
          ['Theaters', 'Library', 'Storage', 'Network', 'Settings'].includes(page) &&
          (c ? (
            <Config c={c} set={C} save={save} busy={busy} section={page} s={s} navigate={P} />
          ) : (
            <Card title="Loading">Waiting for configuration…</Card>
          ))}
        {!readOnly && page === 'Contributions' && <ContributionsPage />}
        <p className="text-xs text-slate-400">Playback requests and controls are in MRR chat.</p>
      </div>
    </main>
  );
}
createRoot(document.getElementById('root')).render(<App />);
