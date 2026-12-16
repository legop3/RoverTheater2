// Adapt the private worker's Unix stream to Theater's existing fd-3 IPC.
import net from 'node:net';
import {readFileSync} from 'node:fs';
const ipc=new net.Socket({fd:3,readable:true,writable:true});
const token=readFileSync('/data/desktop-token','utf8').trim();
const socket=net.createConnection({host:'127.0.0.1',port:17880});
let closed=false;
function finish(code){if(closed)return;closed=true;socket.destroy();ipc.destroy();process.exitCode=code}
socket.on('connect',()=>{
 socket.write(JSON.stringify({type:'play',token,args:process.argv.slice(2)})+'\n');
 ipc.pipe(socket);socket.pipe(ipc);
});
socket.on('error',e=>{console.error('Desktop worker: '+e.message);finish(1)});
ipc.on('error',()=>finish(1));
ipc.on('close',()=>finish(0));
socket.on('close',()=>finish(1));
process.on('SIGTERM',()=>finish(0));
process.on('SIGINT',()=>finish(0));
