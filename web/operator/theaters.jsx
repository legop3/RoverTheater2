// Theaters: the home MRR instance, then each theater's screen, sound and autoplay.
import React, { useEffect, useState } from 'react';
import { defaultModes, roomModes } from '../../server/theater/modes.mjs';
import {
  Button,
  Card,
  Check,
  Field,
  Group,
  Input,
  Note,
  Warn,
  api,
  uid,
  listEditor,
} from '../ui.jsx';

const newTheater = (n) => ({
  id: uid(),
  name: 'Theater ' + n,
  requestModes: defaultModes,
  autoplayModes: defaultModes,
  externalRequests: 'ask',
  screenName: '',
  screen: 0,
  fullscreen: true,
  audioDevice: '',
  volume: 100,
  autoplay: true,
  autoplayAudio: false,
});

// Pick from what was detected; a saved choice that is not detected stays selectable.
function Choose({ label, value, onChange, items, none }) {
  return (
    <Field label={label}>
      <select className="field-input" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{none}</option>
        {value && !items.some((x) => x.id === value) && (
          <option value={value}>{value} (not detected)</option>
        )}
        {items.map((x) => (
          <option key={x.id} value={x.id}>
            {x.name}
          </option>
        ))}
      </select>
    </Field>
  );
}

function Modes({ label, value, onChange }) {
  const modes = value ?? defaultModes;
  return (
    <fieldset>
      <legend className="text-sm text-slate-300 mb-1">{label}</legend>
      <div className="flex flex-wrap gap-3">
        {roomModes.map((mode) => (
          <Check
            key={mode}
            label={mode[0].toUpperCase() + mode.slice(1)}
            value={modes.includes(mode)}
            onChange={(on) => onChange(on ? [...modes, mode] : modes.filter((m) => m !== mode))}
          />
        ))}
      </div>
    </fieldset>
  );
}

function Theater({ t, home, live, hw, edit, remove }) {
  const set = (patch) => edit(t.id, patch);
  return (
    <Card
      title={t.name}
      meta={live ? live.state : 'Starting'}
      actions={
        <div className="flex gap-1">
          <a
            className="surface px-2 py-1 text-sm"
            href={'/status/' + encodeURIComponent(t.id)}
            target="_blank"
            rel="noreferrer"
          >
            Status page ↗
          </a>
          <Button onClick={() => remove(t.id)}>Remove</Button>
        </div>
      }
    >
      <Group title="Theater">
        <Field label="Name">
          <Input value={t.name} onChange={(name) => set({ name })} />
        </Field>
      </Group>
      <Group title="Room">
        <Field label="Requests from other rooms">
          <select
            className="field-input"
            value={t.externalRequests || 'ask'}
            onChange={(e) => set({ externalRequests: e.target.value })}
          >
            <option value="ask">Ask viewers here when busy</option>
            <option value="allow">Always allow</option>
            <option value="disabled">Never</option>
          </select>
        </Field>
        {home && (
          <Modes
            label="Viewer requests in modes"
            value={t.requestModes}
            onChange={(requestModes) => set({ requestModes })}
          />
        )}
        {home && (
          <Modes
            label="Autoplay in modes"
            value={t.autoplayModes}
            onChange={(autoplayModes) => set({ autoplayModes })}
          />
        )}
      </Group>
      <Group title="Output">
        <Choose
          label="Display"
          value={t.screenName}
          onChange={(screenName) => set({ screenName })}
          items={hw?.outputs || []}
          none="By index"
        />
        {!t.screenName && (
          <Field label="Display index">
            <Input type="number" min="0" value={t.screen} onChange={(screen) => set({ screen })} />
          </Field>
        )}
        <Choose
          label="Audio output"
          value={t.audioDevice}
          onChange={(audioDevice) => set({ audioDevice })}
          items={hw?.audio || []}
          none="System default"
        />
        <Field label={'Volume ' + t.volume + '%'}>
          <input
            type="range"
            min="0"
            max="100"
            value={t.volume}
            onChange={(e) => set({ volume: Number(e.target.value) })}
          />
        </Field>
        <Check
          label="Fullscreen"
          value={t.fullscreen}
          onChange={(fullscreen) => set({ fullscreen })}
        />
      </Group>
      <Group title="Autoplay">
        <Check
          label="Play random titles when the queue is empty"
          value={t.autoplay}
          onChange={(autoplay) => set({ autoplay })}
        />
        {t.autoplay && (
          <Check
            label="Include audio files"
            value={t.autoplayAudio === true}
            onChange={(autoplayAudio) => set({ autoplayAudio })}
          />
        )}
      </Group>
    </Card>
  );
}

export function TheatersPage({ c, set, s }) {
  const [hw, setHw] = useState(null),
    [errors, setErrors] = useState([]);
  async function detect() {
    const found = [];
    await api('setup/hardware').then(setHw, (e) => found.push(e.message));
    setErrors(found);
  }
  useEffect(() => {
    detect();
  }, []);
  const { edit, remove } = listEditor(set, 'theaters');
  return (
    <>
      <Card title="Home MRR instance">
        <Field label="MRR instance URL">
          <Input
            value={c.mrrUrl}
            placeholder="https://…"
            onChange={(mrrUrl) => set((x) => ({ ...x, mrrUrl }))}
          />
        </Field>
        <Note>
          Every theater here plays in this instance. It is this installation’s household;
          installations on other instances it knows are other households.
        </Note>
      </Card>
      <Card title="Devices" actions={<Button onClick={detect}>Detect again</Button>}>
        <p className="text-sm">
          {!hw
            ? 'Detecting…'
            : hw.headless
              ? 'No desktop session'
              : hw.outputs.length + ' displays'}
          {hw && ' · ' + hw.audio.length + ' audio outputs'}
        </p>
        {[...(hw?.errors || []), ...errors].map((e, i) => (
          <Warn key={i}>{e}</Warn>
        ))}
        {hw?.headless && <Note>Log in to the theater computer’s desktop for playback.</Note>}
      </Card>
      {c.theaters.map((t) => (
        <Theater
          key={t.id}
          t={t}
          home={c.mrrUrl}
          live={s?.theaters.find((x) => x.id === t.id)}
          hw={hw}
          edit={edit}
          remove={remove}
        />
      ))}
      <div>
        <Button
          onClick={() =>
            set((x) => ({ ...x, theaters: [...x.theaters, newTheater(x.theaters.length + 1)] }))
          }
        >
          Add theater
        </Button>
      </div>
    </>
  );
}
