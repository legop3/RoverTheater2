// Finds host graphical-session sockets and configures a private runtime environment for native playback programs.

import { statSync, readdirSync, mkdtempSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const isSocket = (p) => {
  try {
    return statSync(p).isSocket();
  } catch {
    return false;
  }
};
const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
// Prefer explicit socket mappings, then discover Wayland, PulseAudio and X11 authorization for this UID.
export function detectDisplay({
  session = '/run/rt-session',
  x11 = '/tmp/.X11-unix',
  hostUsers = '/run/rt-host-users',
  uid = process.getuid?.() ?? 1000,
  socket = isSocket,
  file = isFile,
  list = readdirSync,
} = {}) {
  const host = path.join(hostUsers, String(uid));
  let waylandPath = path.join(session, 'wayland'),
    pulsePath = path.join(session, 'pulse'),
    authority = path.join(session, 'Xauthority');
  // Discover only our own desktop UID; do not pick another logged-in user's session.
  if (!socket(waylandPath)) {
    try {
      const names = list(host)
        .filter((n) => /^wayland-\d+$/.test(n))
        .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)));
      const found = names.find((n) => socket(path.join(host, n)));
      if (found) waylandPath = path.join(host, found);
    } catch {}
  }
  if (!socket(pulsePath)) pulsePath = path.join(host, 'pulse', 'native');
  if (!file(authority)) {
    try {
      const found = list(host)
        .filter((n) => /^xauth_[a-zA-Z0-9_-]+$|^Xauthority$/.test(n))
        .sort()
        .find((n) => file(path.join(host, n)));
      if (found) authority = path.join(host, found);
    } catch {}
  }
  let x = null;
  try {
    x =
      list(x11)
        .filter((n) => /^X\d+$/.test(n) && socket(path.join(x11, n)))
        .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))[0] || null;
  } catch {}
  const wayland = socket(waylandPath),
    hasX11 = !!x && file(authority),
    audio = socket(pulsePath);
  return {
    wayland,
    x11: hasX11,
    audio,
    headless: !wayland && !hasX11,
    waylandPath: wayland ? waylandPath : null,
    xDisplay: hasX11 ? ':' + x.slice(1) : null,
    authority: hasX11 ? authority : null,
    pulsePath: audio ? pulsePath : null,
  };
}
// These are internal native-library settings, not operator environment variables.
// Create a private writable runtime/home directory and set native library environment variables.
export function configureDisplay(display = detectDisplay()) {
  const runtime = mkdtempSync(path.join(tmpdir(), 'rt2-runtime-'));
  chmodSync(runtime, 0o700);
  process.env.XDG_RUNTIME_DIR = runtime;
  process.env.HOME = runtime;
  applyDisplay(display);
  return { ...display, cleanup: () => rmSync(runtime, { recursive: true, force: true }) };
}
// Remove stale display variables before configuring the newly detected session.
export function applyDisplay(display) {
  for (const key of ['WAYLAND_DISPLAY', 'DISPLAY', 'XAUTHORITY', 'PULSE_SERVER'])
    delete process.env[key];
  if (display.wayland) process.env.WAYLAND_DISPLAY = display.waylandPath;
  else if (display.x11) {
    process.env.DISPLAY = display.xDisplay;
    process.env.XAUTHORITY = display.authority;
  }
  if (display.audio) process.env.PULSE_SERVER = 'unix:' + display.pulsePath;
}
