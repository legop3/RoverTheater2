import React,{useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import {PAGE_THEME_OPTIONS,getPageThemeClass} from '@mrr/themes/catalog.js';
import {themeGapClass} from '@mrr/themes/layout.js';
import './style.css';
const uid=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),v=>v.toString(16).padStart(2,'0')).join('');
const bytes=n=>n==null?'—':n>=1e12?(n/1e12).toFixed(2)+' TB':n>=1e9?(n/1e9).toFixed(2)+' GB':(n/1e6).toFixed(1)+' MB';
const time=n=>Number.isFinite(n)?Math.floor(n/60)+':'+String(Math.floor(n%60)).padStart(2,'0'):'—';
async function api(p,o){const r=await fetch('/api/'+p,{...o,headers:{'Content-Type':'application/json'}}),d=await r.json();if(!r.ok)throw Error(d.error||r.statusText);return d;}
const Button=({children,...p})=><button type="button" className="button-dark px-2 py-1 disabled:opacity-50" {...p}>{children}</button>;
const Field=({label,children})=><label className="flex flex-col gap-1 text-sm"><span className="text-slate-300">{label}</span>{children}</label>;
const Input=({value,onChange,...p})=><input className="field-input min-w-0 px-2 py-1" value={value} onChange={e=>onChange(p.type==='number'?Number(e.target.value):e.target.value)} {...p}/>;
const Check=({label,value,onChange})=><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={value} onChange={e=>onChange(e.target.checked)}/>{label}</label>;
const Card=({children,...props})=><CardFrame {...props} bodyClassName="p-2">{children}</CardFrame>;
function Overview({s}){
 if(!s)return <Card title="Connecting">Waiting for backend…</Card>;
 return <>
 <div className="grid grid-cols-2 lg:grid-cols-4 gap-1">{[['Theaters',s.theaters.length],['Available media',s.library.available],['Storage roots',s.library.roots.length],['Uptime',time(s.uptime)]].map(([k,v])=><Card key={k} title={k}><div className="text-2xl font-semibold">{v}</div></Card>)}</div>
 <Card title="Installation" meta="Distributed storage"><div className="grid sm:grid-cols-2 gap-2 text-sm"><div>Mode: {s.headless?'Headless':'Physical playback'}</div><div>Display: {s.display.wayland?'Wayland desktop detected':s.display.x11?'X11 desktop detected':'No logged-in desktop detected'}</div><div>Audio socket: {s.display.audio?'Mapped':'Not mapped'}</div><div>Index: {s.library.scanning?'Scanning':s.library.lastScan?new Date(s.library.lastScan).toLocaleTimeString():'Not scanned'}</div></div>{s.headless&&<p className="mt-2 text-amber-300 text-sm">No desktop session detected. Log in to the theater computer’s graphical desktop; the playback service will detect it automatically. Check desktop service diagnostics if it stays offline.</p>}{s.display.errors?.map((e,i)=><div key={i} className="text-sm text-amber-300 break-all">{e}</div>)}<p className="mt-2 text-slate-400 text-sm">Shared storage is optional. Enable it under Configuration to discover other installations and contribute disk capacity.</p></Card>
 {s.theaters.map(t=><Card key={t.id} title={t.name} meta={t.state} color={t.error?'#f87171':t.state==='playing'?'#22c55e':null}><div className="text-lg break-all">{t.current||'Nothing playing'}</div><div className="mt-2 h-2 rounded bg-neutral-700 overflow-hidden"><div className="bg-sky-500 h-full" style={{width:(t.duration>0?Math.min(100,100*(t.position||0)/t.duration):0)+'%'}}/></div><div className="text-xs text-slate-400">{time(t.position)} / {time(t.duration)} · MRR: {t.mrr.url?(t.mrr.connected?t.mrr.mode||'connected':'disconnected'):'not configured'}</div>{t.prefetch&&<div className="text-sm text-sky-300 mt-2">Preparing next: {t.prefetch}</div>}{t.queue.length>0&&<div className="mt-2 text-sm">Queue: {t.queue.join(', ')}</div>}{t.error&&<div className="text-red-300 text-sm mt-2 break-all">{t.error}</div>}</Card>)}
 <TheaterDirectoryView d={s.theaterDirectory}/>
 <NetworkStatus n={s.network}/>{s.nas&&(s.nas.active||s.nas.error)&&<Card title="NAS cache">{s.nas.active&&<p>Preparing {s.nas.active.name} ({bytes(s.nas.active.size)})</p>}{s.nas.error&&<p className="text-red-300">{s.nas.error}</p>}</Card>}
 <Card title="Storage health">{s.library.roots.map(r=><div key={r.id} className="border-b border-neutral-700 py-2 text-sm"><div className="flex justify-between gap-2"><span>{r.path}</span><span className={r.online?'text-green-400':'text-yellow-300'}>{!r.enabled?'Disabled':r.scanning?'Scanning':r.online?'Online':'Offline / pending'}</span></div><div className="text-slate-400">{r.count??'—'} files · {bytes(r.bytes)} media · {bytes(r.free)} free</div>{r.error&&<div className="text-red-300">{r.error}</div>}</div>)}</Card>
 </>;
}
function TheaterDirectoryView({d}){
 if(!d)return null;
 return <Card title="Theater network" meta={d.entries.length+' theaters'}>
 <p className="text-sm text-slate-400">Chat: !theaters for this room, !theaters all for the network, !play @ADDRESS name to target one theater. Prefix collisions never require renaming a theater.</p>
 {d.entries.map(t=><div key={t.address} className="border-t border-neutral-700 py-2 text-sm"><div className="flex justify-between gap-2"><span className="font-semibold">{t.name}</span><span>{t.available?t.state:'Unavailable'}</span></div><div className="break-all text-slate-400">{t.room} · {t.installation}</div><div className="break-all">Address: @{t.handle} <Button onClick={()=>navigator.clipboard?.writeText('@'+t.handle)}>Copy</Button></div>{t.current&&<div className="break-all">{t.current}</div>}</div>)}
 {d.error&&<p className="text-amber-300 text-sm">Directory: {d.error}</p>}
 {d.rooms.map(r=><div key={r.url} className="text-xs text-slate-400">{r.url} · {r.connected?'Connected':r.error||'Connecting'}</div>)}
 </Card>;
}
function NetworkStatus({n}){
 if(!n)return null;
 return <Card title="Shared storage" meta={n.enabled?(n.shaped?'Bandwidth protected':'Waiting for bandwidth protection'):'Disabled'}>
 <div className="grid sm:grid-cols-3 gap-2 text-sm"><div>Known media: {n.catalogCount}</div><div>Local shared copies: {n.localCount}</div><div>Online peers: {n.peerCount}</div><div>Upload cap: {n.uploadKbps} kbps</div><div>Current upload: {n.bandwidth?.uploadKbps??'—'} kbps</div><div>Current download: {n.bandwidth?.downloadKbps??'—'} kbps</div><div>Activity: {n.activity||'Idle'}</div><div>Connected MRR instances: {n.discovery?.instances.filter(x=>x.connected).length||0}</div></div>
 {n.progress&&<div className="mt-2 text-sm"><div>{n.progress.stage} · {n.progress.name} · {bytes(n.progress.bytes)} / {bytes(n.progress.total)}</div><progress className="w-full" max={n.progress.total||1} value={Math.min(n.progress.total||1,n.progress.bytes||0)}/><div>{n.waitingPlayback||0} playback requests waiting</div></div>}{n.error&&<div className="text-red-300 text-sm">{n.error}</div>}
 {n.stores.map(s=><div key={s.id} className="border-t border-neutral-700 py-2 text-sm"><div>{s.path} · {s.online?'Online':'Offline'}</div><div>{bytes(s.used)} used · {bytes(s.free)} available · {s.connections.length} connections</div>{s.error&&<div className="text-red-300">{s.error}</div>}</div>)}
 {n.peers.map(p=><div key={p.peer} className="border-t border-neutral-700 py-1 text-sm">{p.name} · {p.online?'Online':'Offline'} · {bytes(p.free)} available · {p.route||'Not connected'}</div>)}
 </Card>;
}
function NetworkConfig({n,edit}){
 const update=(id,patch)=>edit({stores:n.stores.map(s=>s.id===id?{...s,...patch}:s)});
 const add=()=>{const slot=Array.from({length:8},(_,i)=>i).find(i=>!n.stores.some(s=>s.slot===i));if(slot!==undefined)edit({stores:[...n.stores,{id:uid(),slot,path:'/media/replicas'+slot,enabled:true,quotaGB:20,minFreeGB:1}]})};
 return <Card title="Distributed storage">
 <div className="grid sm:grid-cols-2 gap-2">
 <Check label="Enable shared storage" value={n.enabled} onChange={enabled=>edit({enabled})}/>
 <Check label="Share indexed original media" value={n.shareOriginals} onChange={shareOriginals=>edit({shareOriginals})}/>
 <Check label="Allow this installation to relay traffic" value={n.relay} onChange={relay=>edit({relay})}/>
 <Field label="Installation name"><Input value={n.name} onChange={name=>edit({name})}/></Field>
 <Field label="Total upload limit (kbps)"><Input type="number" value={n.uploadKbps} onChange={uploadKbps=>edit({uploadKbps})}/></Field>
 <Field label="Desired installations per file"><Input type="number" value={n.replicas} onChange={replicas=>edit({replicas})}/></Field>
 <Field label="Public hostname / IPv4 (optional)"><Input value={n.publicHost} onChange={publicHost=>edit({publicHost})}/></Field>
 </div><p className="text-sm text-slate-400 mt-2">The network automatically discovers MRR instances. Forwarding ports 4001–4008 TCP and UDP is optional but helps peers connect. Each replica location needs a writable dedicated mount; the original files remain unchanged. Capacity is an admission target, not a filesystem hard quota.</p>
 <div className="flex justify-between items-center mt-2"><span>Replica locations</span><Button disabled={n.stores.length>=8} onClick={add}>Add location</Button></div>
 {n.stores.map(s=><div key={s.id} className="grid sm:grid-cols-2 gap-2 py-2 border-t border-neutral-700">
 <Field label="Mounted directory"><Input value={s.path} onChange={path=>update(s.id,{path})}/></Field>
 <Field label="Capacity (GB)"><Input type="number" value={s.quotaGB} onChange={quotaGB=>update(s.id,{quotaGB})}/></Field>
 <Field label="Minimum free disk space (GB)"><Input type="number" value={s.minFreeGB} onChange={minFreeGB=>update(s.id,{minFreeGB})}/></Field>
 <Check label="Enabled" value={s.enabled} onChange={enabled=>update(s.id,{enabled})}/>
 <Button disabled={n.stores.length===1} onClick={()=>edit({stores:n.stores.filter(x=>x.id!==s.id)})}>Remove from network (keep files)</Button>
 </div>)}</Card>;
}
function PlaybackConfig({p,edit}){
 const update=(i,patch)=>edit({streams:p.streams.map((s,j)=>j===i?{...s,...patch}:s)});
 return <Card title="Playback and streams"><div className="grid sm:grid-cols-2 gap-2">
 <Check label="YouTube search and fallback" value={p.youtube} onChange={youtube=>edit({youtube})}/>
 <Check label="Prefetch upcoming shared media" value={p.prefetch} onChange={prefetch=>edit({prefetch})}/>
 <Check label="Allow arbitrary viewer HTTP(S) URLs" value={p.directUrls} onChange={directUrls=>edit({directUrls})}/>
 </div><p className="text-sm text-amber-300 mt-2">Arbitrary URLs are disabled by default: viewers could cause the player to access internal network services. Enable only in a trusted, network-isolated deployment. Configured aliases and YouTube remain available.</p>
 <div className="flex justify-between items-center mt-2"><span>Stream aliases</span><Button onClick={()=>edit({streams:[...p.streams,{name:'',url:''}]})}>Add stream</Button></div>
 {p.streams.map((s,i)=><div key={i} className="grid sm:grid-cols-[1fr_2fr_auto] gap-2 py-1"><Input value={s.name} placeholder="Stream name" onChange={name=>update(i,{name})}/><Input value={s.url} placeholder="https://..." onChange={url=>update(i,{url})}/><Button onClick={()=>edit({streams:p.streams.filter((_,j)=>j!==i)})}>Remove</Button></div>)}</Card>;
}
function ContributionConfig({u,edit}){
 return <Card title="Public media contributions"><div className="grid sm:grid-cols-2 gap-2"><Check label="Accept contributions" value={u.enabled} onChange={enabled=>edit({enabled})}/>
 <Field label="Public HTTPS upload page URL"><Input value={u.publicUrl} onChange={publicUrl=>edit({publicUrl})}/></Field>
 <Field label="Maximum file size (MB)"><Input type="number" value={u.maxFileMB} onChange={maxFileMB=>edit({maxFileMB})}/></Field>
 <Field label="Contribution storage budget (GB)"><Input type="number" value={u.capacityGB} onChange={capacityGB=>edit({capacityGB})}/></Field></div>
 <p className="text-sm text-slate-400 mt-2">Reverse proxy the separate upload port 8081, not the management port 8080. Users can request its link with their theater's contribute command. Uploads are quarantined until approved in the Contributions tab. Configure proxy upload-size limits and HTTPS.</p></Card>;
}
function StorageBrowser({onAdd}){
 const [mode,M]=useState('smb'),[servers,S]=useState([]),[smb,U]=useState({host:'',share:'',folder:'',user:'',password:'',domain:''}),[listing,L]=useState(null),[local,P]=useState('/media'),[busy,B]=useState(false),[err,E]=useState(''),[tested,T]=useState(false);
 const update=patch=>{U(x=>({...x,...patch}));L(null);T(false)};
 async function discover(){try{const d=await api('nas/discover');S(d.servers||[]);if(d.error)E(d.error)}catch(e){E(e.message)}}
 useEffect(()=>{discover()},[]);
 async function browse(next=smb){B(true);E('');T(false);try{const d=await api('nas/browse',{method:'POST',body:JSON.stringify(next)});U(next);L(d.items);T(!!next.share)}catch(e){E(e.message)}finally{B(false)}}
 async function folder(p=local){B(true);E('');T(false);try{const d=await api('setup/folders?path='+encodeURIComponent(p));P(p);L(d);T(true)}catch(e){E(e.message)}finally{B(false)}}
 function switchMode(v){M(v);L(null);T(false);E('');if(v==='local')folder()}
 return <div className="border border-neutral-700 p-3 rounded mt-2">
 <div className="flex gap-2 mb-2"><Button onClick={()=>switchMode('smb')}>Network storage (SMB)</Button><Button onClick={()=>switchMode('local')}>Mounted folder</Button></div>
 {mode==='smb'?<><div className="flex gap-2 flex-wrap"><Button onClick={discover}>Refresh LAN discovery</Button>{servers.filter(x=>x.protocol==='SMB').map(x=><Button key={x.host} onClick={()=>{const v={...smb,host:x.host,share:'',folder:''};U(v);browse(v)}}>{x.name} ({x.host})</Button>)}</div>
 {servers.some(x=>x.protocol==='NFS')&&<p className="text-xs text-slate-400">NFS servers found; NFS currently uses a mounted folder.</p>}
 <div className="grid sm:grid-cols-2 gap-2 my-2">{[['NAS address','host'],['Share (or browse)','share'],['Folder','folder'],['Username (optional)','user'],['Password (optional)','password'],['Domain (optional)','domain']].map(([label,k])=><Field key={k} label={label}><Input type={k==='password'?'password':'text'} value={smb[k]} onChange={v=>update({[k]:v})}/></Field>)}</div>
 <div className="flex gap-2"><Button disabled={busy||!smb.host} onClick={()=>browse()}>Browse / test connection</Button><Button disabled={busy||!smb.share} onClick={()=>browse({...smb,folder:smb.folder.split('/').slice(0,-1).join('/'),...(smb.folder?{}:{share:''})})}>Up</Button></div>
 {Array.isArray(listing)&&<div className="max-h-64 overflow-auto mt-2">{listing.map(x=><button type="button" className="block w-full text-left px-2 py-1 hover:bg-neutral-700" key={x.name} onClick={()=>browse(smb.share?{...smb,folder:[smb.folder,x.name].filter(Boolean).join('/')}:{...smb,share:x.name,folder:''})}>📁 {x.name}</button>)}{!listing.length&&<p className="text-sm">No subfolders.</p>}</div>}
 <Button disabled={!tested||busy||!smb.share} onClick={()=>{onAdd({id:uid(),type:'smb',smb,enabled:true,shareOriginals:false});T(false)}}>Use selected folder</Button>
 </>:<><div className="flex gap-2"><Input value={local} onChange={v=>{P(v);T(false)}}/><Button disabled={busy} onClick={()=>folder()}>Browse / test</Button><Button disabled={local==='/media'||busy} onClick={()=>folder(local.split('/').slice(0,-1).join('/')||'/media')}>Up</Button></div>{listing?.entries?.map(x=><button type="button" className="block w-full text-left px-2 py-1 hover:bg-neutral-700" key={x.path} onClick={()=>folder(x.path)}>📁 {x.name}</button>)}{listing?.entries&&<p className="text-sm">{bytes(listing.free)} free · {listing.writable?'Writable':'Read-only'} · {listing.mounted?'Separate mount':'Subfolder'}</p>}<Button disabled={!tested||busy} onClick={()=>{onAdd({id:uid(),path:local,enabled:true,shareOriginals:false});T(false)}}>Use selected folder</Button></>}
 {busy&&<p>Connecting…</p>}{err&&<p className="text-red-300 text-sm break-all">{err}</p>}{tested&&<p className="text-green-300 text-sm">Folder is accessible.</p>}
 </div>;
}
function Config({c,set,save,busy}){
 const [section,V]=useState('Theaters'),[hw,H]=useState(null),[rooms,R]=useState([]),[probeError,E]=useState('');
 async function probe(){try{H(await api('setup/hardware'))}catch(e){E(e.message)}try{R((await api('setup/instances')).instances)}catch(e){E(e.message)}}
 useEffect(()=>{probe()},[]);
 const edit=(k,id,patch)=>set(x=>({...x,[k]:x[k].map(v=>v.id===id?{...v,...patch}:v)}));
 const remove=(k,id)=>set(x=>({...x,[k]:x[k].filter(v=>v.id!==id)}));
 return <>
 <Card title="Configuration" actions={<Button disabled={busy} onClick={save}>{busy?'Saving…':'Save all changes'}</Button>}><nav className="flex flex-wrap gap-2">{['Theaters','Media folders','Shared storage','Playback','Contributions'].map(x=><button type="button" key={x} className={(section===x?'button-dark':'surface')+' px-3 py-2'} onClick={()=>V(x)}>{x}</button>)}</nav><p className="text-xs text-slate-400 mt-2">Start with a theater and one media folder. Shared storage and public contributions are optional. Save after making changes.</p></Card>
 {section==='Playback'&&<PlaybackConfig p={c.playback} edit={patch=>set(x=>({...x,playback:{...x.playback,...patch}}))}/>}
 {section==='Contributions'&&<ContributionConfig u={c.contributions} edit={patch=>set(x=>({...x,contributions:{...x.contributions,...patch}}))}/>}
 {section==='Shared storage'&&<NetworkConfig n={c.network} edit={patch=>set(x=>({...x,network:{...x.network,...patch}}))}/>}
 {section==='Media folders'&&<Card title="Media sources"><p className="text-sm text-slate-400">Discover SMB servers and browse shares without mounting them. Local and host-mounted folders can also be used. Originals are never changed.</p>
 {c.roots.map(r=><div key={r.id} className="py-2 border-b border-neutral-700"><div className="break-all">{r.type==='smb'?'smb://'+r.smb.host+'/'+r.smb.share+'/'+r.smb.folder:r.path}</div><div className="flex flex-wrap items-center gap-3 mt-1"><Check label="Enabled" value={r.enabled} onChange={enabled=>edit('roots',r.id,{enabled})}/><Check label="Share originals (when network enabled)" value={r.shareOriginals!==false} onChange={shareOriginals=>edit('roots',r.id,{shareOriginals})}/><Button onClick={()=>remove('roots',r.id)}>Remove</Button></div>{r.type==='smb'&&<details className="mt-1 text-sm"><summary>Edit connection</summary><div className="grid sm:grid-cols-2 gap-2">{[['Server','host'],['Share','share'],['Folder','folder'],['Username','user'],['Password','password'],['Domain','domain']].map(([label,k])=><Field key={k} label={label}><Input type={k==='password'?'password':'text'} value={r.smb[k]} onChange={v=>edit('roots',r.id,{smb:{...r.smb,[k]:v}})}/></Field>)}</div></details>}</div>)}
 <StorageBrowser onAdd={root=>set(x=>({...x,roots:[...x.roots,root]}))}/><div className="grid sm:grid-cols-2 gap-2 mt-3"><Field label="NAS playback cache budget (GB)"><Input type="number" value={c.nasCacheGB} onChange={nasCacheGB=>set(x=>({...x,nasCacheGB}))}/></Field><Field label="Scan interval (seconds)"><Input type="number" value={c.scanSeconds} onChange={scanSeconds=>set(x=>({...x,scanSeconds}))}/></Field></div></Card>}
 {section==='Theaters'&&<><Card title="Setup diagnostics" actions={<Button onClick={probe}>Detect devices again</Button>}><div>{hw?.headless?'No desktop detected — log in to the theater computer’s graphical desktop.':hw?'Host display socket detected':'Detecting hardware…'}</div><div>{hw?.outputs.length||0} outputs · {hw?.audio.length||0} audio devices · {rooms.length} MRR instances</div>{[...(hw?.errors||[]),probeError].filter(Boolean).map((e,i)=><p key={i} className="text-amber-300 text-sm break-all">{e}</p>)}</Card>
 <Card title="Theaters" actions={<Button onClick={()=>set(x=>({...x,theaters:[...x.theaters,{id:uid(),name:'Theater '+(x.theaters.length+1),enabled:false,autoplay:true,mrrUrl:'',prefix:'!',screenName:'',screen:0,fullscreen:true,audioDevice:'',volume:75}]}))}>Add theater</Button>}>{c.theaters.map(t=><CardFrame key={t.id} title={t.name} className="mb-2" actions={<Button onClick={()=>remove('theaters',t.id)}>Remove</Button>} bodyClassName="p-2"><div className="grid sm:grid-cols-2 gap-2">
 <Field label="Theater name"><Input value={t.name} onChange={name=>edit('theaters',t.id,{name})}/></Field>
 <Field label="MRR instance"><Input list="mrr-instances" value={t.mrrUrl} placeholder="Select or enter URL" onChange={mrrUrl=>edit('theaters',t.id,{mrrUrl})}/></Field>
 <Field label="Display output"><Input list="display-outputs" value={t.screenName} placeholder="Default screen" onChange={screenName=>edit('theaters',t.id,{screenName})}/></Field>
 <Field label="Audio output"><Input list="audio-outputs" value={t.audioDevice} placeholder="System default" onChange={audioDevice=>edit('theaters',t.id,{audioDevice})}/></Field>
 <Field label="Volume (%)"><Input type="number" value={t.volume} onChange={volume=>edit('theaters',t.id,{volume})}/></Field>
 {['enabled','autoplay','fullscreen'].map(k=><Check key={k} label={k} value={t[k]} onChange={v=>edit('theaters',t.id,{[k]:v})}/>)}
 <details className="text-sm"><summary>Advanced options</summary><Field label="Legacy command prefix"><Input value={t.prefix} onChange={prefix=>edit('theaters',t.id,{prefix})}/></Field><Field label="Fallback display index"><Input type="number" value={t.screen} onChange={screen=>edit('theaters',t.id,{screen})}/></Field></details></div></CardFrame>)}</Card>
 <datalist id="mrr-instances">{rooms.map(x=><option key={x.url} value={x.url}>{x.name}</option>)}</datalist><datalist id="display-outputs">{hw?.outputs.map(x=><option key={x.id} value={x.id}>{x.name}</option>)}</datalist><datalist id="audio-outputs">{hw?.audio.map(x=><option key={x.id} value={x.id}>{x.name}</option>)}</datalist></>}
 <div className="flex justify-end"><Button disabled={busy} onClick={save}>{busy?'Saving…':'Save configuration'}</Button></div>
 </>;
}
function Media(){
 const [q,Q]=useState(''),[offset,O]=useState(0),[d,D]=useState(null),[error,E]=useState(''),[rev,R]=useState(0);
 useEffect(()=>{let live=true;api('media?q='+encodeURIComponent(q)+'&offset='+offset).then(x=>{if(live)D(x)}).catch(e=>{if(live)E(e.message)});return()=>{live=false};},[q,offset,rev]);
 return <Card title="Local media inventory" meta="Read-only" actions={<><Button onClick={()=>R(v=>v+1)}>Refresh</Button><Button onClick={()=>api('rescan',{method:'POST',body:'{}'}).catch(e=>E(e.message))}>Rescan</Button></>}><Input value={q} placeholder="Filter filenames" onChange={v=>{Q(v);O(0)}}/>{error&&<p className="text-red-300">{error}</p>}<p className="text-sm mt-2">{d?.total??'—'} files</p>{d?.items.map((r,i)=><div key={r.rootId+':'+i} className="flex justify-between gap-2 py-1 border-b border-neutral-700 text-sm"><span className="break-all">{r.name}</span><span className="shrink-0 text-slate-400">{bytes(r.size)}</span></div>)}<div className="flex justify-between mt-2"><Button disabled={!offset} onClick={()=>O(Math.max(0,offset-100))}>Previous</Button><Button disabled={!d||offset+100>=d.total} onClick={()=>O(offset+100)}>Next</Button></div></Card>;
}
function Catalog(){
 const [q,Q]=useState(''),[d,D]=useState(null),[offset,O]=useState(0),[err,E]=useState('');
 useEffect(()=>{let live=true;const run=()=>api('catalog?q='+encodeURIComponent(q)+'&offset='+offset).then(x=>{if(live){D(x);E('')}}).catch(e=>{if(live)E(e.message)});run();const t=setInterval(run,5000);return()=>{live=false;clearInterval(t)}},[q,offset]);
 return <Card title="Shared media catalog" meta={d?.total+' unique files'}><Input value={q} onChange={v=>{Q(v);O(0)}} placeholder="Find media"/>{err&&<p>{err}</p>}{d?.items.map(x=><div key={x.cid} className="border-b border-neutral-700 py-2 text-sm"><div className="break-all">{x.name}</div><div className="text-slate-400">{bytes(x.size)} · {x.onlineCopies} online installations · {x.local?'Stored here':'Remote'}</div></div>)}<div className="flex justify-between mt-2"><Button disabled={!offset} onClick={()=>O(Math.max(0,offset-100))}>Previous</Button><Button disabled={!d||offset+100>=d.total} onClick={()=>O(offset+100)}>Next</Button></div></Card>;
}
function ContributionsPage(){
 const [data,D]=useState(null),[error,E]=useState(''),[busy,B]=useState(null);
 async function load(){try{D(await api('contributions'))}catch(e){E(e.message)}}
 useEffect(()=>{load();const t=setInterval(load,5000);return()=>clearInterval(t)},[]);
 async function review(id,action){B(id);E('');try{await api('contributions/review',{method:'POST',body:JSON.stringify({id,action})});await load()}catch(e){E(e.message)}finally{B(null)}}
 return <Card title="Media contributions" meta={data?data.stats.pending+' pending · '+bytes(data.stats.bytes):'Loading'}>
 <p className="text-sm text-slate-400">Approve only media you intend to distribute. Approval adds it to local playback and shared storage when enabled. Rejection deletes the unapproved upload.</p>
 {error&&<p className="text-red-300 break-all">{error}</p>}
 {data?.items.map(x=><div key={x.id} className="border-b border-neutral-700 py-2 flex flex-wrap gap-2 items-center"><div className="flex-1 min-w-0"><div className="break-all">{x.name}</div><div className="text-xs text-slate-400">{bytes(x.size)} · {x.state} · {new Date(x.created).toLocaleString()}</div></div>{x.state==='pending'&&<><a className="button-dark px-2 py-1 text-sm" href={'/api/contributions/file?id='+encodeURIComponent(x.id)} download>Download for review</a><Button disabled={busy!==null} onClick={()=>review(x.id,'approve')}>Approve</Button><Button disabled={busy!==null} onClick={()=>review(x.id,'reject')}>Reject</Button></>}</div>)}
 {data&&!data.items.length&&<p>No contributions yet.</p>}</Card>;
}
function App(){
 const readOnly=location.pathname==='/status';
 const [page,P]=useState('Overview'),[s,S]=useState(null),[c,C]=useState(null),[error,E]=useState(''),[notice,N]=useState(''),[busy,B]=useState(false),[theme,T]=useState(()=>localStorage.getItem('rt2-theme')||'black');
 useEffect(()=>{let live=true,active=false;async function poll(){if(active)return;active=true;try{const x=await api('status');if(live){S(x);E('');}}catch(e){if(live)E(e.message);}finally{active=false;}}poll();const id=setInterval(poll,2000);if(!readOnly)api('config').then(x=>{if(live)C(x)}).catch(e=>{if(live)N(e.message)});return()=>{live=false;clearInterval(id)};},[]);
 async function save(){B(true);N('');try{C(await api('config',{method:'PUT',body:JSON.stringify(c)}));N('Configuration saved.');}catch(e){N('Save failed: '+e.message);}finally{B(false);}}
 return <main className={getPageThemeClass(theme)+' min-h-screen p-1 sm:p-2 text-slate-100'}><div className={'max-w-7xl mx-auto flex flex-col '+themeGapClass}><CardFrame title="RoverTheater2" meta={readOnly?'Status':'Operator'} actions={<select className="field-input" value={theme} onChange={e=>{T(e.target.value);localStorage.setItem('rt2-theme',e.target.value)}}>{PAGE_THEME_OPTIONS.map(t=><option key={t.key} value={t.key}>{t.label}</option>)}</select>}>{!readOnly&&<nav className="flex gap-1 p-1">{['Overview','Configuration','Media','Catalog','Contributions'].map(p=><button key={p} className={(page===p?'button-dark':'surface')+' px-2 py-1 text-sm'} onClick={()=>P(p)}>{p}</button>)}<a className="surface px-2 py-1 text-sm" href="/status">Status page</a></nav>}</CardFrame>{error&&<Card title="Connection error"><span className="text-red-300">{error}</span></Card>}{notice&&<Card title="Configuration">{notice}</Card>}{(readOnly||page==='Overview')&&<Overview s={s}/>}{!readOnly&&page==='Configuration'&&(c?<Config c={c} set={C} save={save} busy={busy}/>:<Card title="Loading">Waiting for configuration…</Card>)}{!readOnly&&page==='Media'&&<Media/>}{!readOnly&&page==='Catalog'&&<Catalog/>}{!readOnly&&page==='Contributions'&&<ContributionsPage/>}<p className="text-xs text-slate-400">Playback requests and controls are in MRR chat.</p></div></main>;
}
createRoot(document.getElementById('root')).render(<App/>);
