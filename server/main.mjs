// Process entry point: listeners, desktop integration and shutdown.
import http from 'node:http';
import { parseArgs } from 'node:util';
import { Installation } from './installation.mjs';
import { operatorApi } from './operator.mjs';
import { hardware } from './desktop/setup.mjs';
import { configureDisplay } from './desktop/display.mjs';
import { desktopHardware, desktopSpawn, initDesktop } from './desktop/link.mjs';
// Internal CLI flags select data directory and listeners; operator settings live in the database.
const { values: args } = parseArgs({
  options: {
    data: { type: 'string', default: '/data' },
    port: { type: 'string', default: '8080' },
    'upload-port': { type: 'string', default: '8081' },
    desktop: { type: 'boolean', default: false },
  },
});
// Choose native or isolated desktop-worker playback according to the Compose entry point.
const nativeDisplay = configureDisplay();
if (args.desktop) await initDesktop();
let display = args.desktop ? await desktopHardware() : nativeDisplay,
  headless = display.headless,
  desktopProbe = null,
  lastDesktopProbe = 0;
const installation = new Installation(args.data, {
  headless, ...(args.desktop ? {spawnProcess:desktopSpawn} : {}),
});
const { players } = installation;
installation.diagnostics.capture();
// Refresh the detected desktop session, updating players when the user logs in or out.
function refreshDesktop() {
  if (!args.desktop) return Promise.resolve(display);
  if (desktopProbe) return desktopProbe;
  desktopProbe = desktopHardware()
    .then((d) => {
      const changed = headless !== d.headless;
      display = d;
      headless = d.headless;
      players.options.headless = headless;
      for (const t of players.items.values()) {
        if (changed && headless) {
          t.cancelPrepare();
          t.proc?.kill('SIGTERM');
        }
        t.headless = headless;
      }
      return d;
    })
    .finally(() => {
      desktopProbe = null;
    });
  return desktopProbe;
}
const server = http.createServer(installation.operatorHandler(operatorApi(installation, {
  status: () => ({ headless, display: { wayland: display.wayland, x11: display.x11,
    audio: args.desktop ? display.audioMapped : display.audio, automatic: args.desktop, errors: display.errors || [] } }),
  hardware: () => args.desktop ? refreshDesktop() : hardware(display),
})));
// An upload is one request, however long it takes; a stalled one is closed.
server.requestTimeout = 0;
server.timeout = 120000;
let closing = false;
async function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  const timeout = setTimeout(() => process.exit(1), 10000);
  try {
    await installation.close();
    await desktopProbe;
  } catch (error) {
    console.error('Installation shutdown failed',error);
    code = 1;
  } finally {
    clearTimeout(timeout);
    nativeDisplay.cleanup();
    process.exit(code);
  }
}
process.on('SIGTERM', () => shutdown());
process.on('SIGINT', () => shutdown());
try {
  await installation.start(server,Number(args.port),Number(args['upload-port']),() => {
    if (args.desktop && Date.now() - lastDesktopProbe > 5000) {
      lastDesktopProbe = Date.now();
      void refreshDesktop().catch(error => console.error('Desktop refresh failed',error));
    }
  });
  console.log('RoverTheater2 ready');
} catch (error) {
  if (!closing) {
    console.error('Installation startup failed',error);
    await shutdown(1);
  }
}
