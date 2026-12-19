import {createHash} from 'node:crypto';
import {Writable} from 'node:stream';
import {sourceVersion} from './media-catalog.mjs';
import {streamOriginal} from './library-reader.mjs';

// Results are observations of indexed versions. Never use them to authorize a mutation.
export class DuplicateScan {
  constructor(library) {
    this.library = library;
    this.reset();
  }
  reset() {
    this.results = new Map();
    this.status = {state:'idle', checked:0, total:0, skipped:0};
  }
  start(includePending=false) {
    if (this.pending) throw Error('Duplicate scan already running');
    this.reset();
    this.status.includePending = includePending;
    this.controller = new AbortController();
    this.revision = this.library.store.revision;
    this.pending = this.run(this.controller.signal).catch(error => {
      this.status.state = 'failed';
      this.status.error = error.message;
    }).finally(() => { this.pending = null; });
    return this.status;
  }
  close() {
    this.controller?.abort();
    return this.pending;
  }
  async run(signal) {
    const rows = [...new Map(this.library.local().map(row => [row.path,row])).values()];
    if (this.status.includePending) {
      for (const file of this.library.contributions.list()) {
        if (file.state === 'pending')
          rows.push({pendingId:file.id,relative:file.name,size:file.size});
      }
    }
    const sizes = new Map();
    for (const {size} of rows) sizes.set(size,(sizes.get(size)||0)+1);
    const candidates = rows.filter(row => sizes.get(row.size)>1);
    const groups = new Map();
    const allowed = () => this.revision === this.library.store.revision && !signal.aborted;
    this.status.total = candidates.length;
    this.status.state = 'running';
    for (const row of candidates) {
      if (!allowed()) break;
      const hash = createHash('sha256');
      const sink = new Writable({write(chunk, encoding, done) { hash.update(chunk); done(); }});
      try {
        if (row.pendingId) {
          await this.library.contributions.submissions.preview(row.pendingId, async stream => {
            let bytes = 0;
            for await (const chunk of stream) {
              if (!allowed()) throw Error('Scan cancelled');
              bytes += chunk.length;
              hash.update(chunk);
            }
            if (bytes !== row.size) throw Error('Incomplete pending file');
          },signal);
        } else await streamOriginal(this.library,row,sink,{allowed,signal});
        const digest = hash.digest('hex');
        if (!groups.has(digest)) groups.set(digest,[]);
        groups.get(digest).push(row.pendingId ? 'pending:'+row.pendingId : sourceVersion(row));
      } catch (error) {
        this.status.skipped++;
        this.status.error = row.relative + ' — ' + error.message;
      }
      this.status.checked++;
    }
    if (!allowed()) { this.status.state = 'cancelled'; return; }
    for (const [digest,versions] of groups)
      if (versions.length>1) for (const version of versions) this.results.set(version,digest);
    this.status.state = 'complete';
  }
  reviewed(items) {
    if (!this.status.includePending || !this.results.size ||
        this.revision !== this.library.store.revision) return items;
    const groups = new Map();
    const add = (key,label) => {
      const digest = this.results.get(key);
      if (!digest) return;
      if (!groups.has(digest)) groups.set(digest,[]);
      groups.get(digest).push({key,label});
    };
    for (const row of this.library.local()) add(sourceVersion(row),row.name ?? row.relative);
    for (const x of this.library.contributions.list()) if (x.state === 'pending') add('pending:'+x.id,'Pending · '+x.name);
    return items.map(x => {
      if (x.state !== 'pending') return x;
      const key = 'pending:'+x.id;
      const group = groups.get(this.results.get(key));
      if (!group || group.length<2) return x;
      return {...x,duplicate:group.find(entry=>entry.key!==key).label,otherCopies:group.length-1};
    });
  }
  matches(rows) {
    const matches = new Map();
    if (!this.results.size || this.revision !== this.library.store.revision) return matches;
    const groups = new Map();
    for (const row of rows) {
      const digest = this.results.get(sourceVersion(row));
      if (!digest) continue;
      if (!groups.has(digest)) groups.set(digest,new Set());
      groups.get(digest).add(row.path);
    }
    for (const [digest,paths] of groups)
      if (paths.size>1) for (const path of paths) matches.set(path,digest);
    return matches;
  }
}
