'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {playIPC}=require('../src/play/ipc.cjs');
const {openDevice}=require('../src/play/device.cjs');
const {encode}=require('../src/play/protocol.cjs');
const target={window:4,process:5,thread:6,started:'7'};

function make(t,options={}){
  const token=randomUUID(),channel=randomUUID(),peer='test';
  const context={role:'host',room:{},link:{card:{id:'friend',device:'device-a'}},wire:{}};
  const notes=[],data=[],grants=[];let task,key,now=100,calls=0,ended=0;
  const adapter=playIPC({
    handle:(_,fn)=>task=fn,route:who=>who===peer?context:null,
    now:()=>now,focused:()=>true,
    shortcut:{register:(_,fn)=>{key=fn;return true;},unregister:()=>{key=null;}},
    emit:event=>{
      if(event.snapshot)notes.push(event.snapshot);
      else data.push(JSON.parse(event.data));
    },
    open:async args=>{
      calls++;assert.equal(args.target,target);assert.equal(args.slot,2);
      grants.push(args.signal);return {write:()=>true,close:()=>ended++};
    },
    ...options
  });
  const call=(op,fields={})=>task({op,peer,token,channel,...fields});
  t.after(()=>adapter.reset());
  const offer=()=>call('offer',{mode:'both',slot:2});
  const receive=(op,grant)=>call('receive',{data:encode(op,grant),fast:false});
  assert.equal(call('bind'),true);
  return {call,context,adapter,token,offer,receive,data,notes,grants,key:()=>key,calls:()=>calls,ended:()=>ended,step:n=>{now+=n;adapter.poll();}};
}
test('only a current selection from main can authorize a seat, and the shortcut must work',async t=>{
  const f=make(t,{shortcut:{register:()=>false,unregister:()=>assert.fail()}});
  assert.equal(f.call('share',{target}),false);
  f.adapter.selection(f.token,target);
  assert.equal(f.call('share',{token:'old'}),false);f.step(15001);
  assert.equal(f.call('share'),false);
  f.adapter.selection(f.token,target);assert.equal(f.call('share'),true);
  assert.equal(f.call('share'),false);
  assert.equal(f.offer(),'shortcut');assert.equal(f.calls(),0);assert.deepEqual(f.data,[]);
});
test('local emergency stop revokes exactly once and a replay cannot reacquire the game',async t=>{
  const f=make(t);
  f.adapter.selection(f.token,target);f.call('share');
  assert.equal(f.offer(),true);assert.equal(f.calls(),0);
  const grant=f.data[0].grant;
  await f.receive('accept',grant);f.receive('ready',grant);
  assert.equal(f.calls(),1);assert.equal(f.grants[0].aborted,false);
  f.key()();assert.equal(f.key(),null);assert.equal(f.grants[0].aborted,true);
  assert.equal(f.ended(),1);await f.receive('accept',grant);f.call('emergency');
  assert.equal(f.calls(),1);assert.equal(f.ended(),1);
  assert.equal(f.call('end',{token:'other'}),false);
  assert.equal(f.call('end'),true);assert.equal(f.offer(),false);
});
test('changing device while accepted or querying seats invalidates the response',async t=>{
  let finish;
  const f=make(t,{seats:()=>new Promise(resolve=>finish=resolve)});
  f.adapter.selection(f.token,target);f.call('share');
  const pending=f.call('seats');f.offer();
  await f.receive('accept',f.data[0].grant);
  f.context.link.card.device='device-b';f.step(20);
  assert.equal(f.ended(),1);assert.equal(f.key(),null);assert.equal(f.offer(),false);
  f.adapter.reset();finish(15);assert.equal(await pending,null);
});
test('helper launch failures leave no active grant, held shortcut or pending approval',async t=>{
  const f=make(t,{open:args=>openDevice(args,()=>{throw Error('missing helper');})});
  f.adapter.selection(f.token,target);f.call('share');f.offer();
  await f.receive('accept',f.data[0].grant);
  assert.equal(f.key(),null);assert.equal(f.notes.at(-1).reason,'device');
  assert.equal(f.notes.at(-1).peers[0].phase,'watch');
  assert.equal(f.data.at(-1).op,'stop');
});
test('missing permission, a lost session or an absent device must block execution',async t=>{
  const f=make(t,{focused:()=>false});
  f.adapter.selection(f.token,target);f.call('share');
  assert.equal(f.offer(),false);assert.equal(f.call('seats'),null);
  assert.equal(f.call('bind',{peer:'stranger'}),false);
  assert.equal(f.calls(),0);
});

test('overlay is scoped to one selected game and does not authorize an unfocused main window',async t=>{
  let active,closed=0;
  const f=make(t,{focused:()=>false,overlay:params=>{active=params;return {close(){closed++;}};}});
  f.adapter.selection(f.token,target);assert.equal(f.call('share'),true);
  assert.equal(f.offer(),false);
  assert.equal(active.offer('test','old','actions',2),false);
  const old=active;
  f.call('end');assert.equal(closed,1);assert.equal(old.read(),null);
  assert.equal(old.offer('test','old','actions',2),false);
  f.adapter.selection('second',target);assert.equal(f.call('share',{token:'second'}),true);
  const channel=active.read().peers[0].channel;
  assert.equal(old.offer('test',channel,'actions',2),false);
  assert(active.offer('test',channel,'actions',2));assert.equal(f.calls(),0);
  assert(f.key());f.adapter.reset();assert.equal(closed,2);assert.equal(f.key(),null);
});

test('overlay only acts on current friends or current player references without exposing session or device identifiers',()=>{
  const {panelModel}=require('../src/play/overlay.cjs');
  const log=[],p={peer:'actual-peer',channel:'private-wire',phase:'watch',slot:0,grant:''};
  let roster={names:new Map([[p.peer,'Player']]),friends:[{id:'actual-contact',name:'Friend'}]};
  const model=panelModel({lobby:{roster:()=>roster,invite:id=>log.push(id)},read:()=>({sharing:true,peers:[p]}),
    offer:(...args)=>log.push(args),revoke:(...args)=>log.push(args)},2);
  const view=model.render(),id=view.players[0].id,fid=view.friends[0].id;
  assert.doesNotMatch(JSON.stringify(view),/private-wire|actual-contact|actual-peer/);
  assert.equal(model.command({op:'offer',id:fid,mode:'actions',slot:1}),false);
  assert.equal(model.command({op:'invite',id}),false);
  assert.equal(model.command({op:'offer',id,mode:'pad',slot:1}),false);
  model.command({op:'invite',id:fid});model.command({op:'offer',id,mode:'pad',slot:2});
  assert.deepEqual(log,['actual-contact',['actual-peer','private-wire','pad',2]]);
  p.grant='grant-a';const old=model.render().players[0].id;p.grant='grant-b';
  assert.equal(model.command({op:'revoke',id:old}),false);
  roster.friends=[];assert.equal(model.command({op:'invite',id:fid}),false);
  roster=null;assert.equal(model.command({op:'offer',id,mode:'actions',slot:2}),false);
});

test('stopping a broadcast reserves a turn only for the exact reselected window, with emergency revoke available',async t=>{
  for(const change of [null,'window','started','emergency','gone']){
    let panel;
    const f=make(t,{overlay:params=>{panel=params;return {close(){}};}});
    f.adapter.selection(f.token,target);assert(f.call('share'));assert(f.offer());
    const {grant}=f.data[0];
    f.receive('retain',grant);await f.receive('accept',grant);f.receive('ready',grant);
    assert.equal(f.calls(),1);
    assert(!f.call('park',{token:'old'}));assert(f.call('park'));
    assert.equal(f.ended(),1);assert(f.grants[0].aborted);
    f.step(90000);assert.equal(f.notes.at(-1).peers[0].cause,'screen');assert(!f.offer());
    if(change==='emergency')f.key()();
    if(change==='gone')panel.gone();
    const owner=change==='window'?{...target,window:101}:change==='started'?{...target,started:'18'}:{...target};
    const token=randomUUID();
    f.adapter.selection(token,owner);assert(f.call('share',{token}));
    assert(!f.call('end'));panel.foreground(true);
    const {round,phase,cause}=f.notes.at(-1).peers[0];
    if(change){
      assert.equal(phase,'watch');assert.equal(f.key(),null);continue;
    }
    assert.equal(phase,'paused');assert.equal(cause,'guest');
    await f.call('receive',{data:encode('back',grant,{round}),fast:false});
    assert.equal(f.calls(),2);assert.equal(f.notes.at(-1).peers[0].grant,grant);
    f.key()();assert.equal(f.ended(),2);
  }
});

test('disappearing selection tears down the watcher immediately, even without any peers',async t=>{
  let panel,closed=0,resolve;
  const f=make(t,{overlay:p=>{panel=p;return {close(){closed++;p.gone();}};},seats:()=>new Promise(r=>resolve=r)});
  f.call('drop');f.adapter.poll();
  f.adapter.selection(f.token,target);assert(f.call('share'));
  const pending=f.call('seats');
  panel.gone();panel.gone();resolve([1,2]);
  assert.equal(closed,1);assert.equal(panel.read(),null);assert.equal(await pending,null);
  assert.equal(f.call('seats'),null);assert.equal(f.call('end'),false);
  assert.equal(f.notes.at(-1).sharing,false);
});

test('each repeated session releases the device, shortcut and panel once and ignores stale callbacks',async t=>{
  let panel,closed=0;
  const f=make(t,{overlay:p=>{panel=p;return {close(){closed++;if(closed%2)throw Error('window already gone');}};}});
  for(let turn=1;turn<=25;turn++){
    if(turn>1)assert(f.call('bind'));
    const token=randomUUID(),old=panel;
    f.adapter.selection(token,target);
    assert(f.call('share',{token}));old?.gone();
    assert(f.call('offer',{token,mode:'both',slot:2}));
    const {grant}=f.data.at(-1);
    await f.receive('accept',grant);f.receive('ready',grant);
    assert(f.key());assert(!f.grants.at(-1).aborted);
    if(turn%3===0)panel.gone();
    if(turn%3===1)assert(f.call('end',{token}));
    f.adapter.reset();f.adapter.reset();
    assert.equal(f.key(),null);assert(f.grants.at(-1).aborted);
    assert.equal(f.ended(),turn);assert.equal(closed,turn);assert.equal(panel.read(),null);
    assert.deepEqual(f.notes.at(-1).peers,[]);assert.equal(f.notes.at(-1).sharing,false);
  }
});

test('ending a share aborts its in-flight seat helper without waiting for the timeout',async t=>{
  const {EventEmitter}=require('node:events');
  const {PassThrough}=require('node:stream');
  const {availableSeats}=require('../src/play/device.cjs');
  let killed=0;
  const launch=()=>Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),exitCode:null,kill(){killed++;}
  });
  const f=make(t,{seats:(target,signal)=>availableSeats(target,signal,launch)});
  f.adapter.selection(f.token,target);assert(f.call('share'));
  const check=f.call('seats');assert.equal(killed,0);
  assert(f.call('end'));assert.equal(killed,1);
  assert.equal(await check,null);f.adapter.reset();assert.equal(killed,1);
});
