// Minimal MRR transport fixture used exclusively by the isolated integrated acceptance lab.

import http from 'node:http';
import { Server } from 'socket.io';
// Test fixture implements only the documented spectator/chat transport.
// No public MRR service is contacted by this fixture.
const server = http.createServer();
const io = new Server(server);
// Acknowledge spectator setup and rebroadcast only hidden bot announcements.
io.on('connection', (s) => {
  s.on('nickname:set', (_, ack) => ack?.({ success: true }));
  s.on('session:setRole', (_, ack) => ack?.({ success: true }));
  s.on('chat:send', (m, ack) => {
    if (m?.bot !== true || m?.hidden !== true || typeof m.text !== 'string') {
      ack?.({ error: 'Expected hidden bot message' });
      return;
    }
    io.emit('chat:message', { ...m });
    ack?.({ success: true });
  });
});
server.listen(8080, '0.0.0.0');
