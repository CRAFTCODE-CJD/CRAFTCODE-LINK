'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {createHash}=require('node:crypto');
const {crc32}=require('node:zlib');
const {fromBufferPromise}=require('yauzl');
const {DiagnosticsManager}=require('../src/diagnostic-reports/manager.cjs');
const {validEvent}=require('../src/diagnostic-reports/contract.cjs');
const {list,verifyArchiveFiles}=require('../src/diagnostic-reports/reports.cjs');

async function fixture(t,options={}){
  const base=await fs.realpath(os.tmpdir()),profile=await fs.mkdtemp(path.join(base,'link-rp-diagnostics-'));
  const opened=[],root=path.join(profile,'reports','diagnostics');
  const manager=new DiagnosticsManager({profile,appVersion:'0.9.1',openDirectory:async folder=>{opened.push(folder);return '';},...options});
  t.after(async()=>{
    await manager.close();
    assert.equal(await fs.realpath(profile),profile);
    assert.equal(path.dirname(profile),base);
    await fs.rm(profile,{recursive:true,force:true,maxRetries:4});
  });
  const commands=(op,extra)=>manager.command({op,...extra});
  return {manager,commands,profile,root,opened};
}
async function archive(root){
  const names=(await fs.readdir(root)).filter(name=>name.endsWith('.zip'));
  assert.equal(names.length,1);
  const bytes=await fs.readFile(path.join(root,names[0])),files={};
  const zip=await fromBufferPromise(bytes);
  try{
    for await(const entry of zip.eachEntry()){
      const stream=await zip.openReadStreamPromise(entry);
      const chunks=[];for await(const chunk of stream)chunks.push(chunk);
      const body=Buffer.concat(chunks);
      assert.equal(crc32(body),entry.crc32);files[entry.fileName]=body.toString();
    }
  }finally{zip.close();}
  assert.deepEqual(Object.keys(files).sort(),['README_RU.txt','SHA256SUMS.txt','events.jsonl','manifest.json','summary.json']);
  for(const [name,data] of Object.entries(files)){
    if(name!=='SHA256SUMS.txt')assert.ok(files['SHA256SUMS.txt'].includes(createHash('sha256').update(data).digest('hex')+'  '+name+'\n'));
  }
  return files;
}
test('a renderer crash closes an opt-in recording with coarse window status, never OS details or paths',async t=>{
  const {manager:m,commands:run,root,profile}=await fixture(t);
  const record=(state,reason)=>m.observe({type:'window-recovery',state,reason,serviceName:'private-address'});
  record('gpu','oom');assert.deepEqual(await fs.readdir(profile),[]);
  await run('start');
  record('gpu','private-address');record('unresponsive');record('responsive');record('renderer','oom');
  await m.boundary(null,'renderer');
  const status=await run('status');
  assert.equal(status.phase,'partial');assert.equal(status.activity.issues,3);
  assert.equal(status.activity.last.kind,'renderer');
  await run('export');
  const files=await archive(root),rows=files['events.jsonl'].trim().split('\n').map(s=>JSON.parse(s));
  assert(!JSON.stringify(files).includes('private-address'));
  assert.deepEqual(rows.filter(e=>e.event==='ui.recovery').map(e=>e.fields),[
    {state:'gpu',reason:'unknown'},{state:'unresponsive',reason:null},
    {state:'responsive',reason:null},{state:'renderer',reason:'oom'}]);
  assert.equal(rows.at(-1).fields.reason,'renderer');
});
test('guest device diagnostics store only two flags while recording and reject text or controls',async t=>{
  const {manager:m,commands:run,root,profile}=await fixture(t);
  const observe=(mappedPad,text)=>m.observe({type:'play-device',mappedPad,text,peer:'private-device',key:121,state:[44]});
  observe(true,false);assert.deepEqual(await fs.readdir(profile),[]);
  await run('start');observe(true,false);observe(false,true);observe(false,'private-input');observe(2,false);
  await run('stop');observe(false,false);await run('export');
  const files=await archive(root),rows=files['events.jsonl'].trim().split('\n').map(s=>JSON.parse(s));
  assert(!JSON.stringify(files).includes('private-'));
  const events=rows.filter(e=>e.event==='play.device');
  assert.deepEqual(events.map(e=>e.fields),[{mappedPad:true,text:false},{mappedPad:false,text:true}]);
  assert(!validEvent({...events[0],fields:{...events[0].fields,code:35}}));
});
test('play delivery is opt-in and only interval counts survive stop, export and restart',async t=>{
  const {manager:m,commands:run,root}=await fixture(t);
  m.delivery('expired');
  assert(!m.deliveryCounts);
  await run('start');
  for(const key of ['__proto__','buttons','seat',null,{state:[1]}])m.delivery(key);
  assert(!m.deliveryCounts);
  m.delivery('expired');m.delivery('outOfOrder');m.delivery('outOfOrder');
  m.deliveryAt-=31000;m.measure();
  m.delivery('retries');
  await run('stop');
  m.delivery('retries');
  assert(!m.deliveryCounts);
  await run('export');
  const files=await archive(root),rows=files['events.jsonl'].trim().split('\n').map(s=>JSON.parse(s));
  assert.equal(rows.at(-1).event,'diagnostics.stopped');
  const events=rows.filter(r=>r.event==='play.delivery');
  assert.deepEqual(events.map(r=>r.fields),[{retries:0,expired:1,outOfOrder:2},{retries:1,expired:0,outOfOrder:0}]);
  for(const invalid of [{state:[1]},{retries:1000001},{expired:-1},{outOfOrder:0.1}])
    assert(!validEvent({...events[0],fields:{...events[0].fields,...invalid}}));
  await run('start');assert(!m.deliveryCounts);await run('stop');
});
test('recording is local and opt-in, preserves transition reasons, exports only typed data once',async t=>{
  const {manager:m,commands:run,profile,root,opened}=await fixture(t);
  const privateValue='fixture-private-data';
  assert.equal((await run('status')).phase,'idle');
  m.observe({type:'window-hidden'});
  assert.deepEqual(await fs.readdir(profile),[]);
  assert.equal((await run('marker',{kind:'OTHER'})).error,'unavailable');
  for(const bad of [{op:'start',note:privateValue},{op:'open',path:'..'},{op:'marker',kind:'OTHER',note:privateValue},
    {op:'marker',kind:{payload:privateValue}},null,[],{op:'event',fields:{}}]){
    assert.equal((await m.command(bad)).error,'invalid');
  }
  const both=await Promise.all([run('start'),run('start')]);
  assert(both.every(s=>s.phase==='recording'));
  assert.equal((await run('clear')).error,'busy');
  assert.equal((await run('export')).error,'busy');
  assert.equal((await run('marker',{kind:'INPUT_STOPPED'})).markers,1);
  m.observe({type:'room-state',connected:true,sharing:true,id:privateValue});
  m.observe({type:'play-packet',peer:privateValue,data:{buttons:[17]}});
  const peer={slot:2,mode:'pad',phase:'active',grant:privateValue,peer:privateValue,request:{id:privateValue},responseMs:32};
  const play=(peers,reason='')=>m.observe({type:'play-status',snapshot:{peers,sharing:true,reason,overlay:'ready'}});
  play([peer]);play([{...peer,phase:'paused',cause:'network'}]);play([],'timeout');
  const role=(phase,gameRole,proposed=false)=>m.observe({type:'play-status',snapshot:{
    game:{phase,peer:privateValue},peers:[{gameRole,proposed,peer:privateValue,bid:privateValue}] }});
  role('local','host',true);role('local','host',true);role('releasing','viewer');role('live','guest');
  m.observe({type:'network-route-changed',ip:privateValue});
  m.observe({type:'release-updated',state:{phase:'ready',error:privateValue}});
  m.observe({type:'window-hidden',title:privateValue});
  m.measure();
  assert.equal(m.add('diagnostics.marker',{markerKind:'OTHER',unexpected:privateValue}),false);
  assert.equal(m.add('unknown',{note:privateValue}),false);
  const results=await Promise.all([run('stop'),run('stop')]);
  assert(results.every(s=>s.phase==='ready'&&s.dropped===2&&s.canExport&&s.markers===1));
  assert.equal((await fs.readdir(root)).length,1);
  assert.equal((await run('export')).exported,true);
  assert.equal((await run('export')).exported,true);
  await run('open');assert.deepEqual(opened,[root]);
  const files=await archive(root),rows=files['events.jsonl'].trim().split('\n').map(line=>JSON.parse(line));
  assert(!JSON.stringify(files).includes(privateValue));
  assert(rows.every((row,i)=>validEvent(row)&&row.seq===i+1));
  assert.deepEqual(rows.filter(e=>e.event==='play.host').map(e=>e.fields),[
    {phase:'local',role:'host',proposals:1},{phase:'releasing',role:'viewer',proposals:0},{phase:'live',role:'guest',proposals:0}
  ]);
  assert.deepEqual(rows.filter(e=>e.event==='play.grant.transition').map(e=>[e.fields.to,e.fields.reason]),
    [['active','none'],['paused','network'],['none','timeout']]);
  assert.equal(JSON.parse(files['summary.json']).complete,true);
  assert.equal(JSON.parse(files['manifest.json']).eventCount,results[0].eventCount);
  await fs.writeFile(path.join(root,'unrelated.txt'),'keep');
  assert.equal((await run('clear')).phase,'idle');
  assert.deepEqual(await fs.readdir(root),['unrelated.txt']);
});

test('typed activity tracks state changes and explicit issues only, and survives stop, reload and export',async t=>{
  const {manager:m,commands:run,profile,root}=await fixture(t);
  let now=100;
  t.mock.method(performance,'now',()=>now);
  const initial=await run('start');
  const state=(connected,sharing)=>m.observe({type:'room-state',connected,sharing});
  const host=(phase,proposed=false)=>m.play({game:{phase},peers:[{gameRole:'host',proposed}]});
  const turn=(from,to,reason)=>m.add('play.grant.transition',{slot:2,mode:'pad',from,to,reason});
  state(true,false);state(true,false);state(true,true);state(false,false);
  host('local');host('local',true);host('releasing');
  m.observe({type:'network-route-changed'});
  m.observe({type:'network-reconnecting'});m.observe({type:'network-rejoined'});
  m.observe({type:'window-blurred'});m.observe({type:'window-focused'});
  turn('none','offered','none');turn('offered','none','declined');
  turn('none','active','none');turn('active','paused','focus');turn('paused','none','stopped');
  assert.equal(turn('none','active','fixture-private-text'),false);
  assert.equal(initial.activity.transitions.control,0);
  const clean=await run('status');
  assert.deepEqual(clean.activity,{transitions:{room:2,network:3,host:1,control:5},issues:0,first:null,last:null});
  now+=1250;
  host('failed');host('failed',true);
  const one=await run('status');
  assert.equal(one.activity.issues,1);
  assert.deepEqual(one.activity.first,{kind:'hostFailed',atMs:1250});
  assert.deepEqual(one.activity.first,one.activity.last);
  turn('none','active','none');
  now+=500;
  turn('active','paused','network');
  now+=500;
  turn('paused','none','timeout');
  assert.deepEqual((await run('status')).activity.last,{kind:'timeout',atMs:2250});
  now+=3000;
  await run('marker',{kind:'INPUT_STOPPED'});
  const expected={transitions:{room:2,network:3,host:2,control:8},issues:4,
    first:{kind:'hostFailed',atMs:1250},last:{kind:'INPUT_STOPPED',atMs:5250}};
  assert.deepEqual((await run('stop')).activity,expected);
  assert.equal(clean.activity.issues,0);
  assert.equal(one.activity.issues,1);
  await run('export');
  const files=await archive(root);
  assert.deepEqual(JSON.parse(files['summary.json']).activity,expected);
  assert(Buffer.byteLength(files['summary.json'])<8192);
  assert(!JSON.stringify(files).includes('fixture-private-text'));
  await m.close();
  const next=new DiagnosticsManager({profile});
  try{
    assert.deepEqual((await next.command({op:'status'})).activity,expected);
    assert.deepEqual((await next.command({op:'start'})).activity,initial.activity);
  }finally{await next.close();}
});

test('diagnostic settings format only local labels, suppress unrecognized values and clear old activity',async()=>{
  const {bindDiagnosticRecorder}=await import('../src/renderer/diagnostic-recorder.mjs');
  const elements=new Map(),$=id=>{
    if(!elements.has(id))elements.set(id,{textContent:'',getAttribute(){},setAttribute(){},toggleAttribute(){},classList:{toggle(){}}});
    return elements.get(id);
  };
  let state={phase:'ready',canExport:true,activity:{issues:2,
    transitions:{room:1,network:2,host:3,control:'fixture-private-value'},
    first:{kind:'device',atMs:3601000},last:{kind:'fixture-private-value',atMs:5000000}}};
  const bound=bindDiagnosticRecorder($,{diagnostics:async()=>state});
  await Promise.resolve();
  assert.equal($('diagnosticActivity').hidden,false);
  assert.match($('diagnosticFirstIssue').textContent,/^01:00:01 · /);
  assert.equal($('diagnosticLastIssue').textContent,'—');
  assert.ok([...elements.values()].every(el=>!el.textContent.includes('fixture-private-value')));
  state={phase:'idle'};
  await bound.refresh();
  assert.equal($('diagnosticActivity').hidden,true);
  for(const id of ['diagnosticFirstIssue','diagnosticLastIssue','diagnosticTransitions'])assert.equal($(id).textContent,'');
});

test('the exact original v1 summary still validates, with no trust in replacement fields or matching hashes',async t=>{
  const {commands:run,root}=await fixture(t);
  await run('start');await run('marker',{kind:'OTHER'});await run('stop');await run('export');
  const files=await archive(root),{activity,...legacy}=JSON.parse(files['summary.json']);
  function members(summary){
    const data={...files,'summary.json':JSON.stringify(summary,null,2)+'\n'};
    data['SHA256SUMS.txt']=Object.entries(data).filter(([name])=>name!=='SHA256SUMS.txt')
      .map(([name,value])=>createHash('sha256').update(value).digest('hex')+'  '+name+'\n').join('');
    return Object.fromEntries(Object.entries(data).map(([name,value])=>[name,Buffer.from(value)]));
  }
  assert.deepEqual((await verifyArchiveFiles(members(legacy))).info.activity,activity);
  await assert.rejects(verifyArchiveFiles(members({...legacy,markers:0})));
  await assert.rejects(verifyArchiveFiles(members({...legacy,note:'fixture-private-text'})));
  const modified=JSON.parse(files['summary.json']);
  modified.activity.first.kind='fixture-private-text';
  await assert.rejects(verifyArchiveFiles(members(modified)));
});

test('restart never resumes recording, recovers a partial tail and closes collection at a profile boundary',async t=>{
  const {manager,commands:run,profile,root}=await fixture(t);
  await run('start');await run('marker',{kind:'AUDIO_ISSUE'});
  await manager.boundary(()=>assert.equal(manager.status().phase,'ready'));
  await manager.close();
  const file=path.join(root,(await list(profile))[0].name);
  const lines=(await fs.readFile(file,'utf8')).trim().split('\n');
  await fs.writeFile(file,lines.slice(0,-1).join('\n')+'\n{"secret":"not-in-zip');
  const next=new DiagnosticsManager({profile});
  const saved=await next.command({op:'status'});
  assert.equal(saved.phase,'partial');assert.equal(saved.markers,1);assert(saved.canExport);
  assert.equal(saved.activity.issues,1);
  assert.equal(saved.activity.first.kind,'AUDIO_ISSUE');
  assert.equal((await next.command({op:'export'})).exported,true);
  const files=await archive(root);
  assert.equal(JSON.parse(files['manifest.json']).complete,false);
  assert.deepEqual(JSON.parse(files['summary.json']).activity,saved.activity);
  assert(!JSON.stringify(files).includes('not-in-zip'));
  await next.close();
});

test('modified log cannot add arbitrary fields to the exported archive',async t=>{
  const {commands:run,profile,root}=await fixture(t);
  await run('start');await run('stop');
  const file=path.join(root,(await list(profile))[0].name);
  const records=(await fs.readFile(file,'utf8')).trim().split('\n').map(JSON.parse);
  records[0].fields.payload={secret:'fixture'};
  await fs.writeFile(file,records.map(row=>JSON.stringify(row)+'\n').join(''));
  assert.equal((await run('export')).error,'export');
  assert(!(await fs.readdir(root)).some(name=>name.endsWith('.zip')));
  assert.equal((await run('clear')).error,'clear');assert((await fs.stat(file)).isFile());
});

test('queue overflow drops excess events, recording byte limit finalizes a resumable partial report',async t=>{
  const {manager:m,commands:run,root}=await fixture(t,{limit:4096,queueLimit:3});
  await run('start');
  for(let i=0;i<1000;i++)m.observe({type:'network-reconnecting'});
  assert(m.status().dropped>900);
  for(let i=0;i<35&&m.status().phase==='recording';i++){
    await m.writer;
    m.observe({type:'network-rejoined'});
  }
  await m.finishing;
  assert.equal(m.status().phase,'partial');assert.equal(m.status().error,'limit');
  assert(m.status().bytes<=4096);
  assert.equal((await run('export')).exported,true);
  assert.equal(JSON.parse((await archive(root))['summary.json']).complete,false);
});

test('cleanup skips hardlinks and redirected folders, never touching unrelated data',async t=>{
  const {profile,root,commands:run,opened}=await fixture(t);
  await run('start');await run('stop');
  const file=path.join(root,(await list(profile))[0].name),other=path.join(profile,'other');
  await fs.link(file,other);
  assert.equal((await run('export')).error,'export');
  assert.equal((await run('clear')).error,'clear');
  await fs.unlink(file);await fs.rmdir(root);
  const outside=path.join(profile,'outside');await fs.mkdir(outside);
  await fs.symlink(outside,root,process.platform==='win32'?'junction':'dir');
  assert.equal((await run('open')).error,'open');assert.deepEqual(opened,[]);
  assert.equal((await run('start')).error,'storage');
  assert.deepEqual(await fs.readdir(outside),[]);assert((await fs.stat(other)).size>0);
  await fs.unlink(root);
});

test('shutdown seals a recording, older reports rotate, explicit exports survive rotation',async t=>{
  const {manager,commands:run,profile}=await fixture(t);
  await run('start');await run('stop');await run('export');
  for(let i=0;i<10;i++){await run('start');if(i!==9)await run('stop');}
  await manager.close();
  const records=await list(profile);
  assert.equal(records.filter(item=>item.sha).length,1);
  assert.equal(records.filter(item=>!item.sha).length,10);
  const next=new DiagnosticsManager({profile});
  assert.equal((await next.command({op:'status'})).phase,'ready');
  await next.close();
});

test('status polling does not block a marker, and stop freezes data before a switch',async t=>{
  const {manager:m,commands:run,root}=await fixture(t,{initial:()=>[
    {type:'play-status',snapshot:{peers:[{slot:1,mode:'actions',phase:'active'}],sharing:true}},
    {type:'room-state',connected:true,sharing:true}
  ]});
  await run('start');
  const results=await Promise.all([run('status'),run('marker',{kind:'SCREEN_FROZEN'})]);
  assert.equal(results[1].markers,1);
  const seen=await Promise.all([run('status'),run('stop')]);
  assert.equal(seen[1].phase,'ready');
  await m.boundary(async()=>assert.equal((await run('start')).error,'busy'));
  m.observe({type:'window-hidden'});
  await run('export');
  const files=await archive(root),summary=JSON.parse(files['summary.json']);
  assert.equal(summary.counts['play.grant.transition'],1);
  assert.equal(summary.counts['room.state'],1);
  assert.equal(summary.counts['ui.window'],undefined);
});

test('no free space during a batch closes the writer and allows export of only committed data',async t=>{
  const {manager:m,commands:run,root}=await fixture(t);
  await run('start');
  await run('marker',{kind:'OTHER'});await m.writer;
  const fault=Object.assign(Error('fixture-private-path'),{code:'ENOSPC'});
  const write=t.mock.method(m.handle,'writeFile',async()=>{throw fault;});
  m.observe({type:'window-hidden'});
  await m.writer;await m.finishing;
  assert.equal(write.mock.callCount(),1);
  assert.equal(m.status().phase,'partial');
  assert.equal(m.status().error,'storage');
  assert.equal(m.handle,null);
  assert(!JSON.stringify(m.status()).includes('fixture-private-path'));
  assert.equal((await run('export')).error,null);
  const files=await archive(root),summary=JSON.parse(files['summary.json']);
  assert.equal(summary.complete,false);assert.equal(summary.markers,1);assert.equal(summary.counts['ui.window'],undefined);
});

test('report export stays local to the selected profile, no consent or state inherited after restart',async t=>{
  const one=await fixture(t),two=await fixture(t);
  await one.commands('start');await one.commands('marker',{kind:'OTHER'});
  assert.equal((await two.commands('status')).phase,'idle');
  assert.equal((await two.commands('export')).error,'unavailable');
  assert.deepEqual(await fs.readdir(two.profile),[]);
  await one.manager.boundary(null,'renderer');
  const saved=await one.commands('status');
  assert.equal(saved.phase,'partial');assert.equal(saved.canExport,true);
  await one.commands('export');
  await two.commands('clear');
  const contents=await archive(one.root);
  assert.equal(JSON.parse(contents['summary.json']).complete,false);
});

test('media is sampled on demand during a live opt-in recording and the ticket cannot be reused or cross rooms',async t=>{
  const {diagnosticMediaSample}=await import('../src/renderer/diagnostic-media.mjs');
  const tickets=[];
  let room=null;
  const {manager:m,commands:run,root}=await fixture(t,{activeRoom:()=>room,requestMedia:id=>tickets.push(id)});
  m.measure();await run('status');await run('start');m.measure();
  assert.equal(tickets.length,0);
  room=1;m.measure();
  const sample=diagnosticMediaSample({session:{role:'host'},peers:[],stats:new Map(),connectionStates:new Map()});
  assert.equal(m.media({ticket:'unrequested',sample}),false);
  assert.equal(m.media({ticket:tickets[0],sample}),true);
  assert.equal(m.media({ticket:tickets[0],sample}),false);
  m.measure();room=2;
  assert.equal(m.media({ticket:tickets[1],sample}),false);
  const garbage='fixture-private-data';
  for(const payload of [{sample,note:garbage},{sample:{...sample,route:garbage}},{sample:{...sample,voice:{...sample.voice,note:garbage}}},
    {sample:{...sample,peers:200}},{sample:{...sample,inbound:{codec:garbage}}}]){
    m.measure();
    assert.equal(m.media({ticket:tickets.at(-1),...payload}),false);
    assert.equal(m.media({ticket:tickets.at(-1),sample}),false);
  }
  m.measure();
  const stale=tickets.at(-1);
  m.measure();
  assert.equal(m.media({ticket:stale,sample}),false);
  const last=tickets.at(-1),count=tickets.length;
  assert.equal((await run('stop')).phase,'ready');
  assert.equal(m.media({ticket:last,sample}),false);
  m.measure();assert.equal(tickets.length,count);
  assert.equal((await run('export')).exported,true);
  const files=await archive(root),body=files['events.jsonl'];
  assert(!body.includes(garbage)&&tickets.every(token=>!body.includes(token)));
  const rows=body.trim().split('\n').map(s=>JSON.parse(s)).filter(r=>r.event==='media.sample');
  assert.equal(rows.length,1);
  assert.deepEqual(rows[0].fields,sample);
  assert.equal(JSON.parse(files['summary.json']).counts['media.sample'],1);
  await run('start');
  assert.equal(m.media({ticket:last,sample}),false);
  assert.equal(m.media({ticket:tickets.at(-1),sample}),true);
  await m.boundary(null,'renderer');m.measure();
  assert.equal(tickets.length,count+1);
});

test('game panel marks only the active local recording through an opaque, rate-limited reference',async t=>{
  const {manager,commands,root}=await fixture(t);
  const {panelModel}=require('../src/play/overlay.cjs');
  let session=true;
  const panel=panelModel({launcher:'guest',read:()=>({game:{phase:'local'},peers:[]}),
    lobby:{roster:()=>({names:new Map(),friends:[]})},panelMarker:()=>session?manager.panelMarker():null});
  const mark=id=>panel.command({op:'marker',id});
  assert.equal(panel.render().marker,undefined);
  assert.equal(mark('no recording'),false);
  assert.equal(manager.status().phase,'idle');
  await commands('start');
  const capability=manager.panelMarker();
  const id=panel.render().marker;
  assert.ok(id);
  assert.notEqual(id,manager.instance);
  assert.equal(panel.render().marker,id);
  assert.equal(panel.command({op:'marker',id,kind:'INPUT_STOPPED'}),false);
  assert.equal(panel.command({op:'offer',id,slot:2,mode:'actions'}),false);
  assert.equal(mark(id),true);
  assert.equal(mark(id),false);
  session=false;
  assert.equal(mark(id),false);
  assert.equal(panel.render().marker,undefined);
  session=true;
  await commands('stop');
  assert.equal(panel.render().marker,undefined);
  await commands('export');
  const files=await archive(root),rows=files['events.jsonl'].trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(rows.filter(e=>e.event==='diagnostics.marker').map(e=>e.fields),[{markerKind:'OTHER'}]);
  assert(!JSON.stringify(files).includes(id));
  await commands('start');
  assert.equal(capability.add(),false);
  assert.equal(mark(id),false);
  const next=panel.render().marker;
  assert.ok(next&&next!==id);
  assert.equal(mark(next),true);
  await manager.boundary(null,'renderer');
  assert.equal(mark(next),false);
  assert.equal(manager.panelMarker(),null);
});
