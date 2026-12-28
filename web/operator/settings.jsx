// Settings for the whole installation: its name, software updates, playback
// sources and library scanning.
import React from 'react';
import { Card, Check, Field, Group, Input, Note, Warn, ago, sectionEditor } from '../ui.jsx';

const short = (v) => (v?.digest ? v.digest.replace(/^sha256:/, '').slice(0, 12) : 'unknown');

function Software({ u, y, updates, edit }) {
  const state = !u?.present
    ? 'The updater service is not running. Add it from compose.yaml.'
    : {
        current: 'Up to date',
        available: u.waiting
          ? 'Update found; installs when no request is playing'
          : 'Update available',
        updating: 'Updating',
      }[u.state] || (u.state === 'failed' ? null : 'Not checked yet');
  return (
    <Group title="Software">
      <div className="text-sm">
        <div>
          Version <strong>{short(u?.running)}</strong>
        </div>
        <div className="text-slate-400">
          {state} · checked {ago(u?.checked)}
        </div>
        <Warn>{u?.state === 'failed' && 'Last update failed: ' + u.error}</Warn>
      </div>
      <div className="text-sm">
        <div>
          yt-dlp <strong>{y?.version || 'unknown'}</strong>
        </div>
        <div className="text-slate-400">
          {y?.source === 'managed' ? 'Nightly, updates itself' : 'Built into the image'} · checked{' '}
          {ago(y?.lastCheck)}
        </div>
        <Warn>{y?.error && 'Update failed: ' + y.error}</Warn>
      </div>
      <label className="text-sm flex items-center gap-2 flex-wrap">
        <input
          type="checkbox"
          checked={updates.daily}
          onChange={(e) => edit({ daily: e.target.checked })}
        />{' '}
        Update daily at
        <select
          className="field-input"
          aria-label="Update hour"
          value={updates.hour}
          disabled={!updates.daily}
          onChange={(e) => edit({ hour: Number(e.target.value) })}
        >
          {Array.from({ length: 24 }, (_, h) => (
            <option key={h} value={h}>
              {String(h).padStart(2, '0')}:00
            </option>
          ))}
        </select>
      </label>
      <Note>
        Say <code>update</code> in MRR chat to update now.
      </Note>
    </Group>
  );
}

export function SettingsPage({ c, set, s }) {
  const playback = sectionEditor(set, 'playback');
  return (
    <Card title="Settings">
      <Group title="Installation">
        <Field label="Installation name (unique in the household)">
          <Input
            value={c.network.name}
            onChange={(name) => sectionEditor(set, 'network')({ name })}
          />
        </Field>
        <div className="text-sm self-end">
          Diagnostics:{' '}
          <a className="underline" href="/api/diagnostics" target="_blank" rel="noreferrer">
            /api/diagnostics
          </a>
          , every installation:{' '}
          <a className="underline" href="/api/diagnostics/all" target="_blank" rel="noreferrer">
            /api/diagnostics/all
          </a>
        </div>
      </Group>
      <Group title="Diagnostics recording">
        <Check
          label="Record every installation's diagnostics, for 30 days"
          value={c.diagnostics.record}
          onChange={(record) => sectionEditor(set, 'diagnostics')({ record })}
        />
        <Note>
          One installation records its own diagnostics and every connected installation's, once a
          minute. Read the summary with <code>lab/diagnose.py &lt;address&gt; --recording 7</code>
          {s?.recorder?.days
            ? '. Recorded: ' +
              s.recorder.days +
              ' days, ' +
              (s.recorder.bytes / 1e6).toFixed(0) +
              ' MB.'
            : '.'}
        </Note>
      </Group>
      <Software
        u={s?.updates}
        y={s?.youtubeRuntime}
        updates={c.updates}
        edit={sectionEditor(set, 'updates')}
      />
      <Group title="Playback">
        <Check
          label="Allow YouTube (links, search, fallback for missing titles)"
          value={c.playback.youtube}
          onChange={(youtube) => playback({ youtube })}
        />
      </Group>
    </Card>
  );
}
