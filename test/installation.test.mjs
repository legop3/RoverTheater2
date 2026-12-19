import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Installation} from '../server/installation.mjs';

test('one installation drains library work and closes SQLite exactly once', async t => {
  const data = await mkdtemp(path.join(tmpdir(),'rt2-lifecycle-'));
  t.after(()=>rm(data,{recursive:true,force:true}));
  const services = new Installation(data,{managedChat:true,headless:true});
  const {library,network,pressure,contributions,nas,players,store} = services;
  assert.equal(network.pressure,pressure);
  assert.equal(nas.storage,pressure);
  assert.equal(players.library,library);
  assert.equal(contributions.library,library);
  const gate = Promise.withResolvers();
  library.filesystem = async () => ({});
  library.scan = async () => store.config();
  const job = library.mutate('test', async () => {
    await gate.promise;
    return store.config();
  });
  const closing = services.close();
  assert.equal(closing,services.close());
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(store.config());
  gate.resolve();
  await job;
  await closing;
  assert.throws(()=>store.config(),/closed|not open/i);
  await assert.rejects(services.start(),/already started or stopped/);
});

test('shutdown during initialization waits for the current step and skips later listeners',async t=>{
  const data=await mkdtemp(path.join(tmpdir(),'rt2-startup-'));
  t.after(()=>rm(data,{recursive:true,force:true}));
  const services=new Installation(data,{managedChat:true,headless:true});
  const gate=Promise.withResolvers();
  let listened=false;
  services.pressure.init=async()=>{await gate.promise;assert.ok(services.store.config());};
  services.pressure.listen=async()=>{listened=true;};
  const starting=assert.rejects(services.start(),/shutting down/);
  const stopping=services.close();
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(services.store.config());
  gate.resolve();
  await Promise.all([starting,stopping]);
  assert.equal(listened,false);
  assert.throws(()=>services.store.config(),/closed|not open/i);
});

test('shutdown drains disconnected operator work before closing its store',async t=>{
  const data=await mkdtemp(path.join(tmpdir(),'rt2-operator-'));
  t.after(()=>rm(data,{recursive:true,force:true}));
  const services=new Installation(data,{managedChat:true,headless:true});
  const gate=Promise.withResolvers();
  const handle=services.operatorHandler(async()=>{
    await gate.promise;
    assert.ok(services.store.config());
  });
  const first=handle();
  const closing=services.close();
  let status;
  await handle(null,{writeHead(code){status=code;return this;},end(){}});
  assert.equal(status,503);
  assert.equal(services.requests.size,1);
  gate.resolve();
  await Promise.all([first,closing]);
  assert.equal(services.requests.size,0);
  assert.throws(()=>services.store.config(),/closed|not open/i);
});
