// Built-image integration test: exercises real ffmpeg, mpv, the separate upload HTTP service and a local MRR Socket.IO fixture. Does not require a physical screen or public service.

// Runs inside the built image, not the Node-only build stage.
import { createRun } from './image/setup.mjs';
import { upload } from './image/upload.mjs';
import { playback } from './image/playback.mjs';
import { links } from './image/links.mjs';
import { parallel } from './image/parallel.mjs';

const run = await createRun();
try {
  await upload(run);
  await playback(run);
  await links(run);
  await parallel(run);
} finally {
  await run.close();
}
