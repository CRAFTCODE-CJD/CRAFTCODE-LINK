'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {playIPC,modePermissions,DEFAULT_PLAY_HOTKEY}=require('../src/play/ipc.cjs');
const target={window:4,process:5,thread:6,started:'7'};

function make(t,options={}){
  const token=randomUUID(),channel=randomUUID(),peer='test';
  const context={role:options.role||'host',room:{},link:{card:{id:'friend',device:'device-a'}},wire:{}};
  const notes=[],packets=[],events=[];let task,key,now=100,opens=0,registerCalls=0,unregisterCalls=0;
  const adapter=playIPC({
    handle:(_,fn)=>task=fn,route:who=>who===peer?context:null,
    now:()=>now,focused:options.focused||(()=>true),
    shortcut:{register:(accel,fn)=>{registerCalls++;if(options.noShortcut)return false;key=fn;return true;},unregister:()=>{unregisterCalls++;key=null;}},
    emit:event=>{
      if(event.snapshot)notes.push(event.snapshot);
      else if(event.type==='play-packet')packets.push(event);
      else events.push(event);
    },
    open:async()=>{opens++;return {write:()=>true,close:()=>{}};},
    ...options
  });
  const call=(op,fields={})=>task({op,peer,token,channel,...fields});
  t.after(()=>adapter.reset());
  const offer=(mode='pad',slot=2)=>call('offer',{mode,slot});
  assert.equal(call('bind'),true);
  return {call,context,adapter,token,channel,offer,packets,notes,events,opens:()=>opens,key:()=>key,keyCount:()=>registerCalls,unregisterCount:()=>unregisterCalls,
    step:n=>{now+=n;adapter.poll();}};
}

test('RP-07: only a current selection authorizes sharing; legacy and new offers never create a grant or device',async t=>{
  const f=make(t);
  assert.equal(f.call('share',{target}),false);
  f.adapter.selection(f.token,target);
  assert.equal(f.call('share',{token:'old'}),false);f.step(15001);
  assert.equal(f.call('share'),false);
  f.adapter.selection(f.token,target);assert.equal(f.call('share'),true);
  assert.equal(f.call('share'),false);
  assert.equal(f.key()??null,null,'emergency shortcut is not armed before any offer');
  // Legacy window-input modes are refused with the typed update requirement.
  for(const mode of ['actions','pointer','both']){
    const refused=f.call('offer',{mode,slot:2});
    assert.equal(refused.ok,false,mode);
    assert.equal(refused.code,'UNSUPPORTED',mode);
    assert.equal(refused.detail,'UPDATE_REQUIRED',mode);
    assert.equal(refused.message,'REMOTE_PLAY_UPDATE_REQUIRED',mode);
  }
  // New system modes return the honest typed NEEDS_INSTALL refusal by default.
  const refused=f.call('offer',{mode:'pad',slot:2});
  assert.equal(refused.ok,false);
  assert.equal(refused.code,'NEEDS_INSTALL');
  assert.equal(refused.status,'NEEDS_INSTALL');
  assert.equal(refused.reason,'DRIVER_NOT_INSTALLED');
  assert.equal(refused.detail,'SYSTEM_INPUT_NOT_READY');
  assert.equal(f.opens(),0,'no legacy device helper is opened');
  assert.equal(f.notes.at(-1).peers[0].grant,'');
  // Invalid modes/slots are still rejected.
  assert.equal(f.call('offer',{mode:'system',slot:2}).detail,'UPDATE_REQUIRED');
  assert.equal(f.call('offer',{mode:'pad',slot:0}),false);
  assert.equal(f.call('offer',{mode:'pad',slot:9}),false);
  // Injection of an available backend cannot reopen the legacy v1 path.
  f.adapter.reset();
  const b=make(t,{backend:()=>({driver:'AVAILABLE',pad:'AVAILABLE',keyboard:'AVAILABLE',mouse:'AVAILABLE',helper:'AVAILABLE'})});
  b.adapter.selection(b.token,target);assert.equal(b.call('share'),true);
  const modern=b.call('offer',{mode:'keyboard',slot:3});
  assert.equal(modern.ok,false);assert.equal(modern.code,'UNSUPPORTED');assert.equal(modern.detail,'V2_RUNTIME_NOT_CONNECTED');
  assert.equal(b.opens(),0);
});

test('RP-07: missing shortcut or lost selection blocks execution; emergency shortcut register failure is reported',async t=>{
  const f=make(t,{noShortcut:true});
  f.adapter.selection(f.token,target);assert.equal(f.call('share'),true);
  assert.equal(f.call('offer',{mode:'pad',slot:2}),'shortcut');
  assert.equal(f.opens(),0);
  const g=make(t,{focused:()=>false});
  g.adapter.selection(g.token,target);assert.equal(g.call('share'),true);
  assert.equal(g.call('offer',{mode:'pad',slot:2}),false);
  assert.equal(g.call('seats'),null);
  assert.equal(g.call('bind',{peer:'stranger'}),false);
  assert.equal(g.opens(),0);
});

test('RP-07: legacy v1 offer received over the compatibility channel gets typed refusal and no input',async t=>{
  const f=make(t,{role:'guest'});
  f.adapter.selection(f.token,target);assert.equal(f.call('share'),true);
  const grant=randomUUID();
  for(const mode of ['actions','pointer','both','pad']){
    const before=f.packets.length;
    assert.equal(f.call('receive',{data:JSON.stringify({v:1,op:'offer',grant,mode,slot:2}),fast:false}),true);
    const sent=f.packets.slice(before);
    assert.equal(sent.length,2);
    assert.deepEqual(sent.map(p=>JSON.parse(p.data)),[
      {v:1,op:'ended',grant,reason:'unsupported'},
      {v:1,op:'stop',grant},
    ]);
    assert.ok(sent.every(p=>p.fast===false));
    assert.equal(f.notes.at(-1).reason,'update');
    assert.equal(f.notes.at(-1).peers[0].grant,'');
    assert.equal(f.notes.at(-1).peers[0].updateRequired,true);
    assert.equal(f.opens(),0);
  }
  // v1 state frames are ignored entirely (no applied input, no new packets).
  const before=f.packets.length;
  f.call('receive',{data:JSON.stringify({v:1,op:'state',grant,seq:1,edge:0,tick:1,state:[1,10,20]}),fast:true});
  f.call('receive',{data:JSON.stringify({v:1,op:'edge',grant,seq:1,edge:1,tick:1,state:[16,10,20]}),fast:false});
  assert.equal(f.packets.length,before);
  assert.equal(f.opens(),0);
  assert.equal(f.notes.at(-1).peers[0].grant,'');
});

test('RP-07: seats returns a typed system refusal and never launches an input helper',async t=>{
  const f=make(t);
  assert.equal(f.call('seats'),null,'no active selection');
  f.adapter.selection(f.token,target);assert.equal(f.call('share'),true);
  const seats=f.call('seats');
  assert.equal(seats.ok,false);
  assert.equal(seats.code,'NEEDS_INSTALL');
  assert.equal(seats.detail,'SYSTEM_INPUT_NOT_READY');
  assert.equal(seats.reason,'DRIVER_NOT_INSTALLED');
  assert.equal(seats.status,'NEEDS_INSTALL');
  assert.equal(f.opens(),0);
});

test('RP-07: overlay is scoped to one selected game and cannot grant legacy input',async t=>{
  let active,closed=0,focused=false;
  const f=make(t,{focused:()=>focused,overlay:params=>{active=params;return {close(){closed++;}};}});
  f.adapter.selection(f.token,target);assert.equal(f.call('share'),true);
  assert.equal(f.call('offer',{mode:'pad',slot:2}),false);
  focused=true;
  assert.equal(active.revoke('test','old'),undefined);
  assert.equal(active.read().sharing,true);
  assert.equal(active.read().peers[0].grant,'');
  assert.equal(f.call('offer',{mode:'actions',slot:2}).detail,'UPDATE_REQUIRED');
  const old=active;
  f.call('end');assert.equal(closed,1);assert.equal(old.read(),null);
  f.adapter.selection('second',target);assert.equal(f.call('share',{token:'second'}),true);
  assert.equal(f.call('offer',{token:'second',mode:'actions',slot:2}).detail,'UPDATE_REQUIRED');
  assert.equal(f.call('offer',{token:'second',mode:'pad',slot:2}).code,'NEEDS_INSTALL');
  assert(f.key(),'emergency shortcut is armed for an explicit system-input offer attempt');
  f.adapter.reset();assert.equal(closed,2);assert.equal(f.key(),null);
});

test('RP-07: overlay model renders roster without broadcast, only invites/revokes and exposes no private identifiers',()=>{
  const {panelModel}=require('../src/play/overlay.cjs');
  const log=[],p={peer:'actual-peer',channel:'private-wire',phase:'watch',slot:0,grant:''};
  let roster={names:new Map([[p.peer,'Player']]),friends:[{id:'actual-contact',name:'Friend'}]};
  const model=panelModel({lobby:{roster:()=>roster,invite:id=>log.push(id)},
    read:()=>({sharing:true,peers:[p]}),revoke:(...args)=>log.push(args)});
  const view=model.render(),id=view.players[0].id,fid=view.friends[0].id;
  assert.doesNotMatch(JSON.stringify(view),/private-wire|actual-contact|actual-peer/);
  assert.equal(view.protocol,2);assert.equal(view.legacyInput,false);
  // All legacy offer/mode commands are rejected; inspect and invite still work safely.
  assert.equal(model.command({op:'offer',id:fid,mode:'actions',slot:1}),false);
  assert.equal(model.command({op:'offer',id:id,mode:'pad',slot:2}),false);
  assert.equal(model.command({op:'offer',id:id,mode:'keyboard',slot:2}),false);
  assert.equal(model.command({op:'invite',id}),false);
  model.command({op:'invite',id:fid});
  assert.deepEqual(log,['actual-contact']);
  p.grant='grant-a';const old=model.render().players[0].id;p.grant='grant-b';
  assert.equal(model.command({op:'revoke',id:old}),false);
  roster.friends=[];assert.equal(model.command({op:'invite',id:fid}),false);
  roster=null;assert.equal(model.render(),null);
  assert.equal(model.command({op:'offer',id,mode:'actions',slot:2}),false);
});

test('RP-07: hotkey payload exposes protocol/cutover state and modePermissions only accepts system types',(t)=>{
  const f=make(t);
  const status=f.call('status');
  assert.deepEqual(status.protocol,{version:2,legacyInput:false});
  assert.equal(status.backend.driver,'NEEDS_INSTALL');
  assert.deepEqual(modePermissions('pad'),{pad:true,keyboard:false,mouse:false});
  assert.deepEqual(modePermissions('keyboard'),{pad:false,keyboard:true,mouse:false});
  assert.deepEqual(modePermissions('mouse'),{pad:false,keyboard:false,mouse:true});
  for(const legacy of ['actions','pointer','both',''])assert.equal(modePermissions(legacy),null);
  assert.equal(DEFAULT_PLAY_HOTKEY,'Shift+`');
  f.adapter.reset();
});

test('RP-07: reset and repeated selections release overlay and shortcut once, ignoring stale callbacks',async t=>{
  let active,closed=0;
  const f=make(t,{overlay:p=>{active=p;return {close(){closed++;if(closed%2)throw Error('window already gone');}};}});
  for(let turn=1;turn<=15;turn++){
    if(turn>1)assert(f.call('bind'));
    const token=randomUUID(),old=active;
    f.adapter.selection(token,target);
    assert(f.call('share',{token}));
    old?.gone();
    const refused=f.call('offer',{token,mode:'actions',slot:2});
    assert.equal(refused.detail,'UPDATE_REQUIRED');
    assert(!f.notes.at(-1).peers.some(p=>p.grant));
    if(turn%3===0)active.gone();
    if(turn%3===1)assert(f.call('end',{token}));
    f.adapter.reset();f.adapter.reset();
    assert.equal(closed,turn);assert.equal(active.read(),null);
    assert.equal(f.notes.at(-1).sharing,false);
  }
});
