// Read-only setup helpers for display and audio detection.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
// Convert mpv's audio-device list into stable selectable IDs and friendly labels.
export function parseAudio(text) {
  return [...text.matchAll(/^\s*'([^'\r\n]+)'\s*\((.+)\)\s*$/gm)].map((m) => ({
    id: m[1],
    name: m[2],
  }));
}
// Extract unique output names from wayland-info.
export function parseWayland(text) {
  return [
    ...new Set(
      [...text.matchAll(/^\s*name:\s*['"]?([a-zA-Z0-9_.-]+)['"]?\s*$/gm)].map((m) => m[1]),
    ),
  ].map((id) => ({ id, name: id }));
}
// Extract connected displays from xrandr.
export function parseX11(text) {
  return [...text.matchAll(/^(\S+)\s+connected(?:\s+primary)?\b/gm)].map((m) => ({
    id: m[1],
    name: m[1],
  }));
}
// Run hardware probes concurrently with deadlines and report individual errors without aborting the UI.
export async function hardware(display) {
  const errors = [],
    run = async (bin, args) => {
      try {
        const r = await exec(bin, args, { timeout: 5000, maxBuffer: 1024 * 1024 });
        return r.stdout + '\n' + r.stderr;
      } catch (e) {
        errors.push(bin + ': ' + String(e.stderr || e.message).slice(-300));
        return '';
      }
    };
  const [outputs, audio] = await Promise.all([
    display.wayland ? run('wayland-info', []) : display.x11 ? run('xrandr', ['--query']) : '',
    display.audio ? run('mpv', ['--no-config', '--audio-device=help']) : '',
  ]);
  return {
    headless: display.headless,
    outputs: display.wayland ? parseWayland(outputs) : parseX11(outputs),
    audio: parseAudio(audio),
    errors,
  };
}
