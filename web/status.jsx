// /status: the whole theater network for a screen that stays on. Every
// installation draws the same picture from the theater directory it shares
// through MRR rooms; only rooms this installation is connected to appear.
// /status/<theater id>: one theater of this installation, for the laptop
// screen beside its display.
import React, { useEffect, useState } from 'react';
import { api } from './ui.jsx';

const STALE_MS = 35000;
const GROUP_COLORS = ['#FF51BD', '#00DDFF', '#FFDB00', '#BC77FF'];
const size = (n) =>
  n >= 1e12
    ? (n / 1e12).toFixed(1) + ' TB'
    : n >= 1e9
      ? (n / 1e9).toFixed(1) + ' GB'
      : Math.round(n / 1e6) + ' MB';
const rate = (k) => (k >= 1000 ? (k / 1000).toFixed(1) + ' Mb/s' : k + ' kb/s');
const clock = (n) =>
  Number.isFinite(n)
    ? [Math.floor(n / 60), Math.floor(n % 60)].map((v) => String(v).padStart(2, '0')).join(':')
    : '';

// The theater's state as a short label and the status screen's color for it.
export function look(t) {
  const s = t.state.toLowerCase();
  if (s === 'playing') return ['Playing', 'green'];
  if (s === 'paused' || s === 'buffering')
    return [s === 'paused' ? 'Paused' : 'Buffering', 'yellow'];
  if (s.includes('preparing'))
    return ['Preparing' + (t.progress === null ? '' : ' ' + t.progress + '%'), 'cyan'];
  if (s.startsWith('opening')) return ['Opening', 'purple'];
  if (s.includes('waiting for other') || s === 'synchronized: ready')
    return ['Waiting for other theaters', 'magenta'];
  if (['headless', 'media unavailable', 'player stopped', 'playback unavailable'].includes(s))
    return [s === 'headless' ? 'No desktop' : t.state[0].toUpperCase() + t.state.slice(1), 'red'];
  return [t.state[0].toUpperCase() + t.state.slice(1), 'gray'];
}

function Theater({ t, group, since }) {
  const [label, color] = look(t);
  const position =
    t.position === null
      ? null
      : Math.min(t.duration ?? Infinity, t.position + (t.state === 'playing' ? since / 1000 : 0));
  const fill =
    t.progress !== null
      ? t.progress / 100
      : position !== null && t.duration
        ? position / t.duration
        : null;
  return (
    <div className="st-theater">
      <div className="st-row st-who">
        <span>
          {t.name} <span className="st-gray">· {t.installation}</span>
        </span>
        {group && (
          <span className="st-tag" style={{ color: group.color }}>
            GROUP {group.letter}
          </span>
        )}
      </div>
      <div className={'st-title' + (t.current ? '' : ' st-dim')}>
        {t.current || 'Nothing playing'}
      </div>
      <div className="st-row">
        <span className={'st-state st-' + color}>{label}</span>
        {position !== null && t.duration && (
          <span className="st-gray">
            {clock(position)} / {clock(t.duration)}
          </span>
        )}
      </div>
      {fill !== null && (
        <div className="st-track">
          <div
            className={'st-fill st-bg-' + color}
            style={{ width: Math.round(fill * 1000) / 10 + '%' }}
          />
        </div>
      )}
    </div>
  );
}

// The operator status every two seconds, and the time every second.
function useStatus() {
  const [s, setS] = useState(null),
    [error, setError] = useState(''),
    [now, setNow] = useState(Date.now());
  useEffect(() => {
    let live = true;
    const poll = () =>
      api('status')
        .then((x) => {
          if (live) {
            setS({ ...x, at: Date.now() });
            setError('');
          }
        })
        .catch((e) => live && setError(e.message));
    poll();
    const fetching = setInterval(poll, 2000),
      ticking = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      live = false;
      clearInterval(fetching);
      clearInterval(ticking);
    };
  }, []);
  return [s, error, now];
}
const time = (now) =>
  new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
// Group letters and colors, the same on both pages.
function groupLooks(groups) {
  const looks = new Map();
  [...groups]
    .sort((a, b) => a.id.localeCompare(b.id))
    .forEach((g, i) => {
      const look = {
        letter: String.fromCharCode(65 + (i % 26)),
        color: GROUP_COLORS[i % GROUP_COLORS.length],
        group: g,
      };
      for (const m of g.members) looks.set(m.address, look);
    });
  return looks;
}

export function TheaterPage({ id }) {
  const [s, error, now] = useStatus();
  if (!s)
    return (
      <div className="st-page">
        <div className="st-name">{error || 'Connecting…'}</div>
      </div>
    );
  const d = s.theaterDirectory,
    live = s.theaters.find((x) => x.id === id);
  if (!live)
    return (
      <div className="st-page">
        <div className="st-name">No theater {id} on this installation</div>
      </div>
    );
  // Before the theater is in an MRR room it has no directory entry yet.
  const t = d.entries.find((x) => x.node === d.node && x.id === id) ?? {
    ...live,
    progress: null,
    address: null,
    installation: d.installations[0]?.name,
  };
  const [label, color] = look(t),
    group = groupLooks(d.groups).get(t.address);
  const position =
    t.position === null
      ? null
      : Math.min(
          t.duration ?? Infinity,
          t.position + (t.state === 'playing' ? Math.max(0, now - s.at) / 1000 : 0),
        );
  const fill =
    t.progress !== null
      ? t.progress / 100
      : position !== null && t.duration
        ? position / t.duration
        : null;
  const room = d.rooms.find((r) => r.home);
  const others = group
    ? group.group.members.filter((m) => m.address !== t.address).map((m) => m.name)
    : [];
  const alerts = [
    error,
    live.error,
    live.statusScreenError,
    live.mrr.url && !live.mrr.connected && 'Not connected to MRR, reconnecting',
    live.display.mismatch &&
      'Playing on ' +
        (live.display.actual.join(', ') || 'no display') +
        ', not ' +
        live.display.requested,
    look(t)[1] === 'red' && label,
  ].filter(Boolean);
  return (
    <div className="st-page st-one">
      <header className="st-row">
        <span className="st-name">
          {t.name} <span className="st-gray">· {t.installation}</span>
        </span>
        <span className="st-clock">{time(now)}</span>
      </header>
      <div className="st-panel st-now">
        <div className="st-row">
          <span className={'st-state st-' + color}>{label}</span>
          {group && (
            <span className="st-tag" style={{ color: group.color }}>
              GROUP {group.letter}
            </span>
          )}
        </div>
        <div className={'st-hero' + (t.current ? '' : ' st-dim')}>
          {t.current || 'Nothing playing'}
        </div>
        {fill !== null && (
          <div className="st-track st-thick">
            <div
              className={'st-fill st-bg-' + color}
              style={{ width: Math.round(fill * 1000) / 10 + '%' }}
            />
          </div>
        )}
        <div className="st-row st-times">
          <span>{position !== null && t.duration ? clock(position) : ''}</span>
          <span className="st-gray">
            {position !== null && t.duration
              ? '−' + clock(t.duration - position) + ' · ' + clock(t.duration)
              : ''}
          </span>
        </div>
        {group && (
          <div className="st-gray">
            Playing in sync with {others.join(', ') || 'no other theater'}
          </div>
        )}
      </div>
      <div className="st-panel">
        <div className="st-row st-room">
          <span>Up next</span>
          <span className="st-gray st-small">
            {live.queue.length
              ? live.queue.length + (live.queue.length === 1 ? ' title' : ' titles')
              : ''}
          </span>
        </div>
        {live.queue.length ? (
          <ol className="st-queue">
            {live.queue.slice(0, 8).map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ol>
        ) : (
          <div className="st-dim st-next">
            {live.autoplay ? 'Random titles from the library' : 'Nothing queued'}
          </div>
        )}
        {live.queue.length > 8 && (
          <div className="st-gray st-small">and {live.queue.length - 8} more</div>
        )}
      </div>
      <div className="st-panel st-row st-small">
        <span>
          <span className={live.mrr.connected ? 'st-green' : 'st-yellow'}>●</span>{' '}
          {room?.household || (live.mrr.url ? new URL(live.mrr.url).host : 'No MRR instance')}
          {live.mrr.mode ? ' · ' + live.mrr.mode[0].toUpperCase() + live.mrr.mode.slice(1) : ''}
        </span>
        <span className="st-gray">
          {live.requestsAllowed ? 'Taking requests' : 'Not taking requests'}
          {live.decoding ? ' · ' + live.decoding : ''}
        </span>
      </div>
      {alerts.length > 0 && <div className="st-alert">{alerts.join(' · ')}</div>}
    </div>
  );
}

export function StatusPage() {
  const [s, error, now] = useStatus();
  if (!s)
    return (
      <div className="st-page">
        <div className="st-name">{error || 'Connecting…'}</div>
      </div>
    );
  const d = { ...s.theaterDirectory, at: s.at };

  // One panel per household (an MRR instance), this one first.
  const links = new Map(d.rooms.map((r) => [r.url, r]));
  const rooms = new Map([...d.rooms].sort((a, b) => b.home - a.home).map((r) => [r.url, []]));
  for (const t of d.entries) rooms.set(t.room, [...(rooms.get(t.room) || []), t]);
  for (const [url, list] of rooms) if (!list.length) rooms.delete(url);
  const groups = groupLooks(d.groups);
  const host = (url) => links.get(url)?.household || new URL(url).host;
  const theaters = (node) => d.entries.filter((t) => t.node === node).length;
  const caches = d.installations.filter((i) => i.cache?.shared).map((i) => i.cache);
  const total = (k) => caches.reduce((n, c) => n + c[k], 0);
  const alerts = [
    ...[...rooms.keys()]
      .filter((url) => !links.get(url)?.connected)
      .map((url) => host(url) + ': not connected, reconnecting'),
    ...d.rooms
      .filter((r) => r.dropped)
      .map((r) => host(r.url) + ': ' + r.dropped + ' messages dropped at the MRR send limit'),
    ...d.entries
      .filter((t) => look(t)[1] === 'red')
      .map((t) => t.name + ' (' + t.installation + '): ' + look(t)[0].toLowerCase()),
    ...d.installations
      .filter((i) => i.age > STALE_MS)
      .map((i) => i.name + ': no update for ' + Math.round(i.age / 1000) + ' s'),
    ...d.installations
      .filter((i) => i.cache?.shared && i.cache.unreachable)
      .map(
        (i) =>
          i.name +
          ': cannot connect to ' +
          i.cache.unreachable +
          (i.cache.unreachable === 1 ? ' installation' : ' installations') +
          ' (not on one LAN, and no public address with an open port)',
      ),
  ];
  return (
    <div className="st-page">
      <header className="st-row">
        <span className="st-name">Theater network</span>
        <span className="st-totals">
          <b>{d.entries.length}</b> theaters ·{' '}
          <b className="st-green">{d.entries.filter((t) => t.state === 'playing').length}</b>{' '}
          playing · <b>{rooms.size}</b> {rooms.size === 1 ? 'household' : 'households'}·{' '}
          <b>{d.installations.length}</b> installations
        </span>
        <span className="st-clock">{time(now)}</span>
      </header>
      {!rooms.size && (
        <div className="st-panel st-gray">No theaters are connected to MRR rooms yet.</div>
      )}
      <div className="st-rooms">
        {[...rooms].map(([url, list]) => {
          const link = links.get(url);
          return (
            <div key={url} className="st-panel">
              <div className="st-row st-room">
                <span>
                  <span className={link?.connected ? 'st-green' : 'st-yellow'}>●</span> {host(url)}
                </span>
                <span className="st-gray st-small">
                  {link?.connected
                    ? link.mode
                      ? link.mode[0].toUpperCase() + link.mode.slice(1) + ' · '
                      : ''
                    : 'Reconnecting · '}
                  {list.length} {list.length === 1 ? 'theater' : 'theaters'}
                </span>
              </div>
              {list.map((t) => (
                <Theater
                  key={t.address}
                  t={t}
                  group={groups.get(t.address)}
                  since={Math.max(0, now - d.at)}
                />
              ))}
            </div>
          );
        })}
      </div>
      <div className="st-panel">
        <div className="st-row st-room">
          <span>Installations</span>
          <span className="st-gray st-small">
            {caches.length
              ? 'Cache network · ' +
                size(total('used')) +
                ' of ' +
                size(total('allocation')) +
                ' used · ' +
                total('transfers') +
                (total('transfers') === 1 ? ' transfer' : ' transfers')
              : 'Cache network off'}
          </span>
        </div>
        <table className="st-installs">
          <thead>
            <tr>
              <th></th>
              <th>Theaters</th>
              <th>Shared titles</th>
              <th>Cache</th>
              <th>Peers</th>
              <th>Up / down</th>
              <th>Transfers</th>
            </tr>
          </thead>
          <tbody>
            {d.installations.map((i) => {
              const c = i.cache?.shared ? i.cache : null,
                fill = c?.allocation ? Math.min(1, c.used / c.allocation) : 0;
              return (
                <tr key={i.node}>
                  <td>
                    <span className={i.age > STALE_MS ? 'st-yellow' : 'st-green'}>●</span> {i.name}
                    <span className="st-gray">
                      {i.node === d.node ? ' (this one)' : ''}
                      {i.age > STALE_MS
                        ? ' · last seen ' + Math.round(i.age / 1000) + ' s ago'
                        : ''}
                    </span>
                  </td>
                  <td>{theaters(i.node)}</td>
                  {c ? (
                    <>
                      <td>{c.titles}</td>
                      <td>
                        <span className="st-meter">
                          <span
                            className={'st-fill st-bg-' + (fill > 0.95 ? 'yellow' : 'cyan')}
                            style={{ width: Math.round(fill * 1000) / 10 + '%' }}
                          />
                        </span>
                        {size(c.used)} / {c.allocation ? size(c.allocation) : 'none'}
                      </td>
                      <td className={c.peers && !c.unreachable ? '' : 'st-yellow'}>
                        {c.peers}
                        {c.unreachable ? (
                          <span className="st-yellow"> ({c.unreachable} cannot connect)</span>
                        ) : (
                          ''
                        )}
                      </td>
                      <td>
                        {rate(c.up)} / {rate(c.down)}
                      </td>
                      <td className={c.transfers ? 'st-cyan' : ''}>{c.transfers}</td>
                    </>
                  ) : (
                    <td colSpan={5} className="st-dim">
                      {i.cache ? 'Not sharing' : 'No cache information'}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {(alerts.length > 0 || error) && (
        <div className="st-alert">{[error, ...alerts].filter(Boolean).join(' · ')}</div>
      )}
    </div>
  );
}
