// The private operator API and UI. The operator port must not be exposed beyond
// the operator's own network; cross-origin browser requests are refused.
import path from 'node:path';
import { router, json, sameOrigin, serveAsset, failure } from '../app/http.mjs';
import { reports } from './reports.mjs';
import { recordingRoutes } from './recordings.mjs';
import { settingsRoutes } from './settings.mjs';
import { libraryRoutes } from './library.mjs';
import { activityRoutes } from './activity.mjs';
import { setupRoutes } from './setup.mjs';

// desktop: { status(), hardware() } describes the display side for this process.
export function operatorApi(installation, desktop, dist = path.resolve('dist')) {
  const { network, contributions } = installation;
  const { status, diagnostics } = reports(installation, desktop);
  network.diagnostics = diagnostics;

  // Watch every subsystem's error fields; save the log when it changes.
  installation.diagnosticsTimer = setInterval(
    () =>
      status()
        .then(
          (s) => installation.diagnostics.observe(s),
          (e) => installation.diagnostics.record('diagnostics', e.message),
        )
        .finally(() => installation.diagnostics.save()),
    5000,
  );
  installation.diagnosticsTimer.unref?.();

  const api = router(
    {
      'GET /api/health': () => ({ ok: true }),
      'GET /api/status': status,
      'GET /api/diagnostics': diagnostics,
      // This installation's document and the latest of every other online one.
      'GET /api/diagnostics/all': async () => [
        await diagnostics(),
        ...(await network.peerDiagnostics()),
      ],
      ...recordingRoutes(installation),
      ...settingsRoutes(installation),
      ...libraryRoutes(installation),
      ...activityRoutes(installation),
      ...setupRoutes(desktop),
    },
    ({ req, res, url }) => {
      // Operator uploads: one file per PUT, published on arrival.
      if (url.pathname === '/api/files')
        return contributions.upload(req, res, url.searchParams, true);
      if (url.pathname.startsWith('/api/')) throw failure(404, 'Not found');
      if (!['GET', 'HEAD'].includes(req.method)) throw failure(405, 'Method not allowed');
      return serveAsset(
        req,
        res,
        dist,
        path.extname(url.pathname) ? decodeURIComponent(url.pathname) : 'index.html',
      );
    },
  );

  return (req, res) =>
    req.url.startsWith('/api/') && !sameOrigin(req)
      ? json(res, 403, { error: 'Cross-origin request denied' })
      : api(req, res);
}
