// Adapt the private worker's Unix stream to Theater's existing fd-3 IPC.
import net from 'node:net';
const ipc=new net.Socket({fd:3,readable:true,writable:true});
const socket=net.createConnection('/run/rt-desktop/player.sock');
let closed=false;
function finish(code){if(closed)return;closed=true;socket.destroy();ipc.destroy();process.exitCode=code}
socket.on('connect',()=>{
 socket.write(JSON.stringify({type:'play',args:process.argv.slice(2)})+'\n');
 ipc.pipe(socket);socket.pipe(ipc);
});
socket.on('error',e=>{console.error('Desktop worker: '+e.message);finish(1)});
ipc.on('error',()=>finish(1));
ipc.on('close',()=>finish(0));
socket.on('close',()=>finish(1));
process.on('SIGTERM',()=>finish(0));
process.on('SIGINT',()=>finish(0));
