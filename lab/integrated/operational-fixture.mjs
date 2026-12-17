// Test-only MRR transport and directory. The production clients use their
// normal HTTPS directory fetch, Socket.IO spectator handshake and chat.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Server } from 'socket.io';
import { io as client } from 'socket.io-client';

const ports = [8080, 8082];
const rooms = ports.map(port => 'http://11.77.0.100:' + port);
const viewers = new Map();
const directoryPath = '/legop3/multi-roomba-rover-instance-directory/refs/heads/main/directory.json';
const servers = [];
for (const [room, port] of ports.entries()) {
  const server = http.createServer((req, res) => {
    if (req.url === '/lab/source-ip') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ address: req.socket.remoteAddress }));
    } else res.writeHead(404).end();
  });
  const io = new Server(server);
  let revision = 0;
  const roster = () => ({ mode: 'open', users: [...io.sockets.sockets.values()].map(s => ({
    socketId: s.id, userId: s.data.userId, role: s.data.role, nickname: s.data.nickname,
  })) });
  const sync = () => io.emit('session:sync', roster(), ++revision);
  io.on('connection', s => {
    s.data = { userId: randomUUID(), role: 'spectator', nickname: 'Spectator' };
    s.on('nickname:set', (m, ack) => {
      s.data.nickname = String(m?.nickname || 'Spectator').slice(0, 80);
      ack?.({ success: true }); sync();
    });
    s.on('session:setRole', (m, ack) => {
      if (m?.role !== 'spectator') return ack?.({ error: 'Only spectator mode is modeled' });
      s.data.role = m.role; ack?.({ success: true }); sync();
    });
    s.on('session:resync', () => s.emit('session:sync', roster(), revision));
    s.on('chat:send', (m, ack) => {
      if (typeof m?.text !== 'string' || !m.text || m.text.length > 4000)
        return ack?.({ error: 'Invalid chat message' });
      const event = { id: randomUUID(), ts: Date.now(), socketId: s.id,
        userId: s.data.userId, nickname: s.data.nickname, role: s.data.role,
        text: m.text, bot: m.bot === true, hidden: m.hidden === true };
      io.emit('chat:message', event);
      // Logs retain viewer commands and visible replies without duplicating catalogs.
      if (!event.hidden) console.log(JSON.stringify({ room, ...event }));
      ack?.({ success: true });
    });
    s.on('disconnect', sync);
    sync();
  });
  await new Promise(resolve => server.listen(port, '0.0.0.0', resolve));
  servers.push(io);
  for (let i = 0; i < 2; i++) {
    const socket = client('http://127.0.0.1:' + port, { transports: ['websocket'] });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve); socket.once('connect_error', reject);
    });
    await socket.timeout(5000).emitWithAck('nickname:set', { nickname: 'Viewer ' + room + '-' + i });
    await socket.timeout(5000).emitWithAck('session:setRole', { role: 'spectator' });
    viewers.set(room + ':' + i, socket);
  }
}
const directory = https.createServer({
  key: fs.readFileSync(new URL('./key.pem', import.meta.url)), cert: fs.readFileSync('/lab/tls/cert.pem'),
}, (req, res) => {
  if (req.url !== directoryPath) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(rooms.map(url => ({ url }))));
});
await new Promise(resolve => directory.listen(443, '0.0.0.0', resolve));

// The control endpoint is reachable only inside this fixture's container.
// Each instruction is sent by a real, persistent Socket.IO viewer connection.
const control = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/ready') return res.end('ready');
    if (req.method !== 'POST' || req.url !== '/chat') return res.writeHead(404).end();
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 8192) throw Error('Command too large');
    }
    const { room, viewer = 0, text } = JSON.parse(body);
    const socket = viewers.get(room + ':' + viewer);
    if (!socket?.connected || typeof text !== 'string') throw Error('Viewer unavailable');
    const reply = await socket.timeout(5000).emitWithAck('chat:send', { text });
    if (reply?.error) throw Error(reply.error);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});
await new Promise(resolve => control.listen(8099, '127.0.0.1', resolve));
console.log('Operational MRR fixture ready');
