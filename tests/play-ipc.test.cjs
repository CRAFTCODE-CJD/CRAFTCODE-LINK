'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {playIPC}=require('../src/play/ipc.cjs');
const {openDevice}=require('../src/play/device.cjs');
const {encode}=require('../src/play/protocol.cjs');
const target={window:4,process:5,thread:6,started:'7'};

function make(t,options={},role='host'){
  const token=randomUUID(),channel=randomUUID(),peer='test';
  const context={role,room:{},link:{card:{id:'friend',device:'device-a'}},wire:{}};
  const notes=[],data=[],grants=[];let task,key,now=100,calls=0,ended=0;
  const adapter=playIPC({
    handle:(_,fn)=>task=fn,route:who=>who===peer?context:null,
    now:()=>now,focused:()=>true,
    shortcut:{register:(_,fn)=>{key=fn;return true;},unregister:()=>{key=null;}},
    emit:event=>{
      if(event.snapshot)notes.push(event.snapshot);
      else if(event.type==='play-packet')data.push(JSON.parse(event.data));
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
  const hello=data.shift();
  assert.equal(hello.op,role==='host'?'seatHello':'seatProbe');
  return {call,context,adapter,token,channel,offer,receive,data,notes,grants,hello,key:()=>key,calls:()=>calls,ended:()=>ended,step:n=>{now+=n;adapter.poll();}};
}
test('Chrome address permission requires the probed active selection and an explicit text offer from the host panel',async t=>{
  for(const source of ['chrome','other','overlay']){
    const devices=[];let panel;
    const result=source==='other'?'turn':'turn-chrome';
    const f=make(t,{overlay:p=>{panel=p;return {close(){}};},seats:async()=>result,
      open:args=>{devices.push(args);return {close(){},write:()=>true,key:()=>true};}});
    const receive=(op,fields,grant)=>f.call('receive',{data:encode(op,grant,fields),fast:false});
    receive('seatProbe',{epoch:randomUUID()});
    const {host,guest,ticket}=f.data.find(p=>p.op==='seatTicket');
    receive('keyHello',{host,guest,ticket});
    f.adapter.selection(f.token,target);assert(f.call('share'));
    const offer=extra=>f.call('offer',{mode:'both',slot:2,text:true,addressBar:true,...extra});
    assert(!offer());assert.equal(await f.call('seats'),result);
    assert(!offer({token:randomUUID()}));assert(!offer({text:false}));assert(!offer({addressBar:1}));
    if(source==='other')assert(!offer());
    if(source==='overlay')assert(panel.offer('test',f.channel,'both',2,undefined,true,true));
    else assert(offer({addressBar:source==='chrome'}));
    const invitation=f.data.find(p=>p.op==='seatOffer');
    assert(invitation.text);await receive('accept',{text:true},invitation.grant);
    assert.equal(devices.length,1);assert.equal(devices[0].text,true);
    assert.equal(devices[0].addressBar,source==='chrome'?true:undefined);
    assert(!JSON.stringify([f.data,f.notes]).includes('addressBar'));
  }
});
test('only local guest acceptance records the two device flags once and never sends mappedPad',async t=>{
  for(const [mappedPad,text] of [[true,false],[false,true],[false,false]]){
    const records=[],f=make(t,{recordDevice:(...args)=>records.push(args)},'guest');
    const grant=randomUUID(),ticket=randomUUID(),handshake={host:randomUUID(),guest:f.hello.epoch,ticket};
    const receive=(op,id,fields)=>f.call('receive',{data:encode(op,id,fields),fast:false});
    receive('seatTicket',undefined,handshake);
    receive('keyHello',undefined,handshake);
    receive('seatOffer',grant,{mode:text?'both':'actions',slot:2,ticket,...(text&&{text:true})});
    assert.equal(f.call('accept',{grant,mappedPad:'invalid',text}),false);
    assert.equal(f.call('accept',{grant,mappedPad,text:!text}),false);
    assert.equal(f.call('accept',{grant:randomUUID(),mappedPad,text}),false);
    assert.deepEqual(records,[]);
    const local={grant,...(mappedPad&&{mappedPad}),...(text&&{text})};
    assert.equal(f.call('accept',local),true);
    assert.equal(f.call('accept',local),false);
    assert.deepEqual(records,[[mappedPad,text]]);
    assert.deepEqual(f.data.at(-1),{v:1,op:'accept',grant,...(text&&{text:true})});
  }
  const host=make(t,{recordDevice:()=>assert.fail('remote accept is not a local device selection')});
  host.adapter.selection(host.token,target);host.call('share');assert(host.offer());
  await host.receive('accept',host.data[0].grant);
});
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
test('aborting a just-confirmed window cancels only its pending permission',t=>{
  const f=make(t);
  f.adapter.selection(f.token,target);
  f.adapter.cancelSelection(f.token);
  assert.equal(f.call('share'),false);
  const next=randomUUID();
  f.adapter.selection(next,target);
  f.adapter.cancelSelection(f.token);
  assert.equal(f.call('share',{token:next}),true);
  f.adapter.cancelSelection(next);
  assert.equal(f.call('end',{token:next}),true);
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
  const log=[],p={gameRole:'host',peer:'actual-peer',channel:'private-wire',phase:'watch',slot:0,grant:''};
  let roster={names:new Map([[p.peer,'Player']]),friends:[{id:'actual-contact',name:'Friend'}]};
  const model=panelModel({lobby:{roster:()=>roster,invite:id=>log.push(id)},read:()=>({game:{phase:'local'},sharing:true,peers:[p]}),
    offer:(...args)=>log.push(args),revoke:(...args)=>log.push(args)},'turn');
  const view=model.render(),id=view.players[0].id,fid=view.friends[0].id;
  assert.doesNotMatch(JSON.stringify(view),/private-wire|actual-contact|actual-peer/);
  assert.equal(model.command({op:'offer',id:fid,mode:'actions',slot:1}),false);
  assert.equal(model.command({op:'invite',id}),false);
  assert.equal(model.command({op:'offer',id,mode:'pad',slot:1}),false);
  model.command({op:'invite',id:fid});model.command({op:'offer',id,mode:'actions',slot:2});
  assert.deepEqual(log,['actual-contact',['actual-peer','private-wire','actions',2]]);
  p.request={id:'private-request',slot:2,mode:'actions'};
  const review=model.render();
  assert.equal(model.command({op:'offer',id,mode:'actions',slot:2}),false);
  assert.doesNotMatch(JSON.stringify(review),/private-request|actual-peer|private-wire/);
  const key=review.players[0].id;
  model.command({op:'offer',id:key,mode:'actions',slot:3});
  assert.deepEqual(log.at(-1),['actual-peer','private-wire','actions',3,'private-request']);
  p.request=null;assert.equal(model.command({op:'offer',id:key,mode:'actions',slot:3}),false);
  p.grant='grant-a';const old=model.render().players[0].id;p.grant='grant-b';
  assert.equal(model.command({op:'revoke',id:old}),false);
  roster.friends=[];assert.equal(model.command({op:'invite',id:fid}),false);
  roster=null;assert.equal(model.command({op:'offer',id,mode:'actions',slot:2}),false);
});

test('overlay revokes just the turn and a previous device cannot cancel or revoke its replacement',async t=>{
  const {panelModel}=require('../src/play/overlay.cjs');
  let panel,closed=0;
  const f=make(t,{focused:()=>false,overlay:params=>{
    panel=panelModel({...params,lobby:{roster:()=>({names:new Map([['test','Player']]),friends:[]})}},'turn');
    return {close(){closed++;}};
  }});
  f.adapter.selection(f.token,target);assert(f.call('share'));
  const owner=f.adapter.captureAuthority('host');
  const player=()=>panel.render().players[0];
  const packet=(channel,op,fields,grant)=>f.call('receive',{channel,data:encode(op,grant,fields),fast:false});
  function request(channel){
    packet(channel,'seatProbe',{epoch:randomUUID()});
    const ticket=f.data.at(-1).ticket;
    packet(channel,'seatRequest',{ticket,slot:2,mode:'both'});
    assert.equal(player().request.slot,2);
    return {ticket,id:player().id};
  }
  async function activate(channel,id){
    assert(panel.command({op:'offer',id,mode:'both',slot:2}));
    const grant=f.data.at(-1).grant;
    packet(channel,'retain',undefined,grant);
    await packet(channel,'accept',undefined,grant);
    packet(channel,'ready',undefined,grant);
    assert.equal(player().phase,'active');
    return {grant,id:player().id};
  }
  const first=request(f.channel),old=await activate(f.channel,first.id);
  assert(panel.command({op:'revoke',id:old.id}));
  assert.equal(f.ended(),1);assert(f.grants[0].aborted);
  assert.equal(player().phase,'watch');assert.equal(f.adapter.snapshot().sharing,true);
  assert.equal(f.adapter.snapshot().peers[0].channel,f.channel);
  assert.equal(f.adapter.captureAuthority('host'),owner);assert.equal(closed,0);
  f.context.link.card.device='device-b';
  const next=randomUUID();assert(f.call('bind',{channel:next}));
  const second=request(next);
  assert(!panel.command({op:'dismiss',id:first.id}));
  packet(f.channel,'seatCancel',{ticket:first.ticket});
  packet(next,'seatCancel',{ticket:first.ticket});
  assert.equal(player().id,second.id);
  const current=await activate(next,second.id);
  assert(!panel.command({op:'revoke',id:old.id}));
  packet(f.channel,'stop',undefined,old.grant);
  packet(next,'stop',undefined,old.grant);
  assert.equal(player().phase,'active');assert.equal(f.ended(),1);
  assert(panel.command({op:'revoke',id:current.id}));
  assert.equal(f.ended(),2);assert.equal(player().phase,'watch');
  assert.equal(f.adapter.snapshot().sharing,true);assert.equal(closed,0);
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

test('room shutdown waits for release even after a disconnect or repeated reset',async t=>{
  for(const outcome of ['confirmed','failed','disconnected']){
    const release=Promise.withResolvers();
    let active,closes=0;
    const f=make(t,{open:async ({trackClose,signal})=>{
      active=signal;trackClose(release.promise);
      return {write:()=>true,close:()=>closes++};
    }});
    f.adapter.selection(f.token,target);assert(f.call('share'));assert(f.offer());
    const {grant}=f.data.at(-1);
    await f.receive('accept',grant);f.receive('ready',grant);
    assert(!f.adapter.releasing());
    if(outcome==='disconnected')f.call('drop');
    f.adapter.reset();
    assert(active.aborted);assert(f.adapter.releasing());
    const first=f.adapter.whenReleased();
    f.adapter.reset();
    const second=f.adapter.whenReleased();
    assert.equal(closes,1);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(await Promise.race([first,second,Promise.resolve('pending')]),'pending');
    release.resolve(outcome!=='failed');
    assert.equal(await first,outcome!=='failed');
    assert.equal(await second,outcome!=='failed');
    assert(!f.adapter.releasing());
    assert.equal(await f.adapter.whenReleased(),outcome!=='failed');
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

test('pre-game shortcut is opt-in, local, and ends before capture or a new room',t=>{
  let toggles=0,closes=0,active,focused=false;
  const f=make(t,{focused:()=>focused,launcher:options=>{
    active=options;return {toggle(){toggles++;},close(){closes++;}};
  }});
  assert.equal(f.key(),undefined);
  assert(!f.call('launcher',{enable:true}));focused=true;
  assert(f.call('launcher',{enable:true}));assert.equal(active.launcher,'host');
  assert.equal(active.read().sharing,false);
  const old=f.key();old();assert.equal(toggles,0,'focused LINK shows the room overlay');
  focused=false;old();assert.equal(toggles,1);
  assert.equal(f.calls(),0);
  f.adapter.selection(f.token,target);
  assert(!active.read());old();assert.equal(toggles,1);assert.equal(closes,1);
  assert.equal(f.key(),null);assert(!f.call('launcher',{enable:true}));
  f.adapter.reset();assert.equal(closes,1);
});
test('launcher failure leaves other hotkeys intact and cannot issue control actions',t=>{
  let closed=0,opened=0;
  const f=make(t,{shortcut:{register:()=>false,unregister:()=>assert.fail()},
    launcher:()=>({close(){closed++;}})});
  assert.equal(f.call('launcher',{enable:true}),'shortcut');assert.equal(closed,1);
  const {panelModel}=require('../src/play/overlay.cjs');
  const p={gameRole:'host',channel:'wire',peer:'peer',request:{id:'ticket',slot:2,mode:'actions'}};
  const model=panelModel({launcher:'host',read:()=>({game:{phase:'local'},peers:[p],sharing:false}),
    lobby:{roster:()=>({names:new Map([['peer','Demo']]),friends:[]})},
    offer:()=>assert.fail(),dismiss:()=>assert.fail(),openRoom:()=>{opened++;return true;}});
  const id=model.render().players[0].id;
  for(const op of ['revoke','offer','dismiss'])assert.equal(model.command({op,id,mode:'both',slot:2}),false);
  assert(model.command({op:'openRoom'}));assert.equal(opened,1);
});
test('retry checks profile, device, role and original room again when the new channels open',t=>{
  const f=make(t),role='host',previous=f.channel,channel=randomUUID();
  const canRetry=()=>f.call('canRetry',{role});
  assert(!canRetry());f.call('drop');assert(canRetry());
  assert(!f.call('canRetry',{role:'guest'}));assert(!f.call('canRetry',{role,channel}));
  const room=f.context.room;
  f.context.room={};assert(!canRetry());f.context.room=room;
  f.context.link.card.device='different';
  assert(!canRetry());assert(!f.call('bind',{previous,role,channel}));
  f.context.link.card.device='device-a';f.context.wire={};
  assert(f.call('bind',{previous,role,channel}));assert(!canRetry());
  assert.equal(f.notes.at(-1).peers[0].phase,'watch');assert.equal(f.calls(),0);
});

test('hosting decisions require current bid, foreground and exact connection and retire a pending capture',t=>{
  let focused=true,retired=0;
  const f=make(t,{focused:()=>focused,onRetire:()=>retired++});
  const receive=(op,fields)=>f.call('receive',{data:encode(op,undefined,fields),fast:false});
  const old=f.adapter.captureAuthority('host');
  assert(old);assert(!f.adapter.captureAuthority('guest'));
  f.adapter.selection(f.token,target);
  receive('seatProbe',{epoch:randomUUID()});
  const bid=f.data.find(p=>p.op==='gameReady').ticket;
  assert(!f.call('gameApprove',{bid}));
  assert(!f.call('gamePropose',{bid}));
  receive('gameAsk',{ticket:bid});
  assert.equal(f.adapter.snapshot().peers[0].proposed,true);
  focused=false;assert(!f.call('gameApprove',{bid}));
  focused=true;assert(!f.call('gameApprove',{bid,channel:randomUUID()}));
  assert(!f.call('gameApprove',{bid:randomUUID()}));
  assert(f.call('gameApprove',{bid}));
  assert.equal(retired,1);
  assert(!f.call('share'));assert(!f.adapter.captureAuthority('host'));
  assert(!f.offer());assert.equal(f.calls(),0);
  receive('gameLive',{ticket:bid});
  assert.equal(f.adapter.snapshot().peers[0].gameRole,'guest');
  assert(f.call('gameReturn',{bid}));
  assert(!f.adapter.captureAuthority('host'));
  receive('gameBack',{ticket:randomUUID()});
  assert(!f.adapter.captureAuthority('host'));
  receive('gameBack',{ticket:bid});
  assert(f.adapter.captureAuthority('host'));assert.notEqual(f.adapter.captureAuthority('host'),old);
  assert(!f.call('share'));
  assert.equal(f.calls(),0);
});

test('view-only permanently disarms an active selection, including late callbacks and held inputs',async t=>{
  let panel,closed=0;
  const f=make(t,{overlay:p=>{panel=p;return {pending:true,close(){closed++;p.gone();}};},seats:async()=>'turn'});
  f.adapter.selection(f.token,target);assert.equal(f.call('share'),true);
  assert.equal(f.offer(),false);assert.equal(f.key(),undefined);
  assert.equal(await f.call('seats'),'turn');assert.equal(f.offer(),true);
  const grant=f.data.at(-1).grant;
  await f.receive('accept',grant);f.receive('ready',grant);
  assert.equal(f.calls(),1);
  panel.status('view-only');
  assert.equal(f.ended(),1);assert(f.grants[0].aborted);assert.equal(f.key(),null);
  panel.foreground(true);panel.status('ready');
  assert.equal(closed,1);assert.equal(f.offer(),false);
  assert.equal(await f.call('seats'),'view-only');assert.equal(f.adapter.snapshot().overlay,'view-only');
  assert.equal(f.call('end'),true);assert.equal(closed,1);
});
test('a protected seat probe closes the overlay and releases its shortcut even if the watcher has not replied',async t=>{
  let closed=0,probes=0;
  const f=make(t,{overlay:()=>({close(){closed++;}}),seats:async()=>++probes===1?'view-only':'turn'});
  f.adapter.selection(f.token,target);assert(f.call('share'));
  assert.equal(await f.call('seats'),'view-only');assert.equal(closed,1);
  f.step(1500);assert.equal(await f.call('seats'),'view-only');assert.equal(probes,1);
  assert.equal(f.offer(),false);assert.equal(f.call('xboxCheck'),false);
  assert.equal(f.call('xboxSetup'),false);assert.equal(f.call('end'),true);
  const token=randomUUID();
  f.adapter.selection(token,{...target,window:41});assert(f.call('share',{token}));
  assert.equal(await f.call('seats',{token}),'turn');
  assert.equal(f.call('offer',{token,mode:'pad',slot:2,virtualXbox:true}),false);
  assert.equal(f.call('offer',{token,mode:'both',slot:2}),true);
});
test('a synchronous view-only watcher never leaves a panel attached',t=>{
  let closed=0;
  const f=make(t,{overlay:p=>{p.status('view-only');return {close(){closed++;}};}});
  f.adapter.selection(f.token,target);assert(f.call('share'));
  assert.equal(f.offer(),false);assert.equal(closed,1);assert.equal(f.adapter.snapshot().overlay,'view-only');
});

test('ending a paused session retires its watcher, both callbacks and the retained seat',async t=>{
  let panel,closed=0,parked=0;
  const f=make(t,{overlay:p=>{panel=p;return {close(){closed++;},park(){parked++;}};}});
  f.adapter.selection(f.token,target);assert(f.call('share'));assert(f.offer());
  const {grant}=f.data[0];
  f.receive('retain',grant);await f.receive('accept',grant);f.receive('ready',grant);
  assert(f.call('park'));assert.equal(parked,1);assert.equal(f.ended(),1);
  assert.equal(f.grants[0].aborted,true);assert.equal(closed,0);
  f.key()();f.adapter.poll();
  assert.equal(closed,1);assert.equal(f.key(),null);assert.equal(panel.read(),null);
  panel.foreground(true);assert.equal(panel.offer('test',f.channel,'both',2),false);
  assert.equal(f.calls(),1);assert.equal(f.adapter.snapshot().peers[0].grant,'');
  f.adapter.reset();assert.equal(closed,1);
});

test('only the committed local capture path selects whole-window mouse mapping, reset on every selection',async t=>{
  const received=[];
  const f=make(t,{open:async args=>{
    received.push([args.mode,args.windowFrame===true]);
    return {write:()=>true,close(){}};
  }});
  for(const [mode,frame] of [['both',true],['pointer',false],['actions',true],['pointer',true],['both',false]]){
    const token=randomUUID();
    f.adapter.selection(token,target,frame);
    assert(f.call('share',{token,windowFrame:!frame}));
    assert(f.call('offer',{token,slot:2,mode,windowFrame:!frame}));
    const {grant}=f.data.at(-1);
    await f.receive('accept',grant);f.receive('ready',grant);
    assert(f.call('end',{token}));
  }
  assert.deepEqual(received,[['both',true],['pointer',false],['actions',false],['pointer',true],['both',false]]);
  assert.doesNotMatch(JSON.stringify(f.data),/windowFrame/);
});
