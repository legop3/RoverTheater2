// Two installations of one household and one of another, with real chat
// sockets in two rooms: three stores, players and directories on a fake clock.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../../../server/app/store.mjs';
import { Players } from '../../../../server/theater/player/players.mjs';
import { Rooms } from '../../../../server/mrr/connection/rooms.mjs';
import { newTheater } from '../../../../server/app/config.mjs';
import { TheaterDirectory } from '../../../../server/mrr/directory/index.mjs';
import { chatRoom } from '../chat-room.mjs';

export async function households() {
  const rooms = [await chatRoom(), await chatRoom()],
    dirs = [],
    stores = [],
    players = [],
    folders = [];
  const changes = [];
  const library = {
    local: () => [
      { relative: 'clip.mp4', path: '/media/clip.mp4' },
      { relative: 'A/Live/one.mp4', path: '/media/A/Live/one.mp4' },
      { relative: 'B/Live/two.mp4', path: '/media/B/Live/two.mp4' },
    ],
    shared: () => [],
    available: () => [],
    peerChanged: (locations) => changes.push(locations),
  };
  const h = {
    now: Date.now(),
    rooms,
    dirs,
    stores,
    players,
    changes,
    visible: (r) => r.messages.filter((m) => !m.hidden),
    queue: (t) => players[Number(t.node.slice(4))].items.get(t.id).queue,
    count: (t) => h.queue(t).length,
    async close() {
      for (const d of dirs) {
        d.close();
        d.rooms.close();
      }
      for (const p of players) p.close();
      for (const s of stores) s.close();
      await Promise.all(rooms.map((r) => r.close()));
      await Promise.all(folders.map((d) => fs.rm(d, { recursive: true, force: true })));
    },
  };
  try {
    rooms[0].knows([rooms[1].url]);
    rooms[1].knows([rooms[0].url]);
    const layouts = [
      [
        { name: 'Main', room: 0 },
        { name: 'Upstairs', room: 0 },
      ],
      [{ name: 'Main', room: 0 }],
      [{ name: 'Cinema', room: 1 }],
    ];
    for (const [i, layout] of layouts.entries()) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-multi-'));
      folders.push(dir);
      const store = new Store(dir);
      stores.push(store);
      const c = store.config();
      c.network.name = 'Host ' + i;
      c.network.enabled = false;
      c.mrrUrl = rooms[layout[0].room].url;
      c.theaters = layout.map((x) => ({
        ...newTheater(),
        name: x.name,
        enabled: true,
        autoplay: false,
      }));
      store.saveConfig(c);
      const mrr = new Rooms({ clock: () => h.now, home: () => store.config().mrrUrl });
      const p = new Players(library, store, { headless: false, rooms: mrr });
      players.push(p);
      p.apply(c);
      const d = new TheaterDirectory('node' + i, p, store, {
        rooms: mrr,
      });
      dirs.push(d);
    }
  } catch (e) {
    await h.close();
    throw e;
  }
  return h;
}
