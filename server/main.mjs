// Process entry point: listeners, the desktop session and shutdown.
import http from 'node:http';
import { parseArgs } from 'node:util';
import { Installation } from './installation.mjs';
import { operatorApi } from './operator.mjs';
import { hardware } from './desktop/setup.mjs';
import { configureDisplay, detectDisplay, applyDisplay } from './desktop/display.mjs';
// Internal CLI flags select data directory and listeners; operator settings live in the database.
const { values: args } = parseArgs({
  options: {
    data: { type: 'string', default: '/data' },
    port: { type: 'string', default: '8080' },
    'upload-port': { type: 'string', default: '8081' },
  },
});
// mpv runs as a child of this process in the logged-in desktop session.
const context = configureDisplay();
let display = context,
  lastProbe = 0;
const installation = new Installation(args.data, { headless: display.headless });
const { players } = installation;
installation.diagnostics.capture();
// Follow the desktop session when the user logs in or out.
function refreshDisplay() {
  const d = detectDisplay();
  applyDisplay(d);
  const changed = display.headless !== d.headless;
  display = d;
  players.options.headless = d.headless;
  for (const t of players.items.values()) {
    if (changed && d.headless) {
      t.cancelPrepare();
      t.proc?.kill('SIGTERM');
    }
    t.headless = d.headless;
  }
  return d;
}
const server = http.createServer(
  installation.operatorHandler(
    operatorApi(installation, {
      status: () => ({ headless: display.headless }),
      hardware: () => hardware(refreshDisplay()),
    }),
  ),
);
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
  } catch (error) {
    console.error('Installation shutdown failed', error);
    code = 1;
  } finally {
    clearTimeout(timeout);
    context.cleanup();
    process.exit(code);
  }
}
process.on('SIGTERM', () => shutdown());
process.on('SIGINT', () => shutdown());
try {
  await installation.start(server, Number(args.port), Number(args['upload-port']), () => {
    if (Date.now() - lastProbe > 5000) {
      lastProbe = Date.now();
      refreshDisplay();
    }
  });
  console.log('RoverTheater2 ready');
} catch (error) {
  if (!closing) {
    console.error('Installation startup failed', error);
    await shutdown(1);
  }
}
