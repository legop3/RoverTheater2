import test from 'node:test';
import assert from 'node:assert/strict';
import { newTelemetry, recordStage, sampleTelemetry, telemetryView, memberTelemetry, validateMemberTelemetry } from '../server/theater/screen.mjs';
test('rates use measured byte deltas, not cumulative average, and never cross transfer resets',()=>{
 const t=newTelemetry();
 const sample=(at,bytes,started=1)=>sampleTelemetry(t,{state:'Downloading media',progress:{bytes,started}},at);
 sample(1000,100);sample(2000,300);sample(3000,300);sample(4000,20,4);sample(5000,70,4);
 assert.deepEqual(t.samples.map(s=>s.rate),[null,200,0,null,50]);
 assert.equal(telemetryView(t,70000).samples.length,0);
});
test('stream measurements and events remain bounded and unknown values remain absent',()=>{
 const t=newTelemetry();
 for(let i=0;i<100;i++)sampleTelemetry(t,{state:i%2?'Opening stream':'Buffering stream',cacheSeconds:i/10,speed:1000},i*1000);
 assert.equal(t.samples.length,61);assert.equal(t.events.length,24);assert.equal(t.samples.at(-1).rate,1000);
 assert.deepEqual(memberTelemetry('Downloading media',{bytes:20,total:100},null),{stage:'download',percent:20});
 assert.deepEqual(validateMemberTelemetry({stage:'buffer',percent:900,buffer:2.1}),{stage:'buffer',buffer:2.1});
 assert.equal(validateMemberTelemetry({stage:'fake'}),null);
});
