// Theater names said in chat resolve to theaters without guessing.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  theaterAddress,
  theaterHandle,
  displayName,
} from '../../../server/mrr/directory/names.mjs';
import { decode } from '../../../server/mrr/envelope.mjs';
import { resolveTheaters } from '../../../server/chat/resolve.mjs';

// Theater names said in chat: names, fragments, spelling, lists, other rooms.
test('theater names resolve without guessing', () => {
  const room = 'https://venue.example',
    other = 'https://elsewhere.example';
  const entries = [
    { name: 'Main Auditorium', id: 'a', room },
    { name: 'Rooftop Cinema', id: 'b', room },
    { name: 'Basement Cinema', id: 'c', room },
    { name: 'Blue Lounge', id: 'd', room },
    { name: 'Studio 2', id: 'f', room },
    { name: 'Studio 3', id: 'g', room },
    { name: 'Rooftop Cinema', id: 'h', room: other },
    { name: 'Café', id: 'i', room },
    { name: 'Main', id: 'j', node: 'other', room },
    { name: 'Main', id: 'k', node: 'third', room },
  ].map((t) => ({
    node: 'owner',
    ...t,
    address: theaterAddress(t.node || 'owner', t.id),
    handle: theaterHandle(t.node || 'owner', t.id, t.name),
  }));
  const ids = (name, spelling = true) =>
    resolveTheaters(name, room, entries, { spelling }).map((t) => t.id);
  for (const [name, id] of [
    ['auditorium', 'a'],
    ['main aud', 'a'],
    ['rooftop', 'b'],
    ['rooftp', 'b'],
    ['blue louge', 'd'],
    ['2', 'f'],
    ['cafe', 'i'],
    ['rooftop at elsewhere.example', 'h'],
    ['elsewhere.example/rooftop', 'h'],
    [entries[6].address, 'h'],
    [entries[9].handle, 'k'],
  ])
    assert.deepEqual(ids(name), [id], name);
  assert.deepEqual(ids('rooftp', false), [], 'spelling correction only where asked');
  assert.deepEqual(ids('rooftop and lounge'), ['b', 'd']);
  assert.deepEqual(ids('2, 3'), ['f', 'g']);
  // Theaters of several households can be named together.
  assert.deepEqual(ids('lounge and rooftop at elsewhere.example'), ['d', 'h']);
  assert.equal(ids('all and rooftop at elsewhere.example').length, 10);
  assert.deepEqual(ids('lounge and cinema'), [], 'an ambiguous part names nothing');
  assert.equal(ids('all').length, 9);
  assert.ok(resolveTheaters('cinema', room, entries).ambiguous);
  assert.ok(resolveTheaters('main', room, entries).ambiguous);
  for (const name of ['9', 'studio 9', 'rooftop at missing.example', 'nothing'])
    assert.deepEqual(ids(name), [], name);
  assert.equal(displayName(entries[1], entries, room), 'Rooftop Cinema');
  assert.equal(displayName(entries[6], entries, room), 'Rooftop Cinema at elsewhere.example');
  assert.equal(displayName(entries[8], entries, room), entries[8].handle);
  // Another version or a malformed node is ignored.
  for (const text of [
    'not json',
    '{"p":"rt2/5","node":"x","kind":"presence"}',
    '{"p":"rt2/6","node":{},"kind":"presence"}',
  ])
    assert.equal(decode({ hidden: true, bot: true, text }), null);
});
