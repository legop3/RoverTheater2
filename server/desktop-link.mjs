import net from 'node:net';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
export const desktopSpawn=(_bin,args,opts)=>spawn(process.execPath,[fileURLToPath(new URL('./desktop-client.mjs',import.meta.url)),...args],opts);
export async function desktopHardware(socketPath='/run/rt-desktop/player.sock'){
 return new Promise(resolve=>{
  let data='',done=false;
  const s=net.createConnection(socketPath);
  const finish=x=>{if(done)return;done=true;s.destroy();resolve(x)};
  const fail=e=>finish({headless:true,wayland:false,x11:false,audioMapped:false,outputs:[],audio:[],errors:['Desktop service: '+String(e.message||e)]});
  s.setTimeout(12000,()=>fail('Timed out'));
  s.setEncoding('utf8');
  s.on('connect',()=>s.write('{"type":"hardware"}\n'));
  s.on('data',chunk=>{data+=chunk;if(data.length>1048576)return fail('Response too large');if(data.includes('\n')){try{const x=JSON.parse(data.split('\n')[0]);if(!Array.isArray(x.outputs)||!Array.isArray(x.audio))throw Error('Invalid response');finish(x)}catch(e){fail(e)}}});
  s.on('error',fail);s.on('close',()=>fail('Disconnected'));
 });
}
