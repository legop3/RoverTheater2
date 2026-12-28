// /status: the theater network for a screen that stays on (PLAN.md 1.4
// Monitoring item 1). Every installation draws the same picture from the
// theater directory it shares through MRR rooms.
// /status/<theater id>: one theater of this installation, for the laptop
// screen beside its display.
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from './ui.jsx';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { TheaterBlock } from './theater-block.jsx';

const STALE_MS = 35000;
// Bytes per second as megabits per second, the unit upload limits and
// internet speeds are given in.
const mbps = (n) => {
  const v = (n * 8) / 1e6;
  return v.toFixed(v < 1 ? 2 : v < 10 ? 1 : 0) + ' Mbps';
};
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
      <TheaterBlock view={live.view} position={advanced(live, now - s.at)} />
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

// The page's size, for placing the cards.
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

// Each installation is an MRR card with its theaters' cards inside, against
// the edge of the screen in its direction on a circle around the middle, a
// household's next to each other. Lines run between the cards' inner edges
// through the empty middle.
function Network({ d, since }) {
  const [w, h] = useSize();
  const installs = [...d.installations].sort(
    (a, b) => (a.household || '').localeCompare(b.household || '') || a.name.localeCompare(b.name),
  );
  const m = 16,
    W = Math.round(w * (installs.length > 2 ? 0.26 : 0.32)),
    u = Math.max(0.35, Math.min(W / 1100, 1));
  // Card heights, measured after drawing, keep cards on screen.
  const refs = useRef(new Map()),
    [heights, setHeights] = useState({});
  useLayoutEffect(() => {
    const now = {};
    for (const [node, el] of refs.current) if (el) now[node] = el.offsetHeight;
    if (JSON.stringify(now) !== JSON.stringify(heights)) setHeights(now);
  });
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, Math.max(lo, hi)));
  const box = new Map(
    installs.map((i, k) => {
      const angle = Math.PI + (2 * Math.PI * k) / installs.length,
        dx = Math.cos(angle),
        dy = Math.sin(angle),
        H = heights[i.node] || 0;
      // Where a ray from the middle in this direction meets the screen's edge.
      const tx = Math.abs(dx) > 1e-9 ? (w / 2 - m) / Math.abs(dx) : Infinity,
        ty = Math.abs(dy) > 1e-9 ? (h / 2 - m) / Math.abs(dy) : Infinity;
      let x, y;
      if (tx <= ty) {
        x = dx < 0 ? m : w - m - W;
        y = clamp(h / 2 + dy * tx - H / 2, m, h - m - H);
      } else {
        x = clamp(w / 2 + dx * ty - W / 2, m, w - m - W);
        y = dy < 0 ? m : h - m - H;
      }
      return [i.node, { x, y, H }];
    }),
  );
  // A line between two cards' centers, cut where it leaves each card.
  const centre = (b) => [b.x + W / 2, b.y + b.H / 2];
  const edge = (b, dx, dy) => {
    const [cx, cy] = centre(b),
      t = Math.min(dx ? W / 2 / Math.abs(dx) : Infinity, dy ? b.H / 2 / Math.abs(dy) : Infinity);
    return [cx + dx * t, cy + dy * t];
  };
  const ends = (a, b) => {
    if (!box.has(a) || !box.has(b)) return null;
    const [ax, ay] = centre(box.get(a)),
      [bx, by] = centre(box.get(b));
    return [...edge(box.get(a), bx - ax, by - ay), ...edge(box.get(b), ax - bx, ay - by)];
  };
  // A label at its line's middle, moved down past any label already there.
  const placed = [];
  const spot = (e, rows) => {
    let [x, y] = [(e[0] + e[2]) / 2, (e[1] + e[3]) / 2];
    const tall = rows * 34 * u + 8;
    while (placed.some((p) => Math.abs(p.x - x) < 260 && Math.abs(p.y - y) < (p.tall + tall) / 2))
      y += 8;
    placed.push({ x, y, tall });
    return { left: x, top: y };
  };
  const rooms = new Map(d.rooms.map((r) => [r.household, r]));
  const { linked, flows, labels, blocked } = connections(installs);
  const name = (node) => installs.find((i) => i.node === node)?.name || 'an installation';
  const line = (key, a, b, className) => {
    const e = ends(a, b);
    return e && <line key={key} className={className} x1={e[0]} y1={e[1]} x2={e[2]} y2={e[3]} />;
  };
  const label = (key, a, b, rows, className) => {
    const e = ends(a, b);
    return (
      e && (
        <div key={key} className={'net-label ' + className} style={spot(e, rows.length)}>
          {rows.map((r) => (
            <div key={r}>{r}</div>
          ))}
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
        const c = i.cache?.shared ? i.cache : null,
          stale = i.age > STALE_MS,
          room = rooms.get(i.household),
          b = box.get(i.node);
        return (
          <div
            key={i.node}
            ref={(el) => refs.current.set(i.node, el)}
            className="net-place"
            style={{ left: b.x, top: b.y, width: W }}
          >
            <CardFrame
              title={i.name}
              meta={
                (i.household || 'No household') + (room && !room.connected ? ' · reconnecting' : '')
              }
              className={stale ? 'net-stale' : ''}
              headerClassName="tb-head"
              bodyClassName="net-body"
            >
              <span>
                {stale
                  ? 'Not heard from for ' + Math.round(i.age / 1000) + ' s'
                  : c
                    ? size(c.used) + ' of ' + size(c.allocation) + ' cached'
                    : 'Not sharing'}
              </span>
              {c?.receiving?.map((r) => (
                <span key={r.title} className="net-receiving">
                  Receiving {r.title}
                  {r.percent === null ? '' : ' ' + r.percent + '%'}
                </span>
              ))}
              {d.entries
                .filter((t) => t.node === i.node && t.view)
                .map((t) => (
                  <React.Fragment key={t.address}>
                    <TheaterBlock view={t.view} position={advanced(t, since)} />
                    {t.from && t.view.title && <span>{t.from}</span>}
                  </React.Fragment>
                ))}
            </CardFrame>
          </div>
        );
      })}
      {labels.map((l) =>
        label(
          l.from + l.to,
          l.from,
          l.to,
          l.flows.map((f) => mbps(f.rate) + ' to ' + name(f.to)),
          'net-rate',
        ),
      )}
      {blocked.map((b) => label(b.from + b.to, b.from, b.to, ['Cannot connect'], 'st-problem'))}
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
