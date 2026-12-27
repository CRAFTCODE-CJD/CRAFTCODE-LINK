'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {openDevice,availableSeats}=require('../src/play/device.cjs');

function worker(){
  const p=new EventEmitter();
  p.stdout=Object.assign(new EventEmitter(),{setEncoding(){}});
  p.stdin=Object.assign(new EventEmitter(),{
    writes:[],writableLength:0,
    write(value){assert.ok(!this.destroyed);this.writes.push(...value.trim().split('\n').map(line=>JSON.parse(line)));return true;},
    destroy(){this.destroyed=true;},
    end(value){this.write(value);this.destroy();}
  });
  p.exitCode=null;
  p.kill=()=>{p.killed=true;};
  p.line=value=>p.stdout.emit('data',value+'\n');
  p.finish=(code=0)=>{p.exitCode=code;p.emit('close',code);};
  return p;
}
function start(mode='both',onLaunch=()=>{},windowFrame=false,extra={}){
  const children=[],closed=[],lost=[],controller=new AbortController();
  const target={window:21,thread:45,process:19,started:'1234'};
  const opening=openDevice({...extra,target,mode,slot:2,windowFrame,signal:controller.signal,lost:r=>lost.push(r),trackClose:p=>closed.push(p)},()=>{
    const child=worker();
    children.push(child);onLaunch(child,children.length);return child;
  });
  assert.equal(closed.length,1,'registers the barrier before openDevice returns');
  const [child]=children;
  return {opening,child,children,lost,controller,target,barrier:closed[0]};
}
async function pending(promise){
  assert.equal(await Promise.race([promise,Promise.resolve('pending')]),'pending');
}
test('only an explicit local integrity mismatch blocks a game as privilege before granting any input',async()=>{
  const target={window:21,thread:45,process:19,started:'1234'};
  for(const [msg,code,expected] of [['privilege',0,'privilege'],['unsupported',0,'unsupported'],['turn',0,'turn'],
    ['turn-chrome',0,'turn-chrome'],['turn-chrome',1,null],['turn-chrome\nturn',0,null],
    ['seats 7',0,null],['privilege',1,null],['privilege\nturn',0,null],['privilege 1',0,null]]){
    const child=worker();
    const check=availableSeats(target,null,()=>child);
    assert.deepEqual(child.stdin.writes,[target,{mode:'seats',slot:1}]);
    child.line(msg);child.finish(code);
    assert.equal(await check,expected);
  }
  for(const mode of ['actions','pointer','both']){
    const a=start(mode);
    a.child.line('privilege');
    await assert.rejects(a.opening,/closed/);
    assert.deepEqual(a.lost,['privilege']);
    await pending(a.barrier);
    a.child.finish();
    assert.equal(await a.barrier,true,'no grant began');
    assert.equal(a.children.length,1);
  }
});
test('one long Space hold only occupies one pending transition, a blocked pipe still neutralizes P2',async()=>{
  for(const windowFrame of [false,true]){
    const a=start(windowFrame?'both':'actions',undefined,windowFrame);
    a.child.line('ready');
    const device=await a.opening;
    for(let i=0;i<200;i++)assert.equal(device.write([64,0,0]),true);
    a.child.line(windowFrame?'held 64 64':'held 64');
    const n=a.child.stdin.writes.length;
    a.child.stdin.writableLength=513;
    assert.equal(device.write([0,0,0]),false);
    assert.equal(a.child.stdin.writes.length,n);
    a.controller.abort();device.close();a.child.finish(1);
    assert.equal(a.children.length,2);
    const cleanup=a.children[1];
    assert.deepEqual(cleanup.stdin.writes[1],{mode:'release',slot:1,held:64});
    cleanup.line('neutral');cleanup.finish();
    assert.equal(await a.barrier,true);
    assert.deepEqual(a.lost,[]);
  }
});

test('A handoff waits for a successful neutral acknowledgement AND helper exit, even after abort',async()=>{
  for(const mode of ['both','actions']){
    const a=start(mode);
    assert.deepEqual(a.child.stdin.writes[1],{mode,slot:2,confirm:true});
    a.child.line('ready');
    const device=await a.opening;
    a.controller.abort();device.close();
    assert.equal(device.write([0,0,0]),false);
    await pending(a.barrier);
    a.child.stdout.emit('data','neu');
    a.child.line('tral\r\nclosed');
    await pending(a.barrier);
    a.child.finish();
    assert.equal(await a.barrier,true);
    assert.deepEqual(a.lost,[]);
    assert.equal(a.children.length,1);
  }
});
test('Abort during startup cannot drop a late device from the handoff barrier',async()=>{
  for(const [reply,expected] of [['closed',true],['ready\nneutral\nclosed',true],['ready\nclosed',false],['ready\nunreleased\nfocus',false]]){
    const a=start('actions');
    a.controller.abort();
    await assert.rejects(a.opening,/closed/);
    await pending(a.barrier);
    a.child.line(reply);a.child.finish();
    assert.equal(await a.barrier,expected);
    assert.deepEqual(a.lost,[]);
  }
});
test('A crash or unconfirmed native key-up waits for one release-only attempt on the exact original window',async()=>{
  for(const result of ['crash','unreleased']){
    const a=start();
    const original={...a.target};
    a.child.line('ready');
    const device=await a.opening;
    device.write([16,0,0]);a.child.line('held 16');
    device.write([4,0,0]);a.target.window++;
    if(result==='unreleased')a.child.line('unreleased\ninput');
    a.child.finish(result==='crash'?1:0);
    assert.equal(a.children.length,2);
    const cleanup=a.children[1];
    assert.deepEqual(cleanup.stdin.writes,[original,{mode:'release',slot:1,held:20}]);
    assert.equal(device.write([0,0,0]),false);
    await pending(a.barrier);
    cleanup.line('neutral');
    await pending(a.barrier);
    cleanup.finish();
    assert.equal(await a.barrier,true);
    assert.deepEqual(a.lost,[result==='crash'?'device':'input']);
  }
});
test('A missing, failed, malformed or stalled release-only pass never grants a handoff',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const failure of ['launch','io','missing','exit','stall','unreleased']){
    const a=start('both',(_,n)=>{if(n===2&&failure==='launch')throw Error('cleanup unavailable');});
    a.child.line('ready');(await a.opening).write([16,0,0]);a.child.finish(null);
    const cleanup=a.children[1];
    if(failure==='stall'){
      t.mock.timers.tick(900);
      assert.equal(cleanup.killed,true);
    }else if(failure!=='launch'){
      if(failure==='io')cleanup.stdin.emit('error',Error('pipe'));
      cleanup.line(failure==='missing'?'closed':failure==='unreleased'?'unreleased':'neutral');
      cleanup.finish(failure==='exit'?1:0);
    }
    assert.equal(await a.barrier,false,failure);
    assert.equal(a.children.length,2);
  }
});
test('No receipt from a legacy helper, unresponsive helper or crashed game helper is not proof of neutral input',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const failure of ['legacy','crash','stall','malformed']){
    const a=start('both');
    a.child.line('ready');
    const d=await a.opening;
    d.close();
    if(failure==='stall'){
      t.mock.timers.tick(1100);
      assert.equal(a.child.killed,true);
    }else{
      if(failure==='malformed')a.child.line('neutral\nneutral');
      a.child.line('closed');
      a.child.finish(failure==='crash'?1:0);
    }
    assert.equal(await a.barrier,false,failure);
    assert.equal(a.children.length,1);
  }
});
test('Abort before launch creates no worker or barrier, failed spawn never claims neutral',async()=>{
  const controller=new AbortController();controller.abort();
  await assert.rejects(openDevice({signal:controller.signal,trackClose:()=>assert.fail()},()=>assert.fail()),/invalid/);
  const a=start();
  a.child.emit('error',Error('spawn failed'));
  a.child.finish(-1);
  await assert.rejects(a.opening,/closed/);
  assert.equal(await a.barrier,false);
  assert.deepEqual(a.lost,['device']);
});

test('native stop receipt or EPIPE preceding focus must block writes without losing the pause reason',async()=>{
  for(const first of ['status','pipe']){
    const a=start();a.child.line('ready');
    const d=await a.opening;
    if(first==='pipe')a.child.stdin.emit('error',Object.assign(Error('pipe'),{code:'EPIPE'}));
    else a.child.line('neutral');
    assert.equal(d.write([16,0,0]),null);
    assert.deepEqual(a.lost,[]);assert.equal(a.child.stdin.writes.length,2);
    if(first==='pipe')a.child.line('neutral');
    a.child.line('focus');a.child.finish();
    assert.deepEqual(a.lost,['focus']);assert(await a.barrier);
  }
});
test('a broken input pipe with no final reason stops the device within a bounded interval',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const a=start();a.child.line('ready');const d=await a.opening;
  a.child.stdin.emit('error',Object.assign(Error('pipe'),{code:'EPIPE'}));
  t.mock.timers.tick(80);
  assert.deepEqual(a.lost,['device']);assert.equal(d.write([16,0,0]),false);
  a.child.finish(1);assert(!await a.barrier);
});

test('caption presses and drag release outside a framed game never arm crash cleanup for a mouse button',async()=>{
  for(const first of [1,0]){
    const a=start('both',undefined,true);
    assert.deepEqual(a.child.stdin.writes[1],{mode:'both',slot:2,confirm:true,windowFrame:true});
    a.child.line('ready');
    const device=await a.opening;
    device.write([1,0,0]);a.child.line('held 1 '+first);
    device.write([1,1,1]);if(first)a.child.line('held 1 0');
    device.write([5,1,1]);a.child.line('held 5 4');
    assert.deepEqual(a.lost,[]);a.child.finish(1);
    assert.equal(a.children.length,2);
    const cleanup=a.children[1];
    assert.deepEqual(cleanup.stdin.writes[1],{mode:'release',slot:1,held:4});
    cleanup.line('neutral');cleanup.finish();assert(await a.barrier);
  }
});
test('a protected field can suppress a new press without arming crash recovery for that key',async()=>{
  const a=start('both',undefined,true);
  a.child.line('ready');const device=await a.opening;
  device.write([5,1,1]);a.child.line('held 5 0');
  device.write([0,1,1]);a.child.line('held 0 0');
  assert.deepEqual(a.lost,[]);a.child.finish(1);
  assert.equal(a.children.length,1);assert.equal(await a.barrier,false);
});
test('a framed game cannot add buttons, drop a held key on motion or reuse a mouse acknowledgment',async()=>{
  for(const line of ['held 1','held 5 4\nheld 5 0','held 5 6','held 05 5','held 5 5\nheld 5 5','held 5 4\nheld 5 5','held 5 5\nheld 5 4\nheld 5 4']){
    const a=start('both',undefined,true);
    a.child.line('ready');const device=await a.opening;
    device.write([5,1,1]);a.child.line(line);
    assert.deepEqual(a.lost,['input']);a.child.finish();
    assert.equal(await a.barrier,false);
  }
});

test('delayed and fragmented receipts for repeated action snapshots keep their exact transition order',async()=>{
  const a=start('actions');
  a.child.line('ready');
  const device=await a.opening;
  for(let i=0;i<24;i++){
    for(const mask of [4,4,8,8,0,0])assert.equal(device.write([mask,0,0]),true);
    a.child.stdout.emit('data','hel');
    a.child.stdout.emit('data','d 4\nheld 8\nhel');
    a.child.line('d 0');
  }
  assert.deepEqual(a.lost,[]);
  device.close();a.child.line('neutral\nclosed');a.child.finish();
  assert.equal(await a.barrier,true);
});
test('only explicit typing setup passes Chrome address consent, and held game buttons cannot type',async()=>{
  const setup={target:{window:21,thread:45,process:19,started:'1234'},mode:'both',slot:2,
    signal:new AbortController().signal,trackClose:()=>{},textStatus:()=>{},text:true,addressBar:true};
  for(const invalid of [{text:false},{mode:'pointer'},{addressBar:1},{addressBar:'true'},{addressBar:null}]){
    await assert.rejects(openDevice({...setup,...invalid},()=>assert.fail()),/invalid/);
  }
  const a=start('both',undefined,true,{text:true,textStatus:()=>{},addressBar:true});
  assert.deepEqual(a.child.stdin.writes[1],{mode:'both',slot:2,confirm:true,windowFrame:true,text:true,addressBar:true});
  a.child.line('ready');const device=await a.opening;
  assert(device.write([64|128|17,12,34]));assert(device.key([2048,13]));
  assert.deepEqual(a.child.stdin.writes.slice(2),[[17,12,34],[2048,13]]);
  a.child.line('held 17 17');device.close();a.child.line('neutral\nclosed');a.child.finish();assert(await a.barrier);
});
test('text status belongs only to a live, separately authorized grant and never changes held keys',async()=>{
  const blocked=[];
  const a=start('both',undefined,false,{text:true,textStatus:v=>blocked.push(v)});
  assert.deepEqual(a.child.stdin.writes[1],{mode:'both',slot:2,confirm:true,text:true});
  a.child.line('ready');const device=await a.opening;
  assert.equal(device.write([2048,65]),false);
  assert.equal(device.key([2048,10]),false);
  for(const code of [32,13,8])assert(device.key([2048,code]));
  assert(device.write([16,0,0]));assert(device.key([1024]));assert(device.key([2048,0x401]));
  a.child.line('text-unavailable\nheld 16\ntext-unavailable\ntext-ready');
  assert.deepEqual(blocked,[true,false]);
  assert.deepEqual(a.child.stdin.writes.slice(2),[[2048,32],[2048,13],[2048,8],[16,0,0],[1024],[2048,0x401]]);
  a.child.stdin.emit('error',{code:'EPIPE'});
  assert.equal(device.key([1024]),null);
  a.child.line('neutral\nfocus');a.child.finish();
  assert.equal(device.key([2048,65]),false);assert.equal(a.child.stdin.writes.length,8);
  assert.deepEqual(a.lost,['focus']);assert(await a.barrier);
  for(const mode of ['actions','pointer','both']){
    const b=start(mode);b.child.line('ready');const base=await b.opening;
    for(const code of [32,13,8,65])assert.equal(base.key([2048,code]),false);
    assert.equal(base.key([1024]),mode!=='pointer');
    base.close();b.child.line('neutral\nclosed');b.child.finish();assert(await b.barrier);
  }
});

test('XInput is an opt-in native setup, never replays pad buttons as window keys on failure',async()=>{
  for(const result of ['neutral','unreleased','crash']){
    const a=start('xbox',undefined,false,{xbox:true});
    assert.deepEqual(a.child.stdin.writes[1],{mode:'pad',slot:2,virtualXbox:true,confirm:true});
    a.child.line('ready xbox 0');const d=await a.opening;
    assert.equal(d.xboxIndex,0);
    assert(!d.key([1024]));assert(!d.write([4,0,0]));
    assert(d.write([0,0,0,0,0,0,0]));
    for(let i=0;i<64;i++)assert(d.write([i,0,0,0,0,0,0]));
    d.close();
    if(result==='crash')a.child.finish(1);
    else {a.child.line(result+'\nclosed');a.child.finish();}
    assert.equal(await a.barrier,result==='neutral');
    assert.equal(a.children.length,1);
  }
});
test('slow XInput teardown has time to verify the slot, but no more guest input or unbounded wait',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const stuck of [false,true]){
    const a=start('xbox',undefined,false,{xbox:true});
    a.child.line('ready xbox 1');
    const d=await a.opening;
    a.controller.abort();
    assert(a.child.stdin.destroyed);
    assert(!d.write([1,0,0,0,0,0,0]));
    t.mock.timers.tick(1650);
    assert(!a.child.killed);
    await pending(a.barrier);
    if(stuck){
      t.mock.timers.tick(1150);
      assert(a.child.killed);
      assert.equal(await a.barrier,false);
    }else{
      a.child.line('neutral\nclosed');a.child.finish();
      assert.equal(await a.barrier,true);
    }
    assert.equal(a.children.length,1);
  }
});
test('a system device never accepts generic readiness or a position beyond the fourth',async()=>{
  for(const reply of ['ready','ready xbox 4','ready xbox -1','ready xbox 00']){
    const a=start('xbox',undefined,false,{xbox:true});
    a.child.line(reply);a.child.finish();await assert.rejects(a.opening);
    assert(!await a.barrier);
  }
});
