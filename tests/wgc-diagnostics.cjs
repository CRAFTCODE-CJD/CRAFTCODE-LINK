'use strict';
// Imported only by the isolated WGC bench. Its hidden Electron renderer owns
// both ends of a direct video connection. The call state is a stub with NO
// room metrics. Only the two game paths have actual transport counters.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');
const {DiagnosticsManager}=require('../src/diagnostic-reports/manager.cjs');
const reports=require('../src/diagnostic-reports/reports.cjs');

async function recorder(wc,base){
  const {app}=require('electron');
  const managers=[],errors=[],archives=[];
  const cpu=()=>app.getAppMetrics().reduce((s,row)=>s+row.cpu.percentCPUUsage,0);
  let cpuAt,sampled;
  for(const name of ['outbound','inbound']){
    const profile=path.join(base,name);
    await fs.mkdir(profile);
    const m=new DiagnosticsManager({profile,appVersion:require('../package.json').version,activeRoom:()=>1,
      requestMedia:ticket=>wc.executeJavaScript('window.sampleGame('+JSON.stringify(name)+')').then(sample=>{
        if(m.phase==='recording'&&!m.media({ticket,sample}))errors.push('invalid '+name);
      }).catch(()=>errors.push('unavailable '+name))});
    managers.push(m);
  }
  return {
    async begin(on){
      if(on)for(const m of managers){
        assert.equal((await m.command({op:'start'})).phase,'recording');
        assert.equal((await m.command({op:'marker',kind:'OTHER'})).markers,1);
      }
      cpu();cpuAt=process.cpuUsage();sampled=performance.now();
    },
    async end(on){
      const delta=process.cpuUsage(cpuAt),ms=performance.now()-sampled,appCpu=cpu();
      const timings={appCpu,mainCpu:(delta.user+delta.system)/(10*ms)};
      if(!on)return timings;
      const stats=[];
      for(const [i,m] of managers.entries()){
        const stopped=await m.command({op:'stop'});
        assert.equal(stopped.phase,'ready');assert.equal(stopped.dropped,0);
        const data=await reports.read(m.profile,m.record);
        const events=data.events.toString().trim().split('\n').map(line=>JSON.parse(line));
        const rows=events.filter(r=>r.event==='media.sample').map(r=>r.fields);
        assert(rows.length>=4&&rows.every(r=>r.route==='unknown'&&r.rttMs===null));
        const side=i?'inbound':'outbound';
        const live=rows.map(r=>r[side]).filter(v=>v?.kbps>0&&v[i?'decodedFps':'encodedFps']>0);
        assert(live.length>1,'missing game frames in '+side);
        const routes=live.map(v=>v.gamePath).filter(Boolean);
        assert(routes.some(p=>Number.isFinite(p.rttMs)),side+' missing selected game route');
        const p=routes.find(p=>p.rttMs!==null);
        stats.push({side,samples:rows.length,height:live.at(-1).height,route:p.route,transport:p.transport,
          rttMs:p.rttMs,availableKbps:p.availableKbps,targetKbps:p.targetKbps});
        archives.push([m,m.record]);
      }
      assert.deepEqual(errors,[]);
      return {...timings,stats};
    },
    async verify(){
      // Save and compare only after all four timed blocks.
      const {compare}=require('../scripts/compare-diagnostics.cjs');
      assert.equal(archives.length,4);
      const files=[];
      for(const [m,record] of archives){
        await reports.save(m.profile,record);
        const item=(await reports.list(m.profile)).find(z=>z.id===record.id&&z.sha);
        files.push(path.join(m.profile,'reports','diagnostics',item.name));
      }
      for(let i=0;i<files.length;i+=2){
        const {A,B}=await compare([files[i],files[i+1],'--markers=1:1']);
        assert(A.gameVideoOutRttMs?.count>1&&B.gameVideoInRttMs?.count>1);
        assert(!A.rttMs&&!B.rttMs&&!A.gameVideoInRttMs&&!B.gameVideoOutRttMs);
      }
      return files.length;
    },
    async close(){await Promise.all(managers.map(m=>m.close()));}
  };
}

async function benchmark({instance,page,read,count,height,reverse,sessions}){
  await page.evaluate(async()=>{
    const {diagnosticMediaSample}=await import('../src/renderer/diagnostic-media.mjs');
    const peers=[{id:'room',slot:0},{id:'sharing',slot:1,sharing:true},{id:'playing',slot:2}];
    window.sampleGame=side=>{
      const sending=side==='outbound',selfId=sending?'sharing':'playing';
      return diagnosticMediaSample({session:{selfId,hostId:'room',role:'guest'},peers,sharing:sending,
        selectedPeerId:sending?null:'sharing',stats:new Map(),connectionStates:new Map()},null,Date.now(),
        sending?undefined:window.gameStatsIn(),sending?window.gameStatsOut():undefined);
    };
  });
  const control=await instance.evaluate(async()=>{await globalThis.testWgc.prepare();return true;});
  assert(control);
  const runs={on:[],off:[]};
  const summary=values=>{
    values.sort((a,b)=>a-b);
    return [.5,.95,.99].map(q=>Math.round(values[Math.ceil(q*values.length)-1]));
  };
  await wait(9500);
  for(const key of reverse?['on','off','off','on']:['off','on','on','off']){
    const on=key==='on';
    await instance.evaluate((_,value)=>globalThis.testRecorder.begin(value),on);
    const start=await read(),initial=await count(),marks=[],at=performance.now();
    // Same 60 presses (4 ms) per block, fixed 150 ms slots. Never catch up
    // by hammering a congested path. Record actual time and actual frames.
    for(let i=0;i<60;i++){
      marks.push(await page.evaluate(()=>window.press()));
      await wait(Math.max(40,at+(i+1)*150-performance.now()));
    }
    const finish=await read(),captured=await count()-initial;
    const {stats,...cpu}=await instance.evaluate((_,value)=>globalThis.testRecorder.end(value),on);
    sessions.verify();
    const diff=k=>finish[k]-start[k];
    assert(finish.ordered&&diff('packets')===120);
    assert(diff('bytes')>0&&diff('frames')>60&&captured>60);
    const row={key,ms:Math.round(diff('time')),width:finish.width,height:finish.height,codec:finish.codec,
      captured,source:diff('source'),encoded:diff('sent'),received:diff('received'),frames:diff('frames'),
      bytes:diff('bytes'),stalls:diff('stalls'),stallMs:Math.round(diff('stalled')*1000),...cpu};
    console.log('BLOCK',JSON.stringify({...row,stats,decodedMs:summary(marks.map(m=>m[1]))}));
    // Do not count fallback at another size or a severe rate collapse as a
    // comparison of the requested profiles. Keep the actual rate in BENCH.
    assert.equal(row.height,height);assert.equal(row.width,height*16/9);
    assert(stats?.every(v=>v.height===height)??!on);
    assert(row.ms>0&&row.frames*1000/row.ms>=45,'decoded rate below 45 fps');
    runs[key].push({...row,marks});
  }
  for(const [key,parts] of Object.entries(runs)){
    const sum=k=>parts.reduce((s,p)=>s+p[k],0),sec=sum('ms')/1000;
    const fps=k=>+(sum(k)/sec).toFixed(2);
    const q=i=>summary(parts.flatMap(p=>p.marks.map(m=>m[i])));
    console.log('BENCH',JSON.stringify({key,seconds:sec,bytes:sum('bytes'),frames:sum('frames'),
      fps:['captured','source','encoded','received','frames'].map(fps),input:q(0),draw:q(3),decoded:q(1),
      stallMs:sum('stallMs'),appCpu:+(sum('appCpu')/2).toFixed(2),mainCpu:+(sum('mainCpu')/2).toFixed(3)}));
  }
  const archives=await instance.evaluate(()=>globalThis.testRecorder.verify());
  console.log('ARCHIVES',archives);
}
module.exports={recorder,benchmark};
