// A library with two local files, one shared file and a network that plays CIDs.
import { Library } from '../../../server/library/library.mjs';

export const library = Object.assign(Object.create(Library.prototype), {
  rows: [
    { relative: 'Example movie.mp4', path: '/media/Example movie.mp4' },
    { relative: 'Kmart channel.m3u', path: '/media/Kmart channel.m3u' },
  ],
  shared: () => [{ name: 'Far away.mkv', cid: 'btest', size: 100 }],
  remoteOriginals: () => [],
  network: { play: async (cid) => ({ path: 'http://127.0.0.1:17777/media/' + cid, cid }) },
});
