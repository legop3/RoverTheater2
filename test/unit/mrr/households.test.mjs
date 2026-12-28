// Two installations in one household and one in another, with independent
// queues, using real chat sockets in two rooms.
import test from 'node:test';
import { households } from './households/setup.mjs';
import { discovery } from './households/discovery.mjs';
import { routing } from './households/routing.mjs';
import { questions } from './households/questions.mjs';
import { approval } from './households/approval.mjs';
import { observers } from './households/observers.mjs';

test('two installations in one household, a second household and independent queues using real chat sockets', async () => {
  const h = await households();
  try {
    await discovery(h);
    await routing(h);
    await questions(h);
    await approval(h);
    await observers(h);
  } finally {
    await h.close();
  }
});
