// Exercise the room protocol with independent SQLite stores and real mpv
// processes. No physical display or public MRR service is needed.
import { createGroups, startGroups } from './groups/setup.mjs';
import { start } from './groups/start.mjs';
import { control } from './groups/control.mjs';
import { sources } from './groups/sources.mjs';

const g = await createGroups();
try {
  await startGroups(g);
  await start(g);
  await control(g);
  await sources(g);
  console.log(
    'PASS: synchronized readiness, identical media, common start, measured drift correction, coordinated seek/pause, queue advancement, split and independent shuffle',
  );
} catch (e) {
  g.report();
  throw e;
} finally {
  await g.close();
}
