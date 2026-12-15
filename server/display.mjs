import {statSync,readdirSync,mkdtempSync,chmodSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const isSocket=p=>{try{return statSync(p).isSocket();}catch{return false;}};
const isFile=p=>{try{return statSync(p).isFile();}catch{return false;}};
export function detectDisplay({session='/run/rt-session',x11='/tmp/.X11-unix',socket=isSocket,file=isFile,list=readdirSync}={}){
 const waylandPath=path.join(session,'wayland'),pulsePath=path.join(session,'pulse'),authority=path.join(session,'Xauthority');
 let x=null;
 try{x=list(x11).filter(n=>/^X\d+$/.test(n)&&socket(path.join(x11,n))).sort((a,b)=>Number(a.slice(1))-Number(b.slice(1)))[0]||null;}catch{}
 const wayland=socket(waylandPath),hasX11=!!x&&file(authority),audio=socket(pulsePath);
 return {wayland,x11:hasX11,audio,headless:!wayland&&!hasX11,waylandPath:wayland?waylandPath:null,xDisplay:hasX11?':'+x.slice(1):null,authority:hasX11?authority:null,pulsePath:audio?pulsePath:null};
}
// These are internal native-library settings, not operator environment variables.
export function configureDisplay(display=detectDisplay()){
 const runtime=mkdtempSync(path.join(tmpdir(),'rt2-runtime-'));chmodSync(runtime,0o700);
 process.env.XDG_RUNTIME_DIR=runtime;
 process.env.HOME=runtime;
 for(const key of ['WAYLAND_DISPLAY','DISPLAY','XAUTHORITY','PULSE_SERVER'])delete process.env[key];
 if(display.wayland)process.env.WAYLAND_DISPLAY=display.waylandPath;
 else if(display.x11){process.env.DISPLAY=display.xDisplay;process.env.XAUTHORITY=display.authority;}
 if(display.audio)process.env.PULSE_SERVER='unix:'+display.pulsePath;
 return {...display,cleanup:()=>rmSync(runtime,{recursive:true,force:true})};
}
