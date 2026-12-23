// Private operator application, built from the pinned upstream MRR CardFrame and
// themes. Viewers control playback in MRR chat; this UI sets things up and shows
// what is happening. /status is the theater network page and /status/<id> one
// theater's page (status.jsx).
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { getPageThemeClass } from '@mrr/themes/catalog.js';
import { themeGapClass } from '@mrr/themes/layout.js';
import './style.css';
import { Button, Card, Fail, Tabs, api, post } from './ui.jsx';
import { Overview } from './operator/overview.jsx';
import { TheatersPage } from './operator/theaters.jsx';
import { LibraryPage } from './operator/library.jsx';
import { NetworkPage } from './operator/network.jsx';
import { ActivityPage } from './operator/activity.jsx';
import { SettingsPage } from './operator/settings.jsx';
import { StatusPage, TheaterPage } from './status.jsx';

const PAGES = {
  Overview,
  Theaters: TheatersPage,
  Library: LibraryPage,
  Network: NetworkPage,
  Activity: ActivityPage,
  Settings: SettingsPage,
};
// Pages that edit the configuration wait for it.
const EDITS = new Set(['Theaters', 'Library', 'Network', 'Settings']);

// Owns the configuration draft, status polling and navigation.
function App() {
  // The open page follows the address, so a reload or a link keeps it.
  const [page, open] = useState(() =>
      PAGES[decodeURIComponent(location.hash.slice(1))]
        ? decodeURIComponent(location.hash.slice(1))
        : 'Overview',
    ),
    [status, setStatus] = useState(null),
    [config, setConfig] = useState(null),
    [saved, setSaved] = useState(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true,
      active = false;
    async function poll() {
      if (active) return;
      active = true;
      try {
        const x = await api('status');
        if (live) {
          setStatus(x);
          setError('');
        }
      } catch (e) {
        if (live) setError(e.message);
      } finally {
        active = false;
      }
    }
    poll();
    const id = setInterval(poll, 2000);
    api('config')
      .then((x) => {
        if (live) {
          setConfig(x);
          setSaved(JSON.stringify(x));
        }
      })
      .catch((e) => live && setNotice(e.message));
    return () => {
      live = false;
      clearInterval(id);
    };
  }, []);
  // Persist the draft and replace it with the server-validated configuration.
  async function save(next = config) {
    setBusy(true);
    setNotice('');
    try {
      const value = await post('config', next, 'PUT');
      setConfig(value);
      setSaved(JSON.stringify(value));
    } catch (e) {
      setNotice('Not saved: ' + e.message);
    } finally {
      setBusy(false);
    }
  }
  const setPage = (next) => {
    open(next);
    history.replaceState(null, '', '#' + next);
  };
  const dirty = config && saved !== JSON.stringify(config);
  const Page = PAGES[page];
  const version = status?.updates?.running?.digest?.replace(/^sha256:/, '').slice(0, 12);
  return (
    <main className={getPageThemeClass('black') + ' min-h-screen p-1 sm:p-2 text-slate-100'}>
      <div
        className={
          (page === 'Library' ? '' : 'max-w-7xl mx-auto ') + 'flex flex-col ' + themeGapClass
        }
      >
        <CardFrame
          title={config?.network.name || 'RoverTheater2'}
          meta={version ? 'Version ' + version : 'Operator'}
        >
          <div className="flex flex-wrap items-center justify-between gap-1 p-1">
            <Tabs label="Pages" tabs={Object.keys(PAGES)} value={page} onChange={setPage} />
            <a className="surface px-2 py-1 text-sm" href="/status">
              Status screen ↗
            </a>
          </div>
        </CardFrame>
        <Fail>{error && 'No connection to the theater: ' + error}</Fail>
        {(dirty || notice) && (
          <div className="sticky top-0 z-20 bg-neutral-900 border border-neutral-600 p-2 flex flex-wrap justify-between items-center gap-2">
            {notice ? (
              <span className="text-red-300 break-all">{notice}</span>
            ) : (
              <span>Unsaved changes</span>
            )}
            {dirty && (
              <div className="flex gap-2">
                <Button
                  disabled={busy}
                  onClick={() => {
                    setConfig(JSON.parse(saved));
                    setNotice('');
                  }}
                >
                  Discard
                </Button>
                <Button disabled={busy} onClick={() => save()}>
                  {busy ? 'Saving…' : 'Save changes'}
                </Button>
              </div>
            )}
          </div>
        )}
        {!status && !error ? (
          <Card title="Connecting">Waiting for the theater…</Card>
        ) : EDITS.has(page) && !config ? (
          <Card title="Loading">Loading settings…</Card>
        ) : (
          <Page c={config} set={setConfig} save={save} busy={busy} s={status} navigate={setPage} />
        )}
      </div>
    </main>
  );
}
const theater = location.pathname.match(/^\/status\/([^/]+)$/);
createRoot(document.getElementById('root')).render(
  location.pathname === '/status' ? (
    <StatusPage />
  ) : theater ? (
    <TheaterPage id={decodeURIComponent(theater[1])} />
  ) : (
    <App />
  ),
);
