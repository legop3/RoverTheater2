// Overview: what needs attention, what each theater is doing, and one tile per
// area that opens its page.
import React from 'react';
import { Button, Card, Stat, Stats, Bar, Note, Warn, Table, bytes, time, ago } from '../ui.jsx';
import { look } from '../status.jsx';

const host = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

function Problems({ p }) {
  if (!p?.count) return null;
  return (
    <Card title="Problems" meta={p.count + ' recorded'} color="#f87171">
      <ul className="text-sm space-y-1">
        {p.latest.map((x) => (
          <li key={x.area + x.message}>
            <span className="text-xs text-slate-400">
              {ago(x.last)} · {x.area}
              {x.count > 1 ? ' · ' + x.count + '×' : ''}
            </span>
            <div className="break-all text-red-300">{x.message.split('\n')[0]}</div>
          </li>
        ))}
      </ul>
      <Note>
        Full log:{' '}
        <a className="underline" href="/api/diagnostics" target="_blank" rel="noreferrer">
          /api/diagnostics
        </a>
      </Note>
    </Card>
  );
}

// Everything the player reports, for when something looks wrong.
function TheaterDetails({ t }) {
  const d = t.display;
  const facts = [
    d && [
      'Display',
      (d.requested || 'index ' + d.index) +
        ' → ' +
        (d.actual.join(', ') || 'not reported') +
        (d.fullscreen === null ? '' : d.fullscreen ? ', fullscreen' : ', windowed'),
    ],
    t.decoding && ['Decoding', t.decoding],
    ['Player', t.playerRunning ? 'running' : 'stopped'],
    ['Requests', t.requestsAllowed ? 'allowed in this mode' : 'not allowed in this mode'],
    ['Autoplay', t.autoplay ? 'on' : 'off'],
    t.preparing && ['Preparing', t.preparing],
    t.prefetch && ['Next', t.prefetch],
    t.queue.length > 0 && ['Queue', t.queue.join(' · ')],
    t.synchronization && ['Group', t.synchronization.phase],
    t.statusScreen && [
      'Screen',
      t.statusScreen.state + (t.statusScreen.title ? ' · ' + t.statusScreen.title : ''),
    ],
  ].filter(Boolean);
  return (
    <details className="text-xs mt-1">
      <summary className="cursor-pointer text-slate-400">Details</summary>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 mt-1 break-all">
        {facts.map(([k, v]) => (
          <React.Fragment key={k}>
            <dt className="text-slate-400">{k}</dt>
            <dd>{v}</dd>
          </React.Fragment>
        ))}
      </dl>
      {t.diagnostics && (
        <pre className="whitespace-pre-wrap break-all mt-1 text-slate-400">{t.diagnostics}</pre>
      )}
    </details>
  );
}

function Theaters({ theaters, navigate }) {
  return (
    <Card
      title="Theaters"
      meta={theaters.filter((t) => t.state === 'playing').length + ' playing'}
      actions={<Button onClick={() => navigate('Theaters')}>Set up</Button>}
    >
      <Table
        label="Theaters"
        head={['Theater', 'State', 'Playing', 'Room']}
        empty="No theaters yet."
        rows={theaters.map((t) => {
          const [label, color] = look({ state: t.state, progress: null });
          return {
            key: t.id,
            cells: [
              <>
                <strong>{t.name}</strong>
                <TheaterDetails t={t} />
              </>,
              <span className={'st-' + color}>{label}</span>,
              <div className="min-w-48 whitespace-normal">
                <div className="break-all">
                  {t.current || <span className="text-slate-400">Nothing</span>}
                </div>
                {t.duration > 0 && (
                  <>
                    <Bar value={t.position} max={t.duration} label={t.name + ' position'} />
                    <span className="text-xs text-slate-400">
                      {time(t.position)} / {time(t.duration)}
                      {t.queue.length ? ' · ' + t.queue.length + ' queued' : ''}
                    </span>
                  </>
                )}
                <Warn>
                  {t.error ||
                    t.statusScreenError ||
                    (t.display?.mismatch && 'Player is on a different display than chosen')}
                </Warn>
              </div>,
              t.mrr.url ? (
                <span className={t.mrr.connected ? '' : 'text-amber-300'}>
                  {host(t.mrr.url)}
                  <br />
                  <span className="text-xs text-slate-400">
                    {t.mrr.connected ? t.mrr.mode || 'connected' : 'disconnected'}
                  </span>
                </span>
              ) : (
                <span className="text-slate-400">No room</span>
              ),
            ],
          };
        })}
      />
    </Card>
  );
}

// What still has to be done before the installation is useful.
function Setup({ s, c, navigate }) {
  const steps = [
    !c?.mrrUrl && ['Set the home MRR instance.', 'Theaters'],
    !c?.theaters.length && ['Add a theater.', 'Theaters'],
    s.headless && ['No desktop session. Log in to the theater computer’s desktop.', null],
    !s.library.roots.length &&
      !s.network.enabled && ['Attach a library or join the shared library.', 'Library'],
  ].filter(Boolean);
  if (!steps.length) return null;
  return (
    <Card title="Setup" color="#facc15">
      <ol className="text-sm space-y-1 list-decimal pl-5">
        {steps.map(([text, page]) => (
          <li key={text}>
            {text} {page && <Button onClick={() => navigate(page)}>Open {page}</Button>}
          </li>
        ))}
      </ol>
    </Card>
  );
}

export function Overview({ s, c, navigate }) {
  if (!s) return null;
  const offline = s.library.roots.filter((r) => r.enabled && !r.online);
  const x = s.network.connectivity,
    cache = s.cache,
    u = s.updates;
  const pending = (s.contributions?.pending || 0) + (s.replays?.pending || 0);
  const update = !u?.present
    ? 'Updater not running'
    : { available: 'Update available', updating: 'Updating', failed: 'Update failed' }[u.state] ||
      'Up to date';
  return (
    <>
      <Problems p={s.problems} />
      <Setup s={s} c={c} navigate={navigate} />
      <Theaters theaters={s.theaters} navigate={navigate} />
      <Stats>
        <Stat
          label="Library"
          value={s.library.available + ' files'}
          onClick={() => navigate('Library')}
          tone={offline.length ? 'warn' : null}
          note={
            offline.length
              ? offline.length + ' offline'
              : s.library.scanning
                ? 'Scanning'
                : s.library.roots.length + ' attached'
          }
        />
        <Stat
          label="Network"
          onClick={() => navigate('Network')}
          value={!s.network.enabled ? 'Not joined' : (x?.connected ?? 0) + ' connected'}
          tone={s.network.enabled && (!x?.connected || x.unreachable) ? 'warn' : null}
          note={s.network.enabled && x?.unreachable ? x.unreachable + ' cannot connect' : null}
        />
        <Stat
          label="Cache"
          onClick={() => navigate('Network')}
          value={cache?.online ? bytes(cache.used) : '–'}
          tone={cache && !cache.online ? 'warn' : null}
          note={cache?.online ? 'of ' + bytes(cache.maxBytes) : cache?.error || null}
        />
        <Stat
          label="Activity"
          onClick={() => navigate('Activity')}
          value={(s.storageJobs?.length || 0) + ' transfers'}
          tone={s.replays?.failure ? 'warn' : null}
          note={
            s.replays?.failure
              ? 'Replay ' + s.replays.failure.name + ' not saved: ' + s.replays.failure.error
              : pending
                ? pending + ' uploads or replays waiting'
                : null
          }
        />
        <Stat
          label="Software"
          onClick={() => navigate('Settings')}
          value={update}
          tone={u?.state === 'failed' || !u?.present ? 'warn' : null}
          note={'Checked ' + ago(u?.checked) + ' · yt-dlp ' + (s.youtubeRuntime?.version || '?')}
        />
      </Stats>
    </>
  );
}
