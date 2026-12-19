import {createHash} from 'node:crypto';
import {Readable, Writable} from 'node:stream';
import {streamOriginal} from './library-reader.mjs';
import {linkSource} from './media-catalog.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export async function readDigest(library,row,signal,append) {
  const digest = createHash('sha256');
  const block = append && Buffer.allocUnsafe(Math.min(row.size,4*1024*1024));
  let used = 0, offset = 0;
  async function consume(chunk) {
    digest.update(chunk);
    if (!append) return;
    for (let i=0;i<chunk.length;) {
      const size = Math.min(chunk.length-i,block.length-used);
      block.set(chunk.subarray(i,i+size),used);
      used += size;
      i += size;
      if (used === block.length || offset+used === row.size) {
        await append(block.subarray(0,used),offset);
        offset += used;
        used = 0;
      }
    }
  }
  const sink = new Writable({write(chunk,encoding,done) { consume(chunk).then(()=>done(),done); }});
  await streamOriginal(library,row,sink,{signal,allowed:()=>!signal.aborted});
  return digest.digest('hex');
}

// A copy is never enough to authorize removing an original. Verify bytes
// through the destination's normal reader after committing its catalog row.
export async function transferOriginal(library,source,plan,save,signal) {
  const target = await library.filesystem(plan.targetRoot);
  if (!target.root.writable || (plan.targetKey && target.key !== plan.targetKey))
    throw Error('Restore the writable destination library to continue');
  const info = await target.info(plan.targetIdentity);
  const call = (op,params={},options={}) => target.call(op,{
    identity:info.identity, token:plan.token, fileIdentity:plan.fileIdentity,...params,
  },{...options,signal});
  const parts = plan.destination.split('/');
  const name = parts.pop(), folder = parts.join('/');
  const indexed = (id,relative) => library.rows.find(row=>row.root_id===id && row.relative===relative);
  if (!plan.phase) {
    if (plan.directory) throw Error('Select a media file for transfer between libraries');
    const parent = await call('pending-folder',{folder,createFrom:parts.length});
    Object.assign(plan,{targetKey:target.key,targetIdentity:info.identity,parentIdentity:parent.identity,phase:'copying'});
    save();
  }
  if (plan.phase === 'copying') {
    const row = indexed(source.root.id,plan.source);
    if (!row || row.size !== plan.size || row.mtime !== plan.mtime) throw Error('Source changed or offline. Rescan the library.');
    // Journaled blocks were flushed before the offset advanced. A partial
    // unacknowledged tail is overwritten by the next append. Publication
    // hashes the entire staged object against a fresh read of the original.
    const checkpoint = plan.bytes || 0;
    if (checkpoint) {
      const staged = await call('pending-stat');
      if (staged.size < checkpoint || staged.size > row.size)
        throw Error('Staged transfer changed. Original retained.');
    }
    const remaining = row.size-checkpoint;
    const held = remaining ? await library.storage.reservePublication(
      ()=>target.info(info.identity),remaining,{signal}) : null;
    try {
      if (!plan.fileIdentity) {
        plan.fileIdentity = (await call('pending-create')).identity;
        save();
      }
      plan.digest = await readDigest(library,row,signal,async (bytes,offset) => {
        if (offset+bytes.length <= checkpoint) return;
        if (offset < checkpoint) throw Error('Transfer checkpoint is not on a block boundary');
        await call('pending-append',{length:bytes.length,total:row.size,offset,
          minimum:held.minimum,digest:hash(bytes)},{source:Readable.from([bytes]),size:bytes.length});
        plan.bytes = offset+bytes.length;
        save();
      });
      plan.phase = 'publishing';
      save();
    } finally { held?.release(); }
  }
  if (plan.phase === 'publishing') {
    await call('pending-publish',{name,folder,parentIdentity:plan.parentIdentity,digest:plan.digest,size:plan.size});
    plan.phase = 'published';
    save();
  }
  if (plan.phase === 'published') {
    await library.pending;
    await library.scan();
    const row = indexed(target.root.id,plan.destination);
    if (!row || row.size !== plan.size || await readDigest(library,row,signal) !== plan.digest)
      throw Error('Destination verification failed. Original retained.');
    const known = library.store.db.prepare('SELECT cid FROM catalog_content WHERE verified=1 AND hash=? AND size=?')
      .get(plan.digest,plan.size);
    if (known) {
      linkSource(library.store.db,row,known.cid);
      row.cid = known.cid;
    }
    const release = library.storage.beginLibraryChange(source.root,plan.source);
    try {
      signal.throwIfAborted();
      const moved = await source.call('library-relocate',{...plan,action:'trash'},{signal});
      plan.revision = moved.revision;
      plan.phase = 'cleanup';
      save();
    } finally { release(); }
  }
  await call('pending-clean');
  plan.phase = 'finished';
}
