// A catalog of another version revokes what the peer offered; copies stay.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { LAYOUT } from '../../../server/network/repository/content.mjs';
import { CATALOG_VERSION } from '../../../server/library/catalog/records.mjs';
import { digest, wav } from './setup.mjs';
export async function versions(s) {
  const { network, library, repo, provider, peer, peerFile } = s;
  // A catalog of another version revokes what that peer offered; copies
  // held here stay.
  const versionFile = '/data/provider/version.wav',
    versionBytes = wav(320_000);
  await fs.writeFile(versionFile, versionBytes);
  const vcid = (await provider.call(['add', ...LAYOUT, versionFile], { timeout: 60000 })).trim();
  const good = await provider.rpc('cat', { arg: peer.catalog });
  good.files.push({
    id: digest('copy'),
    name: 'version.wav',
    size: versionBytes.length,
    mtime: 0,
    cid: vcid,
    copy: true,
  });
  const publish = async (version) => {
    peer.catalog = await provider.call(['add', '--pin=false', '--cid-version=1', '-Q'], {
      input: JSON.stringify({ ...good, version }),
    });
    await network.pullCatalogs();
  };
  await publish(CATALOG_VERSION);
  assert.ok(network.availability().get(vcid)?.has(peer.node));
  for (const version of [CATALOG_VERSION - 1, CATALOG_VERSION + 1]) {
    await publish(version);
    assert.match(peer.error, /another version/);
    assert.ok(!network.availability().get(vcid)?.has(peer.node));
    assert.equal(library.sharedLibrary.originals().length, 0);
    assert.equal(await repo.has(peerFile.cid), true);
    await publish(CATALOG_VERSION);
    assert.ok(network.availability().get(vcid)?.has(peer.node));
    assert.equal(peer.error, null);
  }
  console.log('PASS other catalog versions revoke availability without touching local pins');
}
