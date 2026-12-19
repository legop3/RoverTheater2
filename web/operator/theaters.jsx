// Theaters: screens, audio, MRR rooms and modes, playback preferences.
import React, { useEffect, useState } from 'react';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { defaultModes, roomModes } from '../../server/theater/modes.mjs';
import { Button, Card, Check, Field, Input, api, uid } from './ui.jsx';

// Viewer sources the player accepts. Arbitrary URLs stay off unless trusted.
function PlaybackPreferences({ p, edit }) {
  return (
    <Card title="Playback preferences">
          <div className="grid sm:grid-cols-2 gap-2">
            <Check
              label="YouTube search and fallback"
              value={p.youtube}
              onChange={(youtube) => edit({ youtube })}
            />
            <Check
              label="Prefetch upcoming shared media"
              value={p.prefetch}
              onChange={(prefetch) => edit({ prefetch })}
            />
            <Check
              label="Allow arbitrary viewer HTTP(S) URLs"
              value={p.directUrls}
              onChange={(directUrls) => edit({ directUrls })}
            />
          </div>
          <p className="text-sm text-amber-300 mt-2">
            Arbitrary URLs are disabled by default: viewers could cause the player to access
            internal network services. Enable only in a trusted, network-isolated deployment.
            Configured aliases and YouTube remain available.
          </p>
    </Card>
  );
}

export function TheatersPage({ c, set, s }) {
  const [hw, H] = useState(null),
    [rooms, R] = useState([]),
    [probeError, E] = useState('');
  async function probe() {
    try {
      H(await api('setup/hardware'));
    } catch (e) {
      E(e.message);
    }
    try {
      R((await api('setup/instances')).instances);
    } catch (e) {
      E(e.message);
    }
  }
  useEffect(() => { probe(); }, []);
  const edit = (k, id, patch) =>
    set((x) => ({ ...x, [k]: x[k].map((v) => (v.id === id ? { ...v, ...patch } : v)) }));
  const remove = (k, id) => set((x) => ({ ...x, [k]: x[k].filter((v) => v.id !== id) }));
  return (
    <>
          <Card title="YouTube support">
            <p className="text-sm">Updates automatically from the official nightly releases.</p>
            <div className="text-sm mt-1">Version: {s?.youtubeRuntime?.version || 'Unknown'}
              {s?.youtubeRuntime?.checking ? ' / Checking for updates' : ''}</div>
            {s?.youtubeRuntime?.lastCheck && <p className="text-xs text-slate-400">
              Last checked {new Date(s.youtubeRuntime.lastCheck).toLocaleString()}
            </p>}
            {s?.youtubeRuntime?.error && <p className="text-amber-300 text-sm">{s.youtubeRuntime.error}. Retaining the existing version.</p>}
          </Card>
      <PlaybackPreferences p={c.playback} edit={(patch) => set((x) => ({ ...x, playback: { ...x.playback, ...patch } }))} />
      <Card
            title="Setup diagnostics"
            actions={<Button onClick={probe}>Detect devices again</Button>}
          >
            <div>
              {hw?.headless
                ? 'No desktop detected / log in to the theater computer’s graphical desktop.'
                : hw
                  ? 'Host display socket detected'
                  : 'Detecting hardware…'}
            </div>
            <div>
              {hw?.outputs.length || 0} outputs · {hw?.audio.length || 0} audio devices ·{' '}
              {rooms.length} MRR instances
            </div>
            {[...(hw?.errors || []), probeError].filter(Boolean).map((e, i) => (
              <p key={i} className="text-amber-300 text-sm break-all">
                {e}
              </p>
            ))}
          </Card>
          <Card
            title="Theaters"
            actions={
              <Button
                onClick={() =>
                  set((x) => ({
                    ...x,
                    theaters: [
                      ...x.theaters,
                      {
                        id: uid(),
                        name: 'Theater ' + (x.theaters.length + 1),
                        enabled: false,
                        autoplay: true,
                        autoplayAudio: false,
                        externalRequests: 'ask',
                        mrrUrl: '',
                        screenName: '',
                        screen: 0,
                        fullscreen: true,
                        audioDevice: '',
                        volume: 100,
                      },
                    ],
                  }))
                }
              >
                Add theater
              </Button>
            }
          >
            {c.theaters.map((t) => (
              <CardFrame
                key={t.id}
                title={t.name}
                className="mb-2"
                actions={<Button onClick={() => remove('theaters', t.id)}>Remove</Button>}
                bodyClassName="p-2"
              >
                <div className="grid sm:grid-cols-2 gap-2">
                  <Field label="Theater name">
                    <Input value={t.name} onChange={(name) => edit('theaters', t.id, { name })} />
                  </Field>
                  <Field label="MRR instance">
                    <Input
                      list="mrr-instances"
                      value={t.mrrUrl}
                      placeholder="Select or enter URL"
                      onChange={(mrrUrl) => edit('theaters', t.id, { mrrUrl })}
                    />
                  </Field>
                  <Field label="Display output">
                    <select
                      className="field-input"
                      value={t.screenName}
                      onChange={(e) => edit('theaters', t.id, { screenName: e.target.value })}
                    >
                      <option value="">Use fallback display index</option>
                      {t.screenName && !hw?.outputs.some((x) => x.id === t.screenName) &&
                        <option value={t.screenName}>{t.screenName} (not detected)</option>}
                      {hw?.outputs.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                    </select>
                    {hw?.outputs.length === 0 && <p className="text-xs text-amber-300">No outputs detected. Check desktop diagnostics.</p>}
                  </Field>
                  <Field label="Audio output">
                    <Input
                      list="audio-outputs"
                      value={t.audioDevice}
                      placeholder="System default"
                      onChange={(audioDevice) => edit('theaters', t.id, { audioDevice })}
                    />
                  </Field>
                  <Field label="Volume (%)">
                    <Input
                      type="number"
                      value={t.volume}
                      onChange={(volume) => edit('theaters', t.id, { volume })}
                    />
                  </Field>
                  {[
                    ['enabled', 'Enable theater'],
                    ['autoplay', 'Autoplay when queue is empty'],
                    ['fullscreen', 'Fullscreen'],
                  ].map(([k, label]) => (
                    <Check
                      key={k}
                      label={label}
                      value={t[k]}
                      onChange={(v) => edit('theaters', t.id, { [k]: v })}
                    />
                  ))}
                  {t.mrrUrl && [['requestModes', 'Accept requests'], ['autoplayModes', 'Allow autoplay']].map(([key, label]) => {
                    const modes = t[key] ?? defaultModes;
                    return (
                      <fieldset key={key}>
                        <legend className="mb-2">{label} in MRR modes</legend>
                        <div className="flex flex-wrap gap-3">
                          {roomModes.map((mode) => (
                            <Check key={mode} label={mode[0].toUpperCase() + mode.slice(1)}
                              value={modes.includes(mode)}
                              onChange={(checked) => edit('theaters', t.id, {
                                [key]: checked ? [...modes, mode] : modes.filter((m) => m !== mode),
                              })} />
                          ))}
                        </div>
                      </fieldset>
                    );
                  })}
                  {t.autoplay && (
                    <div>
                      <Check
                        label="Include audio files in autoplay"
                        value={t.autoplayAudio === true}
                        onChange={(autoplayAudio) => edit('theaters', t.id, { autoplayAudio })}
                      />
                      <p className="text-xs text-slate-400">
                        Audio remains searchable and can still be requested or queued manually.
                      </p>
                    </div>
                  )}
                  <Field label="Requests from other MRR instances">
                    <select className="field-input" value={t.externalRequests || 'ask'}
                      onChange={(e) => edit('theaters', t.id, { externalRequests: e.target.value })}>
                      <option value="ask">Ask local viewers when occupied</option>
                      <option value="allow">Always allow external requests</option>
                      <option value="disabled">Disable external requests</option>
                    </select>
                    <p className="text-xs text-slate-400">Local viewers can always request playback when the MRR mode allows it.</p>
                  </Field>
                  <div className="sm:col-span-2 grid sm:grid-cols-2 gap-2 border-t border-neutral-700 pt-2">
                    <Field label="Fallback display index">
                      <Input
                        type="number"
                        value={t.screen}
                        onChange={(screen) => edit('theaters', t.id, { screen })}
                      />
                    </Field>
                  </div>
                </div>
              </CardFrame>
            ))}
          </Card>
          <datalist id="mrr-instances">
            {rooms.map((x) => (
              <option key={x.url} value={x.url}>
                {x.name}
              </option>
            ))}
          </datalist>
          <datalist id="display-outputs">
            {hw?.outputs.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </datalist>
          <datalist id="audio-outputs">
            {hw?.audio.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </datalist>
    </>
  );
}
