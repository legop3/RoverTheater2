// What the directory hears in presence: playback progress, cache parts and
// storage peers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Rooms } from '../../../server/mrr/connection/rooms.mjs';
import { TheaterDirectory } from '../../../server/mrr/directory/index.mjs';
import { decode, encode } from '../../../server/mrr/envelope.mjs';

test('the status page sees remote playback progress, advanced to now', () => {
  let clock = 1000;
  const store = { config: () => ({ network: { name: 'here' }, theaters: [] }) };
  const rooms = new Rooms({ clock: () => clock });
  const d = new TheaterDirectory('local', { items: new Map() }, store, {
    rooms,
    clock: () => clock,
  });
  const theater = {
    id: 'wren',
    name: 'Wren',
    room: 'https://room.example',
    state: 'playing',
    ready: true,
    available: true,
    current: 'Harbor',
    position: 10,
    duration: 12,
    view: null,
  };
  const advert = (t) => ({
    hidden: true,
    bot: true,
    text: encode('laptop', 'presence', {
      name: 'field-laptop',
      rooms: ['https://room.example'],
      theaters: [t],
    }),
  });
  const hear = (t) => {
    const m = advert(t);
    d.receive(decode(m), m, 'https://room.example');
  };
  hear(theater);
  clock += 1500;
  let s = d.status();
  assert.equal(s.entries[0].position, 11.5);
  assert.deepEqual(
    s.installations.map((x) => [x.name, x.age]),
    [
      ['here', 0],
      ['field-laptop', 1500],
    ],
  );
  clock += 5000;
  assert.equal(d.status().entries[0].position, 12, 'never past the end');
  hear({ ...theater, state: 'paused' });
  clock += 5000;
  assert.equal(d.status().entries[0].position, 10, 'paused theaters stay put');
  d.close();
});

test('each installation advertises its part in the cache network', () => {
  const store = { config: () => ({ network: { name: 'here' }, theaters: [] }) };
  const d = new TheaterDirectory('local', { items: new Map() }, store, { rooms: new Rooms() });
  const mine = {
    shared: true,
    titles: 912,
    used: 67e9,
    allocation: 1e11,
    peers: 1,
    unreachable: [],
    up: 1989,
    down: 10877,
    links: [{ node: 'laptop', in: 1200, out: 0 }],
    receiving: [{ title: 'Sintel', percent: 61 }],
  };
  d.cache = () => mine;
  assert.deepEqual(decode({ hidden: true, bot: true, text: d.snapshot() }).cache, mine);
  const theater = {
    id: 'wren',
    name: 'Wren',
    room: 'https://room.example',
    state: 'idle',
    ready: true,
    available: true,
    current: null,
    position: null,
    duration: null,
    view: null,
  };
  const advert = (cache) => ({
    hidden: true,
    bot: true,
    text: encode('laptop', 'presence', {
      name: 'field-laptop',
      rooms: ['https://room.example'],
      theaters: [theater],
      cache,
    }),
  });
  const m = advert({ ...mine, titles: 3 });
  d.receive(decode(m), m, 'https://room.example');
  assert.deepEqual(
    d.status().installations.map((x) => [x.name, x.cache?.titles]),
    [
      ['here', 912],
      ['field-laptop', 3],
    ],
  );
  d.close();
});

test('one presence carries the storage peer; an installation without theaters never answers chat', () => {
  const room = 'https://room.example',
    peer = '12D3KooW' + 'a'.repeat(44);
  const store = { config: () => ({ mrrUrl: room, network: { name: 'nas box' }, theaters: [] }) };
  const d = new TheaterDirectory('nas', { items: new Map() }, store, { rooms: new Rooms() });
  d.storage = () => ({ peer, free: 5e9, a: [] });
  const mine = decode({ hidden: true, bot: true, text: d.snapshot() });
  assert.deepEqual(
    [mine.kind, mine.theaters, mine.storage],
    ['presence', [], { peer, free: 5e9, a: [] }],
  );
  const heard = [];
  d.onStorage = (p) => heard.push([p.node, p.name, p.peer, p.household]);
  // The same presence with its JSON edited.
  const edit = (json, ...pairs) => {
    for (let i = 0; i < pairs.length; i += 2) json = json.replace(pairs[i], pairs[i + 1]);
    return json;
  };
  const m = {
    hidden: true,
    bot: true,
    socketId: 's',
    text: edit(d.snapshot(), '"node":"nas"', '"node":"other"'),
  };
  d.receive(decode(m), m, room);
  // Another household's storage peer is named by its instance; this household's is not.
  const far = {
    ...m,
    text: edit(
      m.text,
      '"node":"other"',
      '"node":"far"',
      '"home":"' + room + '"',
      '"home":"https://far.example"',
    ),
  };
  d.receive(decode(far), far, room);
  assert.deepEqual(heard, [
    ['other', 'nas box', peer, null],
    ['far', 'nas box', peer, 'far.example'],
  ]);
  assert.equal(d.leader(room), false, 'no theaters here, so no replies here');
  d.close();
});
