// Private playback worker. The web/storage container never sees the host's
// session directory. Only the mpv worker has desktop access.
import net from 'node:net';
import {readFileSync} from 'node:fs';
import {timingSafeEqual} from 'node:crypto';
import {spawn} from 'node:child_process';
import {detectDisplay,configureDisplay,applyDisplay} from './display.mjs';
import {hardware} from './setup.mjs';
import {mpvArgs} from './player.mjs';
import {isSlateCommand,SLATE_PATH} from './intermission.mjs';
const PORT=17880;
// Loopback only in the shared container network namespace. Authentication
// avoids cross-SELinux-domain Unix socket connectto restrictions and keeps
// unrelated local clients out of the control protocol.
function authenticated(token){
 if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))return false;
 try{const expected=readFileSync('/data/desktop-token','utf8').trim();return /^[a-f0-9]{64}$/.test(expected)&&timingSafeEqual(Buffer.from(token),Buffer.from(expected))}catch{return false}
}
const context=configureDisplay();
const children=new Set();
let hardwareCache=null,hardwareTime=0,probe=null;
function display(){const d=detectDisplay();applyDisplay(d);return d}
async function status(){
 const d=display(),key=JSON.stringify(d);
 if(hardwareCache?.key===key&&Date.now()-hardwareTime<5000)return hardwareCache.value;
 if(!probe)probe=hardware(d).then(x=>{
  // Socket presence alone doesn't prove the session authorizes access.
  const value={...x,wayland:d.wayland,x11:d.x11,audioMapped:d.audio,headless:d.headless};
  hardwareCache={key,value};hardwareTime=Date.now();return value;
 }).finally(()=>{probe=null});
 return probe;
}
function options(a){
 if(!Array.isArray(a)||a.length>20||!a.every(x=>typeof x==='string'&&x.length<600))throw Error('Invalid player options');
 const fixed=new Set(mpvArgs({volume:75,fullscreen:true,screen:0,screenName:'',audioDevice:''}).filter(x=>!/^--(?:screen|fs-screen|volume)=/.test(x)));
 for(const x of a){
  if(fixed.has(x))continue;
  if(/^--(?:screen|fs-screen|volume)=\d{1,3}$/.test(x))continue;
  if(/^--(?:screen-name|fs-screen-name|audio-device)=[^\x00-\x1f\x7f]{1,500}$/.test(x))continue;
  throw Error('Unsupported player option');
 }
 return ['--no-config',...a];
}
function allowedCommand(x){
 if(!x||!Array.isArray(x.command))return false;
 const [verb,...args]=x.command;
 if(verb==='stop')return args.length===0;
 if(verb==='set_property')return args.length===2&&args[0]==='pause'&&typeof args[1]==='boolean';
 if(verb==='osd-overlay'||(verb==='loadfile'&&args[0]===SLATE_PATH))return isSlateCommand(x.command);
 if(verb==='observe_property')return args.length===2&&Number.isInteger(args[0])&&['duration','time-pos','pause','paused-for-cache','media-title'].includes(args[1]);
 if(verb!=='loadfile'||args.length!==4||typeof args[0]!=='string'||args[1]!=='replace'||args[2]!==-1)return false;
 const source=args[0],opts=args[3];
 if(source.length>4000||/[\x00-\x1f\x7f]/.test(source))return false;
 if(!/^https?:\/\//i.test(source)&&!source.startsWith('ytdl://ytsearch1:')&&!/^\/(?:data|media)\//.test(source))return false;
 if(!opts||Object.keys(opts).length!==1||!['','[aid1]asplit[ao][a];[a]showcqt[vo]'].includes(opts['lavfi-complex']))return false;
 return true;
}
const server=net.createServer(socket=>{
 let child=null,buffer='',output='',started=false,waiting=false;
 const send=x=>{if(!socket.destroyed)socket.write(JSON.stringify(x)+'\n')};
 const fail=e=>{send({event:'rt2-error',message:String(e.message||e).slice(0,500)});socket.end()};
 socket.setEncoding('utf8');
 socket.on('error',()=>{});
 socket.on('close',()=>{if(child){child.kill('SIGTERM');const timer=setTimeout(()=>child.kill('SIGKILL'),3000);timer.unref();child.once('close',()=>clearTimeout(timer))}});
 socket.on('data',chunk=>{
  buffer+=chunk;if(buffer.length>1048576){socket.destroy();return}
  let i;while((i=buffer.indexOf('\n'))>=0){
   const line=buffer.slice(0,i);buffer=buffer.slice(i+1);
   let m;try{m=JSON.parse(line)}catch{return fail('Invalid desktop request')}
   if(!started){
    if(waiting||!authenticated(m?.token))return fail('Unauthorized desktop request');
    if(m?.type==='hardware'){waiting=true;void status().then(x=>{send(x);socket.end()},fail);continue}
    if(m?.type!=='play')return fail('Invalid desktop request');
    try{
     const args=options(m.args),d=display();if(d.headless)throw Error('No logged-in desktop session found');
     if(children.size>=32)throw Error('Maximum number of players reached');
     child=spawn('mpv',args,{stdio:['ignore','ignore','pipe','pipe']});children.add(child);started=true;
     child.stderr?.on('data',d=>{const msg=String(d).trim();if(msg)send({event:'rt2-diagnostic',message:msg.slice(-1000)})});
     child.stdio[3].setEncoding('utf8');
     child.stdio[3].on('data',d=>{
      output+=d;if(output.length>1048576)return fail('Player IPC response too large');
      let i;while((i=output.indexOf('\n'))>=0){const line=output.slice(0,i);output=output.slice(i+1);if(!socket.destroyed)socket.write(line+'\n')}
     });
     child.stdio[3].on('error',e=>fail(e));
     child.on('error',fail);
     child.on('close',(code,signal)=>{children.delete(child);if(code!==0)send({event:'rt2-error',message:'mpv exited ('+(code??signal)+')'});socket.end()});
    }catch(e){return fail(e)}
   }else{
    if(!allowedCommand(m))return fail('Unsupported desktop player command');
    if(child?.stdio[3]?.writable)child.stdio[3].write(line+'\n');
   }
  }
 });
});
server.maxConnections=48;
server.listen(PORT,'127.0.0.1',()=>console.log('Desktop playback service ready'));
function shutdown(){for(const c of children)c.kill('SIGTERM');server.close();context.cleanup();setTimeout(()=>process.exit(0),1500).unref()}
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
