// Trusted, local-only mpv intermission artwork. No browser or additional player.
export const SLATE_PATH='/app/server/intermission.png';
export const SLATE_OPTIONS={'lavfi-complex':'','image-display-duration':'inf'};
export const OVERLAY_ID=710;
const safe=(s,n)=>Array.from(String(s??'').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\\/g,'／').replace(/{/g,'｛').replace(/}/g,'｝')).slice(0,n).join('');
const rect=(x,y,w,h,c)=>'{\\an7\\pos('+x+','+y+')\\bord0\\shad0\\1c&H'+c+'&\\p1}m 0 0 l '+w+' 0 '+w+' '+h+' 0 '+h+'{\\p0}';
const text=(x,y,size,c,s,bold=false,align=5)=>'{\\an'+align+'\\pos('+x+','+y+')\\fnDejaVu Sans\\fs'+size+'\\bord0\\shad0\\1c&H'+c+'&\\b'+(bold?1:0)+'}'+s;
function wrap(s,limit=32){
 const words=s.split(/\s+/),lines=[];let line='';
 for(let word of words){
  while(Array.from(word).length>limit){if(line){lines.push(line);line=''}const a=Array.from(word);lines.push(a.slice(0,limit).join(''));word=a.slice(limit).join('')}
  if(!word)continue;
  if(line&&Array.from(line+' '+word).length>limit){lines.push(line);line=word}else line+=(line?' ':'')+word;
 }
 if(line)lines.push(line);
 if(lines.length>2){lines.length=2;lines[1]=Array.from(lines[1]).slice(0,limit-1).join('')+'…'}
 return lines;
}
export function slateOverlay({config,name,next,remaining=0,preparing=false,idle=false,phase=0}){
 const style=config.style,accent=style==='cinema'?'86CFEA':style==='countdown'?'EBD88C':'D3D3D3',white='F4F1EA',muted='AEA9A0';
 const heading=idle?'WELCOME':preparing?'GETTING READY':'INTERMISSION';
 const status=idle?'Waiting for the next request':preparing?'Preparing the next title'+'.'.repeat(1+phase%3):remaining>0?'Starting in '+remaining+'s':'Starting shortly';
 const lines=[rect(0,0,1280,720,style==='cinema'?'21130F':style==='countdown'?'241A12':'151515')];
 if(style==='cinema'){
  // Subtle concentric stage panels, letterbox edges and warm marquee accents.
  lines.push(rect(36,36,1208,648,'301E16'),rect(40,40,1200,640,'21130F'),rect(0,0,1280,24,'080706'),rect(0,696,1280,24,'080706'),rect(500,172,280,3,accent));
  for(let i=0;i<7;i++)lines.push(rect(552+i*28,560,8,8,i===phase%7?accent:'57453A'));
 }else if(style==='countdown'){
  lines.push(rect(80,90,1120,2,'524030'),rect(80,630,1120,2,'524030'));
 }else lines.push(rect(585,176,110,2,accent));
 lines.push(text(640,116,25,accent,safe(name,55),true),text(640,220,style==='countdown'?29:52,white,heading,true));
 if(style==='countdown'&&remaining>0&&!preparing&&!idle)lines.push(text(640,310,94,accent,String(remaining),true));
 else if(config.showNext&&next){
  lines.push(text(640,290,19,accent,'UP NEXT',true));
  wrap(safe(next,100),34).forEach((line,i)=>lines.push(text(640,340+i*42,36,white,line,true)));
 }else lines.push(text(640,340,30,white,idle?'The theater is open':'Enjoy a brief intermission'));
 if(style==='countdown'&&remaining>0&&!preparing&&!idle&&config.showNext&&next)wrap(safe(next,88),42).forEach((line,i)=>lines.push(text(640,398+i*30,26,white,line)));
 if(config.message)wrap(safe(config.message,120),48).forEach((line,i)=>lines.push(text(640,472+i*30,23,muted,line)));
 lines.push(text(640,612,23,muted,status));
 if(remaining>0&&!idle&&config.seconds>0){
  lines.push(rect(400,656,480,3,'514238'),rect(400,656,Math.max(1,Math.round(480*(1-Math.min(1,remaining/config.seconds)))),3,accent));
 }
 return ['osd-overlay',OVERLAY_ID,'ass-events',lines.join('\n'),1280,720,0];
}
export const clearSlate=()=>['osd-overlay',OVERLAY_ID,'none','',1280,720,0];
export function isSlateCommand(x){
 const [verb,...args]=x;
 if(verb==='osd-overlay')return args.length===6&&args[0]===OVERLAY_ID&&['ass-events','none'].includes(args[1])&&typeof args[2]==='string'&&args[2].length<=12000&&(args[1]!=='none'||args[2]==='')&&args[3]===1280&&args[4]===720&&args[5]===0;
 if(verb==='loadfile')return args.length===4&&args[0]===SLATE_PATH&&args[1]==='replace'&&args[2]===-1&&args[3]&&Object.keys(args[3]).length===2&&args[3]['lavfi-complex']===''&&args[3]['image-display-duration']==='inf';
 return false;
}
