import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Nas,validateShare,relativePath} from '../server/nas.mjs';
import {defaultConfig,validateConfig} from '../server/config.mjs';
import {parseAudio,parseWayland,parseX11} from '../server/setup.mjs';
test('share validation and hardware output parsing',()=>{
 assert.throws(()=>relativePath('foo/../bar'));assert.throws(()=>validateShare({host:'smb://server'}));
 const c=defaultConfig();c.roots.push({id:'nas',type:'smb',enabled:true,shareOriginals:false,smb:{host:'192.168.0.100',share:'Media',folder:'Videos'}});
 assert.equal(validateConfig(c).roots[1].smb.share,'Media');
 assert.deepEqual(parseAudio("  'pulse/sink' (Speakers)\n"),[{id:'pulse/sink',name:'Speakers'}]);
 assert.equal(parseWayland("  name: 'DP-1'\n")[0].id,'DP-1');assert.equal(parseX11("HDMI-1 connected primary 1920x1080\n")[0].id,'HDMI-1');
});
test('SMB listing filters files, uses stable source identifiers and never passes credentials as argv',async()=>{
 const c=validateConfig({...defaultConfig(),roots:[{id:'nas',enabled:true,type:'smb',smb:{host:'nas.local',share:'Media',folder:'Videos'}}]});
 const n=new Nas({config:()=>c},'/tmp',{runner:async(bin,args,opts)=>{
  assert.equal(bin,'rclone');assert.equal(opts.env.RCLONE_CONFIG_RT2_HOST,'nas.local');
  if(args.includes('about'))return {stdout:'{"total":1000,"free":500}'};
  return {stdout:JSON.stringify(args.includes('--dirs-only')?[{IsDir:true,Name:'Movies'}]:[{Path:'clip.mp4',Size:12,ModTime:'2025-01-01T00:00:00Z'},{Path:'ignore.txt',Size:5}])};
 }});
 assert.equal((await n.browse(c.roots[0].smb))[0].name,'Movies');
 const s=await n.scan(c.roots[0]);assert.equal(s.rows.length,1);assert.match(s.rows[0].path,/^nas:nas\/[a-f0-9]{16}\/clip.mp4$/);assert.equal(s.free,500);
});
