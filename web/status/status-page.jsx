// /status: the theater network for a screen that stays on (PLAN.md 1.4
// Monitoring item 1). Every installation draws the same picture from the
// theater directory it shares through MRR rooms.
// /status/<theater id>: one theater of this installation, for the laptop
// screen beside its display.

import React, { useState, useEffect } from 'react';
import { api } from '../ui.jsx';
import { TheaterBlock } from './theater-block.jsx';
import { Network, advanced } from './network.jsx';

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
