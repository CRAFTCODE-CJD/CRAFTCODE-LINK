'use strict';
// Reuse the local two-party media fixture. No external signaling, real capture
// devices, UI windows, user profiles or public ICE services are involved.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const {setTimeout:pause}=require('node:timers/promises');
const {testRuntime}=require('./electron-runtime.cjs');
const {DiagnosticsManager}=require('../src/diagnostic-reports/manager.cjs');
const {read,list}=require('../src/diagnostic-reports/reports.cjs');
const {compare}=require('../scripts/compare-diagnostics.cjs');

async function setup(){
  const lab=await import('./watch-buffer-lab.mjs');
  const {diagnosticMediaSample}=await import('../src/renderer/diagnostic-media.mjs');
  const selfId=new URL(location.href).searchParams.get('id'),host=selfId==='host';
  const state={session:{selfId,hostId:'host',role:host?'host':'guest'},sharing:host,shareStarted:Date.now(),
    peers:[{id:'host',slot:0,sharing:true},{id:'g1',slot:1}],selectedPeerId:'host',stats:new Map(),connectionStates:new Map()};
  window.readSample=()=>diagnosticMediaSample(state);
  window.lab=lab;
  await lab.init(0,2,host,false,row=>state.stats.set(row.peerId,row));
}
// Paired ABBA run on the identical call after warm-up. Exclude start/stop
// and ZIP compression from the timed windows, as neither is a live event.
async function benchmark(js,managers){
  const {app}=require('electron');
  const results={off:[],on:[]};
  const cpu=()=>app.getAppMetrics().reduce((n,m)=>n+m.cpu.percentCPUUsage,0);
  const sequence=process.argv.includes('--reverse')?['on','off','off','on']:['off','on','on','off'];
  for(const key of sequence){
    if(key==='on')for(const m of managers)assert.equal((await m.command({op:'start'})).phase,'recording');
    cpu();
    const start=performance.now(),used=process.cpuUsage();
    const sample=await js('g1','lab.observe(0,9000,true)');
    const delta=process.cpuUsage(used),ms=performance.now()-start,appCpu=cpu();
    assert(sample.samples>100&&sample.roles.screen.frames>100&&sample.roles.screen.bytes>0&&sample.issues.length===0);
    results[key].push({ms,frames:sample.roles.screen.frames,ages:sample.videoAgesMs,appCpu,mainCpu:(delta.user+delta.system)/(10*ms)});
    if(key==='on')for(const m of managers){
      const stopped=await m.command({op:'stop'});assert.equal(stopped.phase,'ready');assert.equal(stopped.dropped,0);
    }
  }
  for(const [key,runs] of Object.entries(results)){
    const ages=runs.flatMap(r=>r.ages).sort((a,b)=>a-b);
    const q=n=>ages[Math.ceil(ages.length*n)-1];
    const sum=k=>runs.reduce((total,row)=>total+row[k],0);
    console.log('DIAG_BENCH',JSON.stringify({key,ms:Math.round(sum('ms')),frames:sum('frames'),fps:+(1000*sum('frames')/sum('ms')).toFixed(2),
      samples:ages.length,p50Ms:q(.50),p95Ms:q(.95),p99Ms:q(.99),appCpuPct:+(sum('appCpu')/runs.length).toFixed(2),
      mainCpuPctOfOneCore:+(sum('mainCpu')/runs.length).toFixed(3)}));
  }
}
async function check(pages,base){
  const js=(id,code)=>pages.get(id).webContents.executeJavaScript(code);
  const clients=['host','g1'],managers=[],problems=[];
  try{
    await Promise.all(clients.map(id=>js(id,'('+setup.toString()+')()')));
    await js('g1','lab.roster(2)');await js('host','lab.roster(2)');
    for(const id of clients){
      const profile=path.join(base,id);
      await fs.mkdir(profile);
      const m=new DiagnosticsManager({profile,appVersion:'0.9.1',activeRoom:()=>1,
        requestMedia:ticket=>js(id,'readSample()').then(sample=>{
          if(m.phase==='recording'&&!m.media({ticket,sample}))problems.push('rejected sample');
        }).catch(()=>problems.push('failed sampling'))});
      managers.push(m);
      assert.equal((await m.command({op:'start'})).phase,'recording');
    }
    for(let i=0;i<100&&!await js('g1','lab.canObserve(0)');i++)await pause(150);
    assert(await js('g1','lab.canObserve(0)'));
    for(const m of managers)assert.equal((await m.command({op:'marker',kind:'OTHER'})).markers,1);
    const before=await js('g1','lab.stats(0)');
    await pause(6200);
    const after=await js('g1','lab.stats(0)');
    const frames=after.screen.frames-before.screen.frames;
    assert(frames>10);
    for(const role of ['screen','voice','system'])assert(after[role].bytes>before[role].bytes);
    assert.deepEqual(problems,[]);
    const stats=[],exports=[];
    for(const m of managers){
      assert.equal((await m.command({op:'stop'})).phase,'ready');
      assert.equal((await m.command({op:'export'})).exported,true);
      const zip=(await list(m.profile)).find(entry=>entry.id===m.record.id&&entry.sha);
      exports.push(path.join(m.profile,'reports','diagnostics',zip.name));
      const report=await read(m.profile,m.record);
      const rows=report.events.toString().trim().split('\n').map(line=>JSON.parse(line)).filter(r=>r.event==='media.sample').map(r=>r.fields);
      const streams=rows.filter(s=>s.connected===1&&s.sampled===1&&s.route==='direct'&&s.transport==='udp');
      const live=streams.find(s=>s.role==='host'?s.outbound?.kbps>0&&s.outbound.encodedFps>0&&s.voice.txKbps>0&&s.system.txKbps>0:
        s.inbound?.kbps>0&&s.inbound.decodedFps>0&&s.voice.bufferMs!==null&&s.system.bufferMs!==null);
      assert(live,'Missing real voice, system audio or frame counters. Last bounded sample '+JSON.stringify(rows.at(-1)));
      stats.push({role:live.role,samples:rows.length,codec:(live.outbound||live.inbound).codec});
    }
    const pair=await compare([...exports,'--markers=1:1']);
    assert.equal(pair.alignment.uncertaintyMs,null);
    assert.deepEqual(pair.A.roles,['host']);assert.deepEqual(pair.B.roles,['guest']);
    for(const side of [pair.A,pair.B])assert(side.context.events.some(e=>e.event==='media.sample'&&e.info.route==='direct'));
    if(process.argv.includes('--benchmark'))await benchmark(js,managers);
    for(const id of clients)assert.deepEqual(await js(id,'lab.finishCall()'),{endpoints:0,mixerSources:0,generatedLive:0});
    console.log('PASS local diagnostics and ZIP with real WebRTC, synthetic source',JSON.stringify({stats,frames,
      bytes:after.screen.bytes-before.screen.bytes,voiceBytes:after.voice.bytes-before.voice.bytes,systemBytes:after.system.bytes-before.system.bytes}));
  }finally{await Promise.all(managers.map(m=>m.close()));}
}
function desktop(){
  const {app}=require('electron'),base=process.env.LINK_DIAGNOSTICS_FIXTURE,pages=new Map();
  assert.equal(path.dirname(base),os.tmpdir());
  app.on('browser-window-created',(_,win)=>{
    win.webContents.once('did-finish-load',()=>{
      const id=new URL(win.webContents.getURL()).searchParams.get('id');pages.set(id,win);
      if(pages.size===3)check(pages,base).then(()=>app.quit()).catch(e=>{console.error(e);app.exit(1);});
    });
  });
  require('./qa-main.cjs');
}
async function run(){
  if(process.versions.electron)return desktop();
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'link-diag-rtc-'));
  try{
    const env={...process.env,LINK_DIAGNOSTICS_FIXTURE:temp};delete env.ELECTRON_RUN_AS_NODE;
    const args=process.argv.includes('--benchmark')?['--benchmark']:[];
    if(args.length&&process.argv.includes('--reverse'))args.push('--reverse');
    const child=spawn(testRuntime(),[__filename,...args,'--user-data-dir='+path.join(temp,'profile'),'--link-qa-hidden','--mute-audio','--no-error-dialogs'],{env,windowsHide:true,stdio:'inherit'});
    const timer=setTimeout(()=>child.kill(),args.length?95000:55000);
    try{assert.equal((await once(child,'exit'))[0],0);}finally{clearTimeout(timer);}
  }finally{
    const real=await fs.realpath(temp),stat=await fs.lstat(temp);
    assert(!stat.isSymbolicLink()&&stat.isDirectory()&&path.dirname(real)===await fs.realpath(os.tmpdir())&&path.basename(real).startsWith('link-diag-rtc-'));
    await fs.rm(real,{recursive:true,force:true,maxRetries:5});
  }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
