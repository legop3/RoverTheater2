// Build the operator and public contribution pages separately, using a pinned upstream MRR source checkout.

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve } from 'node:path';
// Resolve the exact fetched upstream source tree; no vendored copy of CardFrame.
const upstream = resolve('upstream/MultiRoombaRover/webui/src');
// Select the upload-only build output when requested and bridge upstream session/settings imports.
export default defineConfig(({ mode }) => ({
  build:
    mode === 'upload'
      ? { outDir: 'dist-upload', rollupOptions: { input: resolve('upload.html') } }
      : undefined,
  plugins: [
    {
      name: 'mrr-context-bridge',
      enforce: 'pre',
      resolveId(source, importer) {
        if (
          importer?.startsWith(upstream + '/') &&
          /(?:context\/SessionContext\.jsx|settings\/index\.js)$/.test(source)
        )
          return resolve('web/bridge.jsx');
      },
    },
    react(),
    tailwind(),
  ],
  resolve: { alias: { '@mrr': upstream }, dedupe: ['react', 'react-dom', 're-resizable'] },
  server: { proxy: { '/api': 'http://127.0.0.1:8080' } },
}));
