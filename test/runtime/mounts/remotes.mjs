// The fixture servers each library protocol is mounted from, and a retry for
// what needs a moment after mounting.
import { setTimeout as sleep } from 'node:timers/promises';

export const smb = {
  protocol: 'smb',
  host: 'smb-fixture',
  share: '',
  folder: '',
  user: 'guest',
  domain: '',
  password: '',
};
export const nfs = {
  protocol: 'nfs',
  host: 'nfs-fixture',
  export: '',
  folder: '',
  version: 3,
  port: 0,
  mountPort: 0,
};
export const remotes = {
  'smb-ro': { ...smb, share: 'Media', folder: 'Movies' },
  smb: { ...smb, share: 'Writable' },
  nfs: { ...nfs, export: '/tmp/fixture' },
  host: { protocol: 'host', folder: '/Movies', mount: '/' },
  dav: {
    protocol: 'webdav',
    url: 'http://dav-fixture:8080/',
    folder: 'Movies',
    user: '',
    password: '',
  },
  ftp: {
    protocol: 'ftp',
    host: 'nfs-fixture',
    port: 18884,
    folder: 'Movies',
    user: 'test',
    password: 'secret',
  },
  sftp: {
    protocol: 'sftp',
    host: 'nfs-fixture',
    port: 2222,
    folder: 'Movies',
    user: 'test',
    password: 'secret',
    hostKey: process.env.RT2_SFTP_HOST_KEY,
  },
};
export const writable = ['smb', 'nfs', 'host'];
export const retry = async (work, seconds = 30) => {
  for (let i = 0; ; i++) {
    try {
      return await work();
    } catch (e) {
      if (i >= seconds) throw e;
      await sleep(1000);
    }
  }
};
