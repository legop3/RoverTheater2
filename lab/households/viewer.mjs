// The people in each MRR room: one ordinary chat connection per room, logged
// in as that instance's administrator so it can open the room. It records
// every chat message, hidden ones included, and takes orders over HTTP on
// 127.0.0.1:8099 inside its container (the lab driver uses compose exec curl).
import http from 'node:http';
import { io } from 'socket.io-client';
import { immutableJSONPatch } from 'immutable-json-patch';

const rooms = JSON.parse(process.env.LAB_ROOMS).map((r) => ({
  ...r,
  messages: [],
  session: null,
  revision: 0,
  socket: null,
}));

function ack(socket, event, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(event + ' timed out')), 10000);
    socket.emit(event, payload, (response = {}) => {
      clearTimeout(timer);
      if (response.error) reject(Error(event + ': ' + response.error));
      else resolve(response);
    });
  });
}

for (const room of rooms) {
  const socket = io(room.url, { transports: ['websocket'], reconnectionDelay: 500 });
  room.socket = socket;
  socket.on('connect', async () => {
    try {
      await ack(socket, 'nickname:set', { nickname: room.nickname });
      await ack(socket, 'auth:login', {
        username: room.user,
        password: room.password,
        remember: false,
      });
      socket.emit('setMode', { mode: 'open' });
      room.error = null;
    } catch (error) {
      room.error = error.message;
    }
  });
  socket.on('session:sync', (session, revision) => {
    room.session = session;
    room.revision = revision;
  });
  socket.on('session:patch', ({ revision, operations }) => {
    if (room.session && revision === room.revision + 1) {
      room.session = immutableJSONPatch(room.session, operations);
      room.revision = revision;
    } else socket.emit('session:resync');
  });
  socket.on('chat:message', (m) => room.messages.push({ ...m, at: Date.now() }));
}

async function body(req) {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : {};
}

http
  .createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://lab');
      const room = rooms[Number(url.searchParams.get('room') ?? 0)];
      let out;
      if (url.pathname === '/ready')
        out = rooms.map((r) => ({
          url: r.url,
          connected: !!r.socket.connected,
          id: r.socket.id,
          mode: r.session?.mode ?? null,
          error: r.error ?? null,
        }));
      else if (url.pathname === '/session') out = room.session;
      else if (url.pathname === '/messages')
        out = room.messages.slice(Number(url.searchParams.get('since') || 0));
      else if (url.pathname === '/say')
        out = await ack(room.socket, 'chat:send', { text: (await body(req)).text });
      else if (url.pathname === '/mode') {
        room.socket.emit('setMode', { mode: (await body(req)).mode });
        out = { ok: true };
      } else {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out ?? null));
    } catch (error) {
      res
        .writeHead(500, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: error.message }));
    }
  })
  .listen(8099, '127.0.0.1');
