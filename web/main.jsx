// Private operator application, built from the pinned upstream MRR CardFrame and
// themes. Viewers control playback in MRR chat; this UI sets things up.
// /status is the same app reduced to a read-only status page.
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { PAGE_THEME_OPTIONS, getPageThemeClass } from '@mrr/themes/catalog.js';
import { themeGapClass } from '@mrr/themes/layout.js';
import './style.css';
import { Button, Card, api, post } from './operator/ui.jsx';
import { Overview } from './operator/home.jsx';
import { TheatersPage } from './operator/theaters.jsx';
import { LibraryPage } from './operator/library.jsx';
import { NetworkPage } from './operator/network.jsx';
import { ActivityPage } from './operator/activity.jsx';

const PAGES = ['Home', 'Theaters', 'Library', 'Network', 'Activity'];

// Own the configuration draft, the saved snapshot, status polling, navigation and theme.
function App() {
  const readOnly = location.pathname === '/status';
  const [page, setPage] = useState('Home'),
    [status, setStatus] = useState(null),
    [config, setConfig] = useState(null),
    [saved, setSaved] = useState(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    [theme, setTheme] = useState(() => localStorage.getItem('rt2-theme') || 'black');
  useEffect(() => {
    let live = true, active = false;
    async function poll() {
      if (active) return;
      active = true;
      try {
        const x = await api('status');
        if (live) { setStatus(x); setError(''); }
      } catch (e) {
        if (live) setError(e.message);
      } finally { active = false; }
    }
    poll();
    const id = setInterval(poll, 2000);
    if (!readOnly) api('config').then((x) => {
      if (live) { setConfig(x); setSaved(JSON.stringify(x)); }
    }).catch((e) => live && setNotice(e.message));
    return () => { live = false; clearInterval(id); };
  }, []);
  // Persist the draft and replace it with the server-validated configuration.
  async function save(next = config) {
    setBusy(true);
    setNotice('');
    try {
      const value = await post('config', next, 'PUT');
      setConfig(value);
      setSaved(JSON.stringify(value));
      setNotice('Changes saved.');
    } catch (e) {
      setNotice('Save failed: ' + e.message);
    } finally { setBusy(false); }
  }
  const dirty = config && saved !== JSON.stringify(config);
  const props = { c: config, set: setConfig, save, busy, s: status, navigate: setPage };
  return (
    <main className={getPageThemeClass(theme) + ' min-h-screen p-1 sm:p-2 text-slate-100'}>
      <div className={'max-w-7xl mx-auto flex flex-col ' + themeGapClass}>
        <CardFrame title="RoverTheater2" meta={readOnly ? 'Status' : 'Operator'} actions={
          <select className="field-input" value={theme} onChange={(e) => {
            setTheme(e.target.value);
            localStorage.setItem('rt2-theme', e.target.value);
          }}>{PAGE_THEME_OPTIONS.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}</select>}>
          {!readOnly && <nav className="flex flex-wrap gap-1 p-1">
            {PAGES.map((p) => <button key={p} className={(page === p ? 'button-dark' : 'surface') + ' px-2 py-1 text-sm'}
              onClick={() => setPage(p)}>{p}</button>)}
            <a className="surface px-2 py-1 text-sm" href="/status">Status page</a>
          </nav>}
        </CardFrame>
        {error && <Card title="Connection error"><span className="text-red-300">{error}</span></Card>}
        {notice && <Card title="Configuration">{notice}</Card>}
        {!readOnly && dirty && <div className="sticky top-0 z-20 bg-neutral-900 border border-neutral-600 p-2 flex justify-between items-center gap-2">
          <span>Unsaved changes</span>
          <div className="flex gap-2">
            <Button disabled={busy} onClick={() => setConfig(JSON.parse(saved))}>Discard</Button>
            <Button disabled={busy} onClick={() => save()}>{busy ? 'Saving…' : 'Save changes'}</Button>
          </div>
        </div>}
        {(readOnly || page === 'Home') && <Overview s={status} c={config} navigate={readOnly ? null : setPage} />}
        {!readOnly && page === 'Activity' && <ActivityPage s={status} />}
        {!readOnly && ['Theaters', 'Library', 'Network'].includes(page) && (!config
          ? <Card title="Loading">Waiting for configuration…</Card>
          : page === 'Theaters' ? <TheatersPage {...props} />
          : page === 'Library' ? <LibraryPage {...props} />
          : <NetworkPage {...props} />)}
        <p className="text-xs text-slate-400">Playback requests and controls are in MRR chat.</p>
      </div>
    </main>
  );
}
createRoot(document.getElementById('root')).render(<App />);
