'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const {fromBufferPromise}=require('yauzl');
const {category}=require('../src/diagnostic-reports/contract.cjs');
const {DiagnosticsManager}=require('../src/diagnostic-reports/manager.cjs');
const {PlaySession}=require('../src/play/session.cjs');
const reports=require('../src/diagnostic-reports/reports.cjs');
const {compare,describe}=require('../scripts/compare-diagnostics.cjs');

async function archive(profile,write,{skew=0,markerTime=2500,jump=0,partial=false,dropped=0}={}){
  const folder=await reports.directory(profile,true),id=randomUUID(),processInstanceId=randomUUID();
  const record={name:'LINK_DIAG_'+Date.now()+'_'+id+'.jsonl',id};
  const rows=[];
  function add(event,fields,at){
    const tsUtc=new Date(Date.UTC(2026,1,1)+skew+at+(at>markerTime?jump:0)).toISOString();
    rows.push({schemaVersion:1,eventId:randomUUID(),processInstanceId,sessionId:id,tsUtc,seq:rows.length+1,
      monotonicMs:at,severity:'info',event,category:category(event),fields});
  }
  add('diagnostics.started',{version:'0.9.1',platform:'win32',arch:'x64',osBuild:12345,electron:'1.2.3',node:'1.2.3',maxBytes:reports.MAX},0);
  write(add);
  add('diagnostics.stopped',{complete:!partial,droppedEventCount:dropped,reason:partial?'renderer':'user'},rows.at(-1).monotonicMs+90);
  await fs.writeFile(path.join(folder,record.name),rows.map(r=>JSON.stringify(r)+'\n').join(''));
  await reports.save(profile,record);
  const zip=(await reports.list(profile)).find(f=>f.id===id&&f.sha);
  return path.join(folder,zip.name);
}
function demo(profile,{markerTime=2500,kind='SCREEN_FROZEN',...options}={}){
  return archive(profile,add=>{
    add('ui.window',{state:'blurred'},markerTime-100);
    add('diagnostics.marker',{markerKind:kind},markerTime);
    add('play.response',{slot:2,heartbeatMs:7},markerTime+50);
    add('network.change',{state:'reconnecting'},markerTime+100);
    add('play.grant.transition',{slot:2,mode:'pad',from:'active',to:'paused',reason:'network'},markerTime+110);
  },{markerTime,dropped:2,...options});
}
async function fixture(t){
  const base=await fs.realpath(os.tmpdir()),profile=await fs.mkdtemp(path.join(base,'link-diag-compare-'));
  t.after(async()=>{
    assert.equal(await fs.realpath(profile),profile);
    assert.equal(path.dirname(profile),base);
    await fs.rm(profile,{recursive:true,force:true,maxRetries:4});
  });
  const a=await demo(profile),b=await demo(profile,{skew:-20000,markerTime:7500,jump:4200,partial:true});
  return {a,b,profile};
}
test('independent report clocks are never silently paired, declared marker bound only applies at that point',async t=>{
  const {a,b,profile}=await fixture(t);
  const before=await fs.readdir(profile,{recursive:true});
  const no=await compare([a,b]);
  assert.equal(no.alignment.mode,'independent');assert.equal(no.alignment.offsetBMinusAMs,null);
  assert.equal(no.A.complete,true);assert.equal(no.B.complete,false);assert.equal(no.B.dropped,2);
  assert.equal(no.B.clockVariationMs,4200);
  const opt=await compare([a,b,'--markers=1:1']);
  assert.equal(opt.alignment.uncertaintyMs,null);assert.equal(opt.alignment.rangeMs,null);
  assert.match(describe(opt),/Погрешность неизвестна/);
  const pair=await compare([a,b,'--markers=1:1','--max-gap-ms=2000']);
  assert.deepEqual(pair.alignment,{mode:'manual',offsetBMinusAMs:-15000,uncertaintyMs:2002,rangeMs:[-17002,-12998],maxGapAssumedMs:2000});
  assert.equal(pair.A.heartbeatMs.p99,7);
  for(const s of [pair.A,pair.B]){
    assert.deepEqual(s.context.events.map(e=>e.deltaMs),[-100,0,100,110]);
    assert.deepEqual(s.context.events.map(e=>e.event),['ui.window','diagnostics.marker','network.change','play.grant.transition']);
  }
  const output=JSON.stringify(pair)+describe(pair);
  assert.doesNotMatch(output,/LINK_DIAG_|2026-02|[0-9a-f]{8}-[0-9a-f]{4}|processInstanceId|sessionId|compare-/);
  assert.deepEqual(await fs.readdir(profile,{recursive:true}),before);
});
test('only reports with window recovery signals show them in overview and near an explicit marker',async t=>{
  const {a,profile}=await fixture(t);
  const b=await archive(profile,add=>{
    add('ui.recovery',{state:'unresponsive',reason:null},2300);
    add('diagnostics.marker',{markerKind:'SCREEN_FROZEN'},2500);
    add('ui.recovery',{state:'gpu',reason:'crashed'},2700);
    add('ui.recovery',{state:'responsive',reason:null},3100);
  });
  const pair=await compare([a,b,'--markers=1:1']);
  assert.equal(pair.A.recovery,undefined);
  assert.deepEqual(pair.B.recovery,{unresponsive:1,responsive:1,gpu:1,renderer:0,manual:0});
  assert.deepEqual(pair.B.context.events[2],{deltaMs:200,event:'ui.recovery',info:{state:'gpu',reason:'crashed'}});
  assert.match(describe(pair),/сбоев графического процесса 1/);
});
test('a guest device choice is counted without a marker, older reports keep the choice unknown',async t=>{
  const {a,profile}=await fixture(t);
  const b=await archive(profile,add=>{
    add('play.device',{mappedPad:true,text:false},100);
    add('play.device',{mappedPad:false,text:true},11000);
  });
  const pair=await compare([a,b]);
  assert.equal(pair.A.devices,undefined);
  assert.deepEqual(pair.B.devices,{accepted:2,mappedPad:1,text:1});
  assert.match(describe(pair),/с геймпадом через клавиши 1/);
});
test('refuses reused identities, ambiguous parameters, nonlocal sources and incompatible marker pairs',async t=>{
  const {a,b,profile}=await fixture(t);
  const other=await demo(profile,{kind:'OTHER'});
  for(const args of [[a],[a,b,'other.zip'],[a,b,'--markers=0:1'],[a,b,'--max-gap-ms=5'],[a,b,'--markers=1:1','--max-gap-ms=65000'],
    [a,a],[a,b,'--markers=2:1'],[a,other,'--markers=1:1'],['https://example.invalid/a.zip',b],['\\\\invalid\\share\\demo.zip',b],
    [a,b,'--same-turn','--same-turn'],[a,b,'--same-turn','--max-gap-ms=1'],[a,b,'--markers=1:1','--same-turn']]){
    await assert.rejects(compare(args));
  }
  const redirect=path.join(profile,'redirect');
  await fs.symlink(path.dirname(a),redirect,'junction');
  await assert.rejects(compare([path.join(redirect,path.basename(a)),b]));
  await fs.unlink(redirect);
  const duplicate=path.join(profile,'clone.zip');
  await fs.link(a,duplicate);
  await assert.rejects(compare([duplicate,b]));
  await fs.unlink(duplicate);
});
test('one known control turn brackets guest activation independently of markers, UTC and smoothed RTT',async t=>{
  const {profile}=await fixture(t);
  const turn=({role='guest',mode='pad',slot=2,peers=1,phase='local',reply=true,extra,skip,...options}={})=>archive(profile,add=>{
    add('play.host',{phase,role,proposals:0},1);
    add('play.status',{peers,sharing:role==='host',requests:0,overlay:'ready'},1);
    const transition=(from,to,at)=>add('play.grant.transition',{slot,mode,from,to,reason:'none'},at);
    transition('none','offered',10);
    if(!skip)transition('offered','waiting',20);
    transition('waiting','starting',role==='host'?100:145);
    if(extra==='lost')add('network.change',{state:'reconnecting'},150);
    transition('starting','active',role==='host'?110:158);
    if(role==='host'&&reply)add('play.response',{slot,heartbeatMs:1},130);
    if(extra==='repeat'){transition('active','none',165);transition('none','offered',170);}
  },options);
  const host=await turn({role:'host'}),guest=await turn({skew:-20000,markerTime:146,jump:4200});
  assert.equal((await compare([host,guest])).alignment.mode,'independent');
  const pair=await compare([host,guest,'--same-turn']);
  assert.deepEqual(pair.alignment,{mode:'same-turn',hostSide:'A',guestActiveAtMs:158,
    hostWindowMs:[100,131],offsetBMinusAMs:null,monotonicBMinusARangeMs:[27,59],uncertaintyMs:16});
  assert.equal(pair.B.clockVariationMs,4200);
  assert.match(describe(pair),/только при активации/);
  assert.doesNotMatch(JSON.stringify(pair)+describe(pair),/LINK_DIAG_|2026-02|[0-9a-f]{8}-[0-9a-f]{4}|compare-/);
  const swapped=await compare([guest,host,'--same-turn']);
  assert.equal(swapped.alignment.hostSide,'B');
  assert.deepEqual(swapped.alignment.monotonicBMinusARangeMs,[-59,-27]);
  for(const options of [{extra:'repeat'},{extra:'lost'},{peers:2},{role:'host'},{slot:3},{mode:'actions'},
    {partial:true},{dropped:1},{phase:'live'},{skip:true}]){
    await assert.rejects(compare([host,await turn(options),'--same-turn']),/одной выдаче/);
  }
  await assert.rejects(compare([await turn({role:'host',reply:false}),guest,'--same-turn']),/одной выдаче/);
});
test('two actual PlaySessions and exported recordings bound the known difference in local recording origins',async t=>{
  const {profile}=await fixture(t);
  const recorders=[],sides=[],queue=[];
  t.after(()=>Promise.all(recorders.map(r=>r.close())));
  for(const role of ['host','guest']){
    const dir=path.join(profile,role);
    await fs.mkdir(dir);
    const r=new DiagnosticsManager({profile:dir,appVersion:'0.9.1'});
    recorders.push(r);
    assert.equal((await r.command({op:'start'})).phase,'recording');
    const route={role,room:{},wire:{},link:{card:{id:'test',device:'device'}}};
    sides.push(new PlaySession({route:()=>route,changed:snapshot=>r.observe({type:'play-status',snapshot}),
      send:(peer,channel,raw,fast)=>{queue.push({to:role==='host'?1:0,raw,fast});return true;},
      open:()=>({write:()=>true,close(){}})}));
  }
  t.after(()=>sides.forEach(s=>s.close()));
  async function flush(){
    let packets=0;
    while(queue.length){
      assert(++packets<80);
      const {to,raw,fast}=queue.shift();
      await sides[to].receive('remote','lane',raw,fast);
    }
  }
  for(const s of sides){assert(s.bind('remote','lane'));s.discover('remote','lane');}
  await flush();
  const [host,guest]=sides;
  host.select({window:13});
  assert(host.offer('remote','lane','actions',2));await flush();
  const grant=guest.peers.get('remote').grant.id;
  assert(guest.accept('remote',grant));await flush();
  // Hold the first reply in the local queue to make the two edges asymmetric.
  guest.sample('remote',grant,[0,0,0]);
  await new Promise(resolve=>setTimeout(resolve,12));
  await flush();
  const files=[];
  for(const r of recorders){
    assert.equal((await r.command({op:'stop'})).markers,0);
    assert((await r.command({op:'export'})).exported);
    const zip=(await reports.list(r.profile)).find(f=>f.sha);
    files.push(path.join(await reports.directory(r.profile),zip.name));
  }
  const pair=await compare([...files,'--same-turn']);
  const [low,high]=pair.alignment.monotonicBMinusARangeMs;
  const actual=recorders[0].begin-recorders[1].begin;
  assert(low<=actual&&actual<=high);
  assert.equal(pair.A.heartbeatMs.count,1);
  t.diagnostic('Known local clock difference '+actual.toFixed(2)+' ms, bracket ['+low+', '+high+'] ms');
});
test('bounded strict v1 ZIP reader refuses modified members, packed data and inconsistent summaries',async t=>{
  const {a,b,profile}=await fixture(t);
  const fake=path.join(profile,'invalid.zip'),valid=await fs.readFile(a);
  for(const mutate of [
    data=>{data[45]^=1;},
    data=>data.write('../report.txt',30),
    data=>data.writeUInt32LE(4294967295,data.readUInt32LE(data.length-6)+24),
    data=>data.writeUInt16LE(0x0001,6),
    data=>data.writeUInt32LE(0,14),
    data=>data.writeUInt16LE(500,data.length-12),
    data=>data.writeUInt32LE(0,data.length-22)
  ]){
    const data=Buffer.from(valid);mutate(data);await fs.writeFile(fake,data);
    await assert.rejects(compare([fake,b]),/Отчёт A/);
  }
  await fs.truncate(fake,reports.MAX+65537);
  await assert.rejects(compare([fake,b]),/Отчёт A/);
  const zip=await fromBufferPromise(valid),files={};
  try{
    for await(const entry of zip.eachEntry()){
      const stream=await zip.openReadStreamPromise(entry),chunks=[];
      for await(const chunk of stream)chunks.push(chunk);
      files[entry.fileName]=Buffer.concat(chunks);
    }
  }finally{zip.close();}
  for(const key of Object.keys(files)){
    await assert.rejects(reports.verifyArchiveFiles({...files,[key]:Buffer.concat([files[key],Buffer.from('x')])}));
  }
});
test('the offline CLI redacts file names and raw errors and returns only aggregate fields on success',async t=>{
  const {a,b,profile}=await fixture(t);
  const run=args=>spawnSync(process.execPath,[path.join(__dirname,'../scripts/compare-diagnostics.cjs'),...args],{encoding:'utf8',windowsHide:true});
  const bad=run([path.join(profile,'fixture-private-value.zip'),b]);
  assert.equal(bad.status,1);assert.doesNotMatch(bad.stdout+bad.stderr,/fixture-private-value|ENOENT|compare-/);
  const good=run([a,b,'--markers=1:1','--json']);
  assert.equal(good.status,0);assert.equal(JSON.parse(good.stdout).alignment.offsetBMinusAMs,-15000);
  assert.equal(good.stderr,'');
});

test('two game-video routes stay independent of the call and input RTT in a real ZIP comparison',async t=>{
  const {profile,b}=await fixture(t);
  const {diagnosticMediaSample}=await import('../src/renderer/diagnostic-media.mjs');
  const now=Date.now();
  const state={session:{selfId:'self',hostId:'call',role:'guest'},selectedPeerId:'video',shareStarted:now-50,
    sharing:true,connectionStates:new Map(),peers:[{id:'call',slot:0},{id:'self',slot:1},{id:'video',slot:2,sharing:true}],
    stats:new Map([['call',{state:'connected',candidateType:'relay',relayProtocol:'tls',rttMs:127,sampledAt:new Date(now).toISOString()}]])};
  const incoming={direction:'in',gamePath:{route:'direct',transport:'udp',rttMs:16}};
  const outgoing={direction:'out',gamePath:{route:'turn',transport:'udp',rttMs:42,availableKbps:5500,targetKbps:2800}};
  const a=await archive(profile,add=>{
    add('diagnostics.marker',{markerKind:'SCREEN_FROZEN'},2500);
    add('media.sample',diagnosticMediaSample(state,null,now,incoming,outgoing),2600);
    add('play.response',{slot:2,heartbeatMs:7},2750);
    add('play.delivery',{retries:1,expired:2,outOfOrder:0},2800);
    add('play.delivery',{retries:2,expired:0,outOfOrder:1},2850);
    add('media.sample',diagnosticMediaSample(state,null,now,null,null),4600);
  });
  const result=await compare([a,b,'--markers=1:1']);
  const {A,B}=result;
  assert.deepEqual(A.delivery,{retries:3,expired:2,outOfOrder:1});
  assert.equal(B.delivery,null);
  assert.match(describe(result),/попыток повтора 3/);
  assert.equal(A.rttMs.p50,127);assert.equal(A.heartbeatMs.p50,7);
  assert.deepEqual(A.gameVideoInRoutes,['direct']);assert.deepEqual(A.gameVideoOutRoutes,['turn']);
  assert.deepEqual(B.gameVideoInRoutes,[]);assert.deepEqual(B.gameVideoOutRoutes,[]);
  assert.match(describe(result),/Маршруты видео игры при приёме · direct/);
  assert.match(describe(result),/Маршруты видео игры при отправке · turn/);
  assert.deepEqual(A.gameVideoInRttMs,{count:1,p50:16,p95:16,p99:16});
  assert.deepEqual(A.gameVideoOutRttMs,{count:1,p50:42,p95:42,p99:42});
  assert.equal(B.gameVideoInRttMs,null);assert.equal(B.gameVideoOutRttMs,null);
  const view=A.context.events.find(e=>e.event==='media.sample').info;
  assert.deepEqual(view.gameVideoIn,incoming.gamePath);assert.deepEqual(view.gameVideoOut,outgoing.gamePath);
  assert.match(describe(result),/RTT видео игры при отправке .*42\/42\/42/);
});
