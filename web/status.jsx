// /status: the theater network for a screen that stays on (PLAN.md 1.4
// Monitoring item 1). Every installation draws the same picture from the
// theater directory it shares through MRR rooms.
// /status/<theater id>: one theater of this installation, for the laptop
// screen beside its display.
import React, { useEffect, useState } from 'react';
import { api } from './ui.jsx';
import { TheaterBlock } from './theater-block.jsx';
import { bytes } from '../server/theater/view.mjs';

const STALE_MS = 35000;
const size = (n) => (n >= 1e12 ? (n / 1e12).toFixed(1) + ' TB' : Math.round(n / 1e9) + ' GB');

// The status every two seconds; playing positions advance every second between polls.
function useStatus() {
  const [s, setS] = useState(null),
    [error, setError] = useState(''),
    [now, setNow] = useState(Date.now());
  useEffect(() => {
    let live = true;
    const poll = () =>
      api('status')
        .then((x) => {
          if (!live) return;
          setS({ ...x, at: Date.now() });
          setError('');
        })
        .catch((e) => live && setError(e.message));
    poll();
    // A full reload every hour, so a screen left open picks up a new version.
    const fetching = setInterval(poll, 2000),
      ticking = setInterval(() => setNow(Date.now()), 1000),
      reload = setTimeout(() => location.reload(), 3600000);
    return () => {
      live = false;
      clearInterval(fetching);
      clearInterval(ticking);
      clearTimeout(reload);
    };
  }, []);
  return [s, error, now];
}
const advanced = (t, since) =>
  t.position === null || t.state !== 'playing'
    ? t.position
    : Math.min(t.duration ?? Infinity, t.position + since / 1000);
const Message = ({ children }) => (
  <div className="st-page">
    <div className="st-message">{children}</div>
  </div>
);

export function TheaterPage({ id }) {
  const [s, error, now] = useStatus();
  if (!s) return <Message>{error || 'Connecting…'}</Message>;
  const live = s.theaters.find((x) => x.id === id);
  if (!live) return <Message>No theater {id} on this installation</Message>;
  const problems = [
    error,
    live.error,
    live.statusScreenError,
    live.mrr.url && !live.mrr.connected && 'Not connected to MRR, reconnecting',
    live.display.mismatch &&
      'Playing on ' +
        (live.display.actual.join(', ') || 'no display') +
        ', not ' +
        live.display.requested,
  ].filter(Boolean);
  return (
    <div className="st-page st-one">
      <TheaterBlock view={live.view} position={advanced(live, now - s.at)} big />
      {problems.map((p) => (
        <div key={p} className="st-problem">
          {p}
        </div>
      ))}
    </div>
  );
}

// Lines between installations: every connected pair, data moving (from
// Kubo's per-peer rates as either end reports them), and pairs that cannot
// connect. A pair's rates both ways share one label.
function connections(installations) {
  const pair = (a, b) => [a, b].sort().join('|');
  const linked = new Map(),
    flows = new Map();
  for (const a of installations)
    for (const l of a.cache?.links || []) {
      linked.set(pair(a.node, l.node), { from: a.node, to: l.node });
      for (const [from, to, rate] of [
        [a.node, l.node, l.out],
        [l.node, a.node, l.in],
      ]) {
        const key = from + '>' + to;
        if (rate >= 1000)
          flows.set(key, { from, to, rate: Math.max(rate, flows.get(key)?.rate || 0) });
      }
    }
  const blocked = new Map();
  for (const a of installations)
    for (const b of a.cache?.unreachable || [])
      blocked.set(pair(a.node, b), { from: a.node, to: b });
  const labels = new Map();
  for (const f of flows.values()) {
    const k = pair(f.from, f.to);
    labels.set(k, { ...f, flows: [...(labels.get(k)?.flows || []), f] });
  }
  return {
    linked: [...linked.values()],
    flows: [...flows.values()],
    labels: [...labels.values()],
    blocked: [...blocked.values()],
  };
}

// The page's size, for placing the installations.
function useSize() {
  const get = () => [window.innerWidth, window.innerHeight];
  const [size, setSize] = useState(get);
  useEffect(() => {
    const resize = () => setSize(get());
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  return size;
}

// Installations sit on a circle, a household's next to each other, so a line
// between any two never runs along another. Each one's details and theaters
// sit outside the circle, as large as the room beside it allows.
function Network({ d, since }) {
  const [w, h] = useSize();
  // Two installations face each other across a short line; more need a wider circle.
  const rx = w * (d.installations.length > 2 ? 0.17 : 0.1),
    u = Math.max(0.35, Math.min((w / 2 - rx - 48) / 1200, h / 1100, 1));
  const installs = [...d.installations].sort(
    (a, b) => (a.household || '').localeCompare(b.household || '') || a.name.localeCompare(b.name),
  );
  const at = new Map(
    installs.map((i, k) => {
      const angle = Math.PI + (2 * Math.PI * k) / installs.length;
      return [i.node, [w / 2 + rx * Math.cos(angle), h / 2 + h * 0.24 * Math.sin(angle)]];
    }),
  );
  const rooms = new Map(d.rooms.map((x) => [x.household, x]));
  const { linked, flows, labels, blocked } = connections(installs);
  const name = (node) => installs.find((i) => i.node === node)?.name || 'an installation';
  const ends = (a, b) => at.has(a) && at.has(b) && [...at.get(a), ...at.get(b)];
  const line = (key, a, b, className) => {
    const e = ends(a, b);
    return e && <line key={key} className={className} x1={e[0]} y1={e[1]} x2={e[2]} y2={e[3]} />;
  };
  const label = (key, a, b, text, className) => {
    const e = ends(a, b);
    return (
      e && (
        <div
          key={key}
          className={'net-label ' + className}
          style={{ left: (e[0] + e[2]) / 2, top: (e[1] + e[3]) / 2 }}
        >
          {text}
        </div>
      )
    );
  };
  return (
    <div className="net" style={{ '--u': u + 'px' }}>
      <svg className="net-lines">
        {linked.map((l) => line(l.from + l.to, l.from, l.to, 'net-link'))}
        {flows.map((f) => line(f.from + f.to, f.from, f.to, 'net-flow'))}
        {blocked.map((b) => line(b.from + b.to, b.from, b.to, 'net-blocked'))}
      </svg>
      {installs.map((i) => {
        const [x, y] = at.get(i.node),
          left = x < w / 2 - 1;
        const c = i.cache?.shared ? i.cache : null,
          stale = i.age > STALE_MS,
          room = rooms.get(i.household);
        return (
          <React.Fragment key={i.node}>
            <div className="net-node" style={{ left: x, top: y }} />
            <div
              className={'net-info' + (left ? ' net-left' : '') + (stale ? ' net-stale' : '')}
              style={{ left: left ? x - 24 : x + 24, top: y }}
            >
              <span className="net-home">
                {i.household || 'No household'}
                {room && !room.connected && <span className="st-problem"> · reconnecting</span>}
              </span>
              <b>{i.name}</b>
              <span>
                {stale
                  ? 'Not heard from for ' + Math.round(i.age / 1000) + ' s'
                  : c
                    ? size(c.used) + ' of ' + size(c.allocation) + ' cached'
                    : 'Not sharing'}
              </span>
              {c?.receiving?.map((x) => (
                <span key={x.title} className="net-receiving">
                  Receiving {x.title}
                  {x.percent === null ? '' : ' ' + x.percent + '%'}
                </span>
              ))}
              <div className="net-theaters">
                {d.entries
                  .filter((t) => t.node === i.node && t.view)
                  .map((t) => (
                    <TheaterBlock key={t.address} view={t.view} position={advanced(t, since)} />
                  ))}
              </div>
            </div>
          </React.Fragment>
        );
      })}
      {labels.map((l) =>
        label(
          l.from + l.to,
          l.from,
          l.to,
          l.flows.map((f) => bytes(f.rate) + '/s to ' + name(f.to)).join(' · '),
          'net-rate',
        ),
      )}
      {blocked.map((b) => label(b.from + b.to, b.from, b.to, 'Cannot connect', 'st-problem'))}
    </div>
  );
}

export function StatusPage() {
  const [s, error, now] = useStatus();
  if (!s) return <Message>{error || 'Connecting…'}</Message>;
  return (
    <div className="st-page st-network">
      <Network d={s.theaterDirectory} since={Math.max(0, now - s.at)} />
      {error && <div className="st-problem">{error}</div>}
    </div>
  );
}
