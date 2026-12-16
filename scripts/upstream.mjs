// Fetch the exact pinned upstream MRR web UI revision at build time. Only the webui subtree is checked out.

import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
// Validate the immutable revision before using it in Git.
const ref = readFileSync('upstream-revision.txt', 'utf8').trim();
if (!/^[a-f0-9]{40}$/.test(ref)) throw Error('Invalid upstream commit');
// The upstream source is kept separate from first-party theater code.
const cwd = 'upstream/MultiRoombaRover';
mkdirSync(cwd, { recursive: true });
const git = (...args) => execFileSync('git', args, { cwd, stdio: 'inherit' });
// Initialize a sparse checkout only if it does not already exist.
if (!existsSync(cwd + '/.git')) {
  git('init');
  git('remote', 'add', 'origin', 'https://github.com/legop3/MultiRoombaRover.git');
  git('sparse-checkout', 'init', '--cone');
  git('sparse-checkout', 'set', 'webui');
}
// Fetch the pinned commit rather than a moving branch.
git('fetch', '--depth=1', '--filter=blob:none', 'origin', ref);
git('checkout', '--detach', 'FETCH_HEAD');
if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim() !== ref)
  throw Error('Unexpected upstream revision');
