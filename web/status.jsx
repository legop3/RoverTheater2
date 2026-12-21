// /status: the whole theater network for a screen that stays on. Every
// installation draws the same picture from the theater directory it shares
// through MRR rooms; only rooms this installation is connected to appear.
import React, { useEffect, useState } from 'react';
import { api } from './ui.jsx';

const STALE_MS = 35000;
const GROUP_COLORS = ['#FF51BD', '#00DDFF', '#FFDB00', '#BC77FF'];
const size = (n) => n >= 1e12 ? (n / 1e12).toFixed(1) + ' TB' : n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : Math.round(n / 1e6) + ' MB';
const rate = (k) => k >= 1000 ? (k / 1000).toFixed(1) + ' Mb/s' : k + ' kb/s';
const clock = (n) => Number.isFinite(n)
  ? [Math.floor(n / 60), Math.floor(n % 60)].map((v) => String(v).padStart(2, '0')).join(':') : '';

// The theater's state as a short label and the status screen's color for it.
export function look(t) {
  const s = t.state.toLowerCase();
  if (s === 'playing') return ['Playing', 'green'];
  if (s === 'paused' || s === 'buffering') return [s === 'paused' ? 'Paused' : 'Buffering', 'yellow'];
  if (s.includes('preparing')) return ['Preparing' + (t.progress === null ? '' : ' ' + t.progress + '%'), 'cyan'];
  if (s.startsWith('opening')) return ['Opening', 'purple'];
  if (s.includes('waiting for other') || s === 'synchronized: ready') return ['Waiting for other theaters', 'magenta'];
  if (['headless', 'media unavailable', 'player stopped', 'playback unavailable'].includes(s))
    return [s === 'headless' ? 'No desktop' : t.state[0].toUpperCase() + t.state.slice(1), 'red'];
  return [t.state[0].toUpperCase() + t.state.slice(1), 'gray'];
}

function Theater({ t, group, since }) {
  const [label, color] = look(t);
  const position = t.position === null ? null
    : Math.min(t.duration ?? Infinity, t.position + (t.state === 'playing' ? since / 1000 : 0));
  const fill = t.progress !== null ? t.progress / 100
    : position !== null && t.duration ? position / t.duration : null;
  return (
    <div className="st-theater">
      <div className="st-row st-who">
        <span>{t.name} <span className="st-gray">· {t.installation}</span></span>
        {group && <span className="st-tag" style={{ color: group.color }}>GROUP {group.letter}</span>}
      </div>
      <div className={'st-title' + (t.current ? '' : ' st-dim')}>{t.current || 'Nothing playing'}</div>
      <div className="st-row">
        <span className={'st-state st-' + color}>{label}</span>
        {position !== null && t.duration && <span className="st-gray">{clock(position)} / {clock(t.duration)}</span>}
      </div>
      {fill !== null && <div className="st-track"><div className={'st-fill st-bg-' + color}
        style={{ width: Math.round(fill * 1000) / 10 + '%' }} /></div>}
    </div>
  );
}

export function StatusPage() {
  const [d, setD] = useState(null), [error, setError] = useState(''), [now, setNow] = useState(Date.now());
  useEffect(() => {
    let live = true;
    const poll = () => api('status').then((s) => {
      if (live) { setD({ ...s.theaterDirectory, at: Date.now() }); setError(''); }
    }).catch((e) => live && setError(e.message));
    poll();
    const fetching = setInterval(poll, 2000), ticking = setInterval(() => setNow(Date.now()), 1000);
    return () => { live = false; clearInterval(fetching); clearInterval(ticking); };
  }, []);
  if (!d) return <div className="st-page"><div className="st-name">{error || 'Connecting…'}</div></div>;

  // One panel per household (an MRR instance), this one first.
  const links = new Map(d.rooms.map((r) => [r.url, r]));
  const rooms = new Map([...d.rooms].sort((a, b) => b.home - a.home).map((r) => [r.url, []]));
  for (const t of d.entries) rooms.set(t.room, [...(rooms.get(t.room) || []), t]);
  for (const [url, list] of rooms) if (!list.length) rooms.delete(url);
  const groups = new Map();
  [...d.groups].sort((a, b) => a.id.localeCompare(b.id)).forEach((g, i) => {
    const look = { letter: String.fromCharCode(65 + i % 26), color: GROUP_COLORS[i % GROUP_COLORS.length] };
    for (const m of g.members) groups.set(m.address, look);
  });
  const host = (url) => links.get(url)?.household || new URL(url).host;
  const theaters = (node) => d.entries.filter((t) => t.node === node).length;
  const caches = d.installations.filter((i) => i.cache?.shared).map((i) => i.cache);
  const total = (k) => caches.reduce((n, c) => n + c[k], 0);
  const alerts = [
    ...[...rooms.keys()].filter((url) => !links.get(url)?.connected).map((url) => host(url) + ': not connected, reconnecting'),
    ...d.rooms.filter((r) => r.dropped).map((r) => host(r.url) + ': ' + r.dropped + ' messages dropped at the MRR send limit'),
    ...d.entries.filter((t) => look(t)[1] === 'red').map((t) => t.name + ' (' + t.installation + '): ' + look(t)[0].toLowerCase()),
    ...d.installations.filter((i) => i.age > STALE_MS).map((i) => i.name + ': no update for ' + Math.round(i.age / 1000) + ' s'),
    ...d.installations.filter((i) => i.cache?.shared && i.cache.unreachable)
      .map((i) => i.name + ': cannot connect to ' + i.cache.unreachable + (i.cache.unreachable === 1 ? ' installation' : ' installations')
        + ' (not on one LAN, and no public address with an open port)'),
  ];
  return (
    <div className="st-page">
      <header className="st-row">
        <span className="st-name">Theater network</span>
        <span className="st-totals">
          <b>{d.entries.length}</b> theaters · <b className="st-green">
            {d.entries.filter((t) => t.state === 'playing').length}</b> playing · <b>{rooms.size}</b> {rooms.size === 1 ? 'household' : 'households'}
          · <b>{d.installations.length}</b> installations
        </span>
        <span className="st-clock">{new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}</span>
      </header>
      {!rooms.size && <div className="st-panel st-gray">No theaters are connected to MRR rooms yet.</div>}
      <div className="st-rooms">
        {[...rooms].map(([url, list]) => {
          const link = links.get(url);
          return (
            <div key={url} className="st-panel">
              <div className="st-row st-room">
                <span><span className={link?.connected ? 'st-green' : 'st-yellow'}>●</span> {host(url)}</span>
                <span className="st-gray st-small">
                  {link?.connected ? (link.mode ? link.mode[0].toUpperCase() + link.mode.slice(1) + ' · ' : '') : 'Reconnecting · '}
                  {list.length} {list.length === 1 ? 'theater' : 'theaters'}
                </span>
              </div>
              {list.map((t) => <Theater key={t.address} t={t} group={groups.get(t.address)} since={Math.max(0, now - d.at)} />)}
            </div>
          );
        })}
      </div>
      <div className="st-panel">
        <div className="st-row st-room">
          <span>Installations</span>
          <span className="st-gray st-small">{caches.length
            ? 'Cache network · ' + size(total('used')) + ' of ' + size(total('allocation')) + ' used · ' +
              total('transfers') + (total('transfers') === 1 ? ' transfer' : ' transfers')
            : 'Cache network off'}</span>
        </div>
        <table className="st-installs">
          <thead><tr><th></th><th>Theaters</th><th>Shared titles</th><th>Cache</th><th>Peers</th>
            <th>Up / down</th><th>Transfers</th></tr></thead>
          <tbody>
            {d.installations.map((i) => {
              const c = i.cache?.shared ? i.cache : null, fill = c?.allocation ? Math.min(1, c.used / c.allocation) : 0;
              return (
                <tr key={i.node}>
                  <td><span className={i.age > STALE_MS ? 'st-yellow' : 'st-green'}>●</span> {i.name}
                    <span className="st-gray">{i.node === d.node ? ' (this one)' : ''}
                      {i.age > STALE_MS ? ' · last seen ' + Math.round(i.age / 1000) + ' s ago' : ''}</span></td>
                  <td>{theaters(i.node)}</td>
                  {c ? <>
                    <td>{c.titles}</td>
                    <td><span className="st-meter"><span className={'st-fill st-bg-' + (fill > .95 ? 'yellow' : 'cyan')}
                      style={{ width: Math.round(fill * 1000) / 10 + '%' }} /></span>
                      {size(c.used)} / {c.allocation ? size(c.allocation) : 'none'}</td>
                    <td className={c.peers && !c.unreachable ? '' : 'st-yellow'}>{c.peers}{c.unreachable ? <span className="st-yellow"> ({c.unreachable} cannot connect)</span> : ''}</td>
                    <td>{rate(c.up)} / {rate(c.down)}</td>
                    <td className={c.transfers ? 'st-cyan' : ''}>{c.transfers}</td>
                  </> : <td colSpan={5} className="st-dim">{i.cache ? 'Not sharing' : 'No cache information'}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {(alerts.length > 0 || error) && <div className="st-alert">{[error, ...alerts].filter(Boolean).join(' · ')}</div>}
    </div>
  );
}
