// The operator home page: theaters, the theater network and storage at a glance.
import React from 'react';
import { Button, Card, time } from '../ui.jsx';
import { StorageOverview } from './network.jsx';

// yt-dlp updates itself from the nightly channel; show which copy plays YouTube and how fresh it is.
function YoutubeStatus({ y }) {
  const ago = (t) => {
    const m = Math.round((Date.now() - t) / 60000);
    return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : Math.round(m / 60) + ' h ago';
  };
  return (
    <div>
      <div className="text-lg font-semibold">yt-dlp {y?.version || 'unknown'}</div>
      <p className="text-slate-400">
        YouTube support · {y?.source === 'managed' ? 'nightly, self-updated' : 'built into the image'}
        <br />
        {y?.checking ? 'Checking for updates…' : y?.lastCheck ? 'Checked ' + ago(y.lastCheck) : 'Not checked yet'}
      </p>
      {y?.error && <p className="text-amber-300">Update failed: {y.error}. Keeping this version.</p>}
    </div>
  );
}

// Self-update: the running version, the daily check and the last result.
function UpdateStatus({ u, c, set }) {
  const when = (t) => t ? new Date(t).toLocaleString() : 'never';
  const short = (v) => v?.digest ? v.digest.replace(/^sha256:/, '').slice(0, 12) : 'unknown';
  const state = !u?.present ? 'Updater not running: add the updater service from compose.yaml'
    : { current: 'Up to date', available: u.waiting ? 'Update found; installs when no request is playing' : 'Update available',
      updating: 'Updating…', updated: 'Updated', failed: 'Last update failed: ' + u.error, checking: 'Checking…' }[u.state] || 'Not checked yet';
  const updates = c?.updates;
  const change = (x) => set((cfg) => ({ ...cfg, updates: { ...cfg.updates, ...x } }));
  return (
    <div>
      <div className="text-lg font-semibold">Version {short(u?.running)}</div>
      <p className="text-slate-400">{state}<br />Checked {when(u?.checked)}</p>
      {updates && <label className="text-slate-400 flex items-center gap-1 flex-wrap">
        <input type="checkbox" checked={updates.daily} onChange={(e) => change({ daily: e.target.checked })} /> Daily at
        <select className="field-input" value={updates.hour} disabled={!updates.daily}
          onChange={(e) => change({ hour: Number(e.target.value) })}>
          {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
        </select>
      </label>}
      <p className="text-slate-400 text-xs">Say update in MRR chat to update now.</p>
    </div>
  );
}

export // Summarize current playback, setup readiness, storage/network activity and diagnostics.
function Overview({ s, c, set, navigate }) {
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
        <div className="grid sm:grid-cols-5 gap-2 text-sm">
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
          <YoutubeStatus y={s.youtubeRuntime} />
          <UpdateStatus u={s.updates} c={c} set={set} />
        </div>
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
              <Button onClick={() => navigate('Network')}>Join network</Button>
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
        <p className="mt-3 text-sm text-slate-400">
          In MRR chat, viewers say <code>help</code> for commands and <code>theaters</code> for screen names.
        </p>
      </Card>
      {s.problems?.count > 0 && <Card title="Problems" meta={s.problems.count + ' recorded'} color="#f87171">
        <ul className="text-sm space-y-1">
          {s.problems.latest.map((p) => <li key={p.area + p.message}>
            <span className="text-slate-400">{new Date(p.last).toLocaleString()} · {p.area}{p.count > 1 ? ' · ' + p.count + '×' : ''}</span>
            <div className="break-all text-red-300">{p.message.split('\n')[0]}</div>
          </li>)}
        </ul>
        <p className="mt-2 text-xs text-slate-400">The full log is at /api/diagnostics.</p>
      </Card>}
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
              {t.decoding && ' · Decoding: ' + t.decoding}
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
        Viewers say <code>theaters all</code> to list every room, <code>all play movie</code> for synchronized playback
        and <code>all shuffle</code> to return to independent autoplay. <code>help</code> lists every command.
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
            <Button onClick={() => navigator.clipboard?.writeText('play movie on ' + qualified)}>Copy play example</Button>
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
