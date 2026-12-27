'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {fromBufferPromise}=require('yauzl');
const {DiagnosticsManager}=require('../src/diagnostic-reports/manager.cjs');
const reports=require('../src/diagnostic-reports/reports.cjs');

async function fixture(t,options,release=()=>{}){
  const base=await fs.realpath(os.tmpdir()),profile=await fs.mkdtemp(path.join(base,'link-long-report-'));
  const rec=new DiagnosticsManager({profile,appVersion:'0.9.1',...options});
  t.after(async()=>{
    release();await rec.close();
    assert.equal(await fs.realpath(profile),profile);assert.equal(path.dirname(profile),base);
    await fs.rm(profile,{recursive:true,maxRetries:4});
  });
  assert.equal((await rec.command({op:'start'})).phase,'recording');
  clearInterval(rec.timer);
  return rec;
}

async function exported(t,profile){
  const [file]=(await reports.list(profile)).filter(f=>f.sha);
  const bytes=await reports.inspectExport(path.join(await reports.directory(profile),file.name));
  const zip=await fromBufferPromise(bytes),files=Object.create(null);
  try{
    for await(const entry of zip.eachEntry()){
      const stream=await zip.openReadStreamPromise(entry),chunks=[];
      for await(const chunk of stream)chunks.push(chunk);
      files[entry.fileName]=Buffer.concat(chunks);
    }
  }finally{zip.close();}
  const report=await reports.verifyArchiveFiles(files);
  t.diagnostic(JSON.stringify({bytes:bytes.length,counts:report.counts}));
  return report;
}

// Simulate the periodic status snapshots, not a game, network or actual uptime.
test('two simulated hours of eight participants fit one verifiable export, including host and stream changes',async t=>{
  const {diagnosticMediaSample}=await import('../src/renderer/diagnostic-media.mjs');
  let elapsed=0,ticket;
  t.mock.method(performance,'now',()=>elapsed);
  const rec=await fixture(t,{activeRoom:()=>1,requestMedia:id=>ticket=id});
  const {profile}=rec;
  const start=Date.now();
  const people=Array.from({length:8},(_,slot)=>({id:'test-private-'+slot,slot,sharing:true}));
  const lane=(direction,mid)=>({direction,mid:String(mid),height:1440,width:2560,codec:'h264',fps:60,mbps:21,
    fractionLost:.013,recent:{lossPct:.6},workMs:14,bufferMs:120,pipeline:{
      captureFps:60,encodedFps:59,sentFps:58,sendQueueMs:6,decodedFps:57,droppedFrames:3}});
  const media={session:{role:'host',selfId:people[0].id},selectedPeerId:people[1].id,peers:people,
    sharing:true,shareStarted:start-1,connectionStates:new Map(),stats:new Map(),
    protectedSound:{track:{readyState:'live'},timing:{peakQueueMs:29,nativePeakQueueMs:30,underruns:681,droppedMs:631}}};
  for(const p of people.slice(1))media.stats.set(p.id,{state:'connected',candidateType:'srflx',protocol:'udp',
    rttMs:35,incomingMbps:14.5,outgoingMbps:13.8,available:32000000,attempts:1,video:[lane('in',4),lane('out',1)],
    audio:[{mid:'0',concealedPct:0,jitterMs:2,bufferMs:30},{mid:'2',concealedPct:8.9,bufferMs:488}],
    audioTx:[{role:'system',bitrate:100000}]});
  const run=op=>rec.command({op});
  let peak=0;
  for(let i=0;i<3600;i++){
    elapsed=i*2000;
    if(i)rec.measure();
    const host=i%180>=12,loss=i%90<4;
    for(const s of media.stats.values())s.sampledAt=new Date(start+elapsed).toISOString();
    media.controlLost=loss;
    media.sharing=host&&!loss;
    media.peers[1].sharing=!loss;
    const sample=diagnosticMediaSample(media,{slot:1,fps:58},start+elapsed);
    // Exercise both optional route shapes on different samples. The test
    // injects these metrics at the recorder boundary, not via a real route.
    const gamePath={route:'direct',transport:'udp',rttMs:50};
    if(sample.outbound)sample.outbound.gamePath={...gamePath,availableKbps:32000,targetKbps:21000};
    else if(sample.inbound)sample.inbound.gamePath=gamePath;
    assert.equal(rec.media({ticket,sample}),true,'media sample '+i);
    const peers=people.slice(1).map(({id,slot})=>host&&slot<=5?
      {peer:id,gameRole:'host',slot,phase:loss?'paused':'active',mode:slot<=4?'pad':'both',
        responseMs:loss?null:slot*20+i%15,cause:loss?'network':''}:
      {peer:id,gameRole:host?'host':'viewer'});
    rec.observe({type:'play-status',snapshot:{game:{phase:host?'local':'live'},sharing:media.sharing,peers}});
    peak=Math.max(peak,rec.queue.length);
    if(i%30===0)await rec.writer;
    if(rec.phase!=='recording')break;
  }
  elapsed=7200000;
  const result=await run('stop');
  t.diagnostic(JSON.stringify({bytes:result.bytes,eventCount:result.eventCount,phase:result.phase,error:result.error,dropped:result.dropped,elapsed:result.elapsedMs,peak}));
  assert.equal(result.phase,'ready');
  assert.equal(result.elapsedMs,elapsed);
  assert.equal(result.dropped,0);
  assert(result.bytes<=reports.MAX&&peak<rec.queueLimit);
  assert((await run('export')).exported);
  const report=await exported(t,profile);
  assert(report.info.complete&&!report.events.includes('test-private-'));
  assert.equal(report.info.eventCount,result.eventCount);
  assert.equal(report.counts['media.sample'],3600);
  assert.equal(report.counts['play.host'],40);
  assert.equal(report.counts['resources.main'],3599);
  assert.equal(report.counts['play.grant.transition'],395);
  assert.equal(report.counts['play.response'],5500);
  let missing=0,sent=0,received=0;
  for(const line of report.events.toString().trimEnd().split('\n')){
    const {event,fields}=JSON.parse(line);
    if(event!=='media.sample')continue;
    if(!fields.inbound&&!fields.outbound)missing++;
    if(fields.outbound?.gamePath)sent++;
    if(fields.inbound?.gamePath)received++;
  }
  assert.deepEqual({missing,sent,received},{missing:160,sent:3280,received:160});
  assert.equal((await run('clear')).canClear,false);
  assert.deepEqual(await reports.list(profile),[]);
});

test('a blocked writer leaves room for revocation, a marker and an exact final dropped count',async t=>{
  let unblock;
  const gate=new Promise(resolve=>{unblock=resolve;});
  const rec=await fixture(t,{queueLimit:32},unblock);
  const write=rec.handle.writeFile.bind(rec.handle);
  t.mock.method(rec.handle,'writeFile',async bytes=>{await gate;return write(bytes);});
  const play=(peers,reason)=>rec.observe({type:'play-status',snapshot:{peers,reason,sharing:true}});
  const player={slot:2,phase:'active',mode:'actions',responseMs:32};
  play([player]); // Status already in flight, plus two rows waiting.
  for(let i=0;i<100;i++)rec.measure();
  assert.equal(rec.queue.length,24);
  assert.equal(rec.status().dropped,78);
  play([],'emergency');
  rec.observe({type:'window-blurred'});
  assert.equal((await rec.command({op:'marker',kind:'INPUT_STOPPED'})).markers,1);
  for(let i=0;i<10;i++)rec.observe({type:'network-reconnecting'});
  assert.equal(rec.queue.length,31);
  const finishing=rec.command({op:'stop'});
  assert.equal(rec.queue.length,rec.queueLimit);
  unblock();
  const result=await finishing;
  assert.equal(result.phase,'ready');assert.equal(result.dropped,85);
  assert.equal((await rec.command({op:'export'})).exported,true);
  const report=await exported(t,rec.profile);
  const rows=report.events.toString().trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(rows.at(-1).fields.droppedEventCount,85);
  assert.equal(report.info.dropped,result.dropped);
  assert.equal(report.counts['diagnostics.marker'],1);
  assert.equal(report.counts['ui.window'],1);
  assert(rows.some(r=>r.event==='play.grant.transition'&&r.fields.to==='none'&&r.fields.reason==='emergency'));
});

test('each resumed slot gets an immediate first heartbeat while periodic samples are budgeted across the party',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const rec=await fixture(t);
  const play=(ts,phase='active')=>{
    now=ts;
    const peers=[1,2,3].map(slot=>({slot,phase:slot===2?phase:'active',mode:'pad',responseMs:ts+slot}));
    rec.observe({type:'play-status',snapshot:{peers,sharing:true}});
  };
  play(0);play(1);play(20,'paused');play(30);play(1000);play(4000);play(4030);
  await rec.command({op:'stop'});
  const report=await reports.read(rec.profile,rec.record);
  const rows=report.events.toString().trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(rows.filter(r=>r.event==='play.response').map(r=>r.fields.heartbeatMs),[1,2,3,32,4001,4003,4032]);
  assert.equal(report.info.dropped,0);
});
