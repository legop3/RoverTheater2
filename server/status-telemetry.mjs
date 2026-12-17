// Bounded request-scoped telemetry. No inferred completion or synthetic samples.
const finite = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
export function stageFor(state) {
  if (/unavailable|failed/i.test(state)) return 'failed';
  if (/waiting for other theaters/i.test(state)) return 'sync';
  if (/buffer/i.test(state)) return 'buffer';
  if (/opening|become ready|starting playback|media ready/i.test(state)) return 'open';
  if (/checking media identity|retaining verified|finalizing/i.test(state)) return 'verify';
  if (/downloading|receiving/i.test(state)) return 'download';
  if (/connecting|storage transfer|media cache|storage capacity|making storage/i.test(state)) return 'connect';
  if (/searching youtube/i.test(state)) return 'search';
  if (/resolving|checking local|verified copy|youtube selection/i.test(state)) return 'resolve';
  return null;
}
export function newTelemetry() { return { events: [], samples: [], previous: null, lastSample: null, stage: null }; }
export function recordStage(t, state, at = Date.now()) {
  if (!t || !state || t.events.at(-1)?.state === state) return;
  t.events.push({ state, at, stage: stageFor(state) });
  if (t.events.length > 24) t.events.shift();
}
export function sampleTelemetry(t, { state, progress, cacheSeconds, speed }, at = Date.now()) {
  recordStage(t, state, at);
  if (t.lastSample !== null && at - t.lastSample < 1000) return;
  t.lastSample = at;
  const stage = stageFor(state);
  const p = progress;
  const counter = finite(p?.bytes) ? p.bytes : null;
  const prev = t.previous;
  let rate = null;
  if (counter !== null && prev && prev.stage === stage && prev.started === p.started &&
      counter >= prev.bytes && at > prev.at) rate = (counter-prev.bytes)*1000/(at-prev.at);
  t.previous = counter === null ? null : { stage, bytes: counter, started: p.started, at };
  if (finite(speed) && ['open','buffer','sync'].includes(stage)) rate = speed;
  t.samples.push({ at, stage, rate, buffer: finite(cacheSeconds) ? cacheSeconds : null });
  t.samples = t.samples.filter(s => s.at >= at-60000).slice(-61);
}
export function telemetryView(t, at = Date.now()) {
  if (!t) return { events: [], samples: [] };
  return { events: t.events.slice(), samples: t.samples.filter(s=>s.at>=at-60000), stage: t.events.at(-1)?.stage || null };
}
// Only compact, validated values travel over the existing room status reports.
export function memberTelemetry(state, progress, buffer) {
  const result = { stage: stageFor(state) };
  if (finite(progress?.bytes) && finite(progress?.total) && progress.total > 0)
    result.percent = Math.min(100, Math.floor(100*progress.bytes/progress.total));
  if (finite(buffer) && buffer <= 604800) result.buffer = Math.round(buffer*10)/10;
  return result;
}
export function validateMemberTelemetry(value) {
  if (!value || !['search','resolve','connect','download','verify','open','buffer','sync','failed',null].includes(value.stage)) return null;
  const result = { stage: value.stage };
  if (finite(value.percent) && value.percent <= 100) result.percent = value.percent;
  if (finite(value.buffer) && value.buffer <= 604800) result.buffer = value.buffer;
  return result;
}
