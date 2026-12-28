// A minimal MRR spectator and chat server for an isolated room, and a wait
// for rooms and directories to converge.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server } from 'socket.io';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Wait for asynchronous room and directory convergence.
export async function until(label, fn, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = fn();
    if (value) return value;
    await sleep(50);
  }
  throw Error('Timed out: ' + label);
}
// Provide the minimal MRR spectator/chat transport for an isolated room.
export async function chatRoom() {
  const server = http.createServer(),
    io = new Server(server),
    messages = [];
  let mode = 'open',
    revision = 1,
    users = [],
    // MRR's inter-instance session data: the other instances this one knows.
    interInstances = { profile: { name: 'Fixture' }, instances: [] };
  const session = () => ({ mode, users, interInstances });
  io.on('connection', (s) => {
    s.on('nickname:set', (_, ack) => ack({ success: true }));
    s.on('session:setRole', (_, ack) => ack({ success: true }));
    s.on('session:resync', () => s.emit('session:sync', session(), revision));
    s.on('chat:send', (m, ack) => {
      const event = { ...m, id: randomUUID(), ts: Date.now(), socketId: s.id, role: 'spectator' };
      messages.push(event);
      io.emit('chat:message', event);
      ack({ success: true });
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    messages,
    chat: (text, socketId = 'viewer') =>
      io.emit('chat:message', {
        text,
        id: randomUUID(),
        ts: Date.now(),
        socketId,
        nickname: 'Viewer',
        bot: false,
        hidden: false,
      }),
    users: (next) => {
      users = next;
      io.emit('session:sync', session(), ++revision);
    },
    mode: (v) => {
      mode = v;
      io.emit('session:sync', session(), ++revision);
    },
    knows: (urls) => {
      interInstances = {
        ...interInstances,
        instances: urls.map((url) => ({
          url,
          online: true,
          instance: { publicUrl: url, name: url },
        })),
      };
      io.emit('session:sync', session(), ++revision);
    },
    close: () => new Promise((r) => io.close(r)),
  };
}
