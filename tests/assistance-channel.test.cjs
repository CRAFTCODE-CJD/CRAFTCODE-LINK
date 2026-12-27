'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {fork}=require('node:child_process');
const {EventEmitter,once}=require('node:events');
const {profile}=require('./assistance-peer.cjs');
const {documentChannel}=require('../src/assistance/channel.cjs');

const empty={lines:['LINK','',''],selected:null,point:null};
const state=phase=>({phase,input:false});

function pair(t){
  const peer=fork(require.resolve('./assistance-peer.cjs'),[],{windowsHide:true,execArgv:[],
    env:{SystemRoot:process.env.SystemRoot},stdio:['ignore','ignore','inherit','ipc']});
  const exit=once(peer,'exit');
  const events=new EventEmitter();
  const fromOwner=[],fromHelper=[];
  const {channel:owner,context,route,invalidate,listeners}=profile('owner',raw=>{
    fromOwner.push(raw);
    return peer.connected&&peer.send(['wire',raw]);
  },()=>{if(peer.connected)peer.send(['close']);});
  peer.on('disconnect',invalidate);
  peer.on('message',([op,value])=>{
    if(op==='wire'){
      fromHelper.push(value);
      owner.receive(route,value);
    }else if(op==='close')invalidate();
    else if(op==='result')events.emit('result',value);
  });
  t.after(async()=>{
    owner.dispose();
    if(peer.connected)peer.disconnect();
    assert.deepEqual(await exit,[0,null]);
    assert.equal(listeners.size,0);
  });
  async function ask(...args){
    const result=once(events,'result',{signal:AbortSignal.timeout(3500)});
    peer.send(args);
    return (await result)[0];
  }
  async function agree(){
    const id=owner.requestLocal();
    assert.ok(id);
    assert.equal(await ask('invitation'),id);
    assert.equal(await ask('reply',id,true),true);
    assert.equal(owner.confirmLocal(id),true);
    assert.deepEqual(await ask('state'),state('agreed'));
    return id;
  }
  return {owner,context,route,fromOwner,fromHelper,peer,ask,agree};
}

test('Two processes exchange consent and document edits only. Decline, withdraw, stop and stale commands',async t=>{
  const {owner,route,ask,agree,peer,fromOwner,fromHelper}=pair(t);
  assert.notEqual(process.pid,peer.pid);
  assert.equal(owner.editLocal,undefined);
  const refused=owner.requestLocal();
  assert.ok(refused);
  assert.equal(owner.requestLocal(),null);
  assert.deepEqual(await ask('state'),state('awaiting-peer'));
  assert.equal(owner.confirmLocal(refused),false);
  assert.equal(await ask('edit',refused,'line',0),false);
  assert.equal(await ask('reply',refused,false),true);
  assert.deepEqual(owner.state(),state('idle'));
  // Delayed offer must not re-open the cancelled invitation on this route.
  peer.send(['wire',fromOwner[0]]);
  assert.deepEqual(await ask('state'),state('idle'));
  const first=owner.requestLocal();
  assert.equal(await ask('reply',refused,true),false);
  assert.equal(await ask('reply',first,true),true);
  assert.equal(await ask('edit',first,'line',0),false);
  assert.equal(owner.confirmLocal(refused),false);
  assert.deepEqual(owner.viewLocal(),empty);
  assert.equal(owner.confirmLocal(first),true);
  assert.equal(await ask('edit',first,'key','Enter'),false);
  assert.equal(await ask('edit',first,'append','Missing selection'),false);
  assert.equal(await ask('edit',first,'line',1),true);
  assert.equal(await ask('edit',first,'append','Пример LINK'),true);
  assert.equal(await ask('edit',first,'point',300,120),true);
  assert.deepEqual(owner.viewLocal(),{lines:['LINK','Пример LINK',''],selected:1,point:{x:300,y:120}});
  const old=fromHelper.at(-1);
  assert.equal(owner.receive(Symbol(),old),false);
  assert.deepEqual(owner.state(),state('agreed'));
  assert.equal(await ask('stop'),true);
  assert.deepEqual(owner.viewLocal(),empty);
  const current=await agree();
  assert.notEqual(first,current);
  assert.equal(owner.receive(route,old),false);
  assert.equal(owner.receive(route,fromHelper.at(-2)),false);
  assert.equal(await ask('edit',first,'line',2),false);
  assert.equal(await ask('edit',current,'line',2),true);
  assert.equal(owner.viewLocal().selected,2);
  assert.equal(owner.stop(),true);
  assert.deepEqual(await ask('state'),state('idle'));
  assert.deepEqual(owner.viewLocal(),empty);
  // No readback of lines, file paths, handles or profile data to the helper.
  for(const frame of fromOwner){
    const [version,op,id,...rest]=JSON.parse(frame);
    assert.equal(version,1);
    assert(['offer','grant','stop'].includes(op));
    assert.equal(typeof id,'string');
    assert.equal(rest.length,op==='stop'?0:1);
    assert(!frame.includes('Пример LINK'));
  }
  t.diagnostic('Private pipe UTF-8 bytes, owner / helper: '+[fromOwner,fromHelper]
    .map(frames=>frames.reduce((n,f)=>n+Buffer.byteLength(f),0)).join(' / '));
});

for(const scenario of ['block','change-device','disconnect']){
  test('Two processes close both endpoints on '+scenario,async t=>{
    const {owner,ask,agree,fromHelper,route,peer}=pair(t);
    const id=await agree();
    assert(await ask('edit',id,'line',1));
    assert(await ask('edit',id,'append','Temporary'));
    assert.equal(owner.viewLocal().lines[1],'Temporary');
    if(scenario==='disconnect'){
      const disconnected=once(peer,'disconnect');
      peer.disconnect();
      await disconnected;
    }else{
      assert.deepEqual(await ask(scenario),state('closed'));
      assert.equal(await ask('edit',id,'line',2),false);
    }
    assert.deepEqual(owner.state(),state('closed'));
    assert.deepEqual(owner.viewLocal(),empty);
    assert.equal(owner.requestLocal(),null);
    assert.equal(owner.receive(route,fromHelper.at(-1)),false);
  });
}

test('The owner closes on changed device, even before the next peer action',async t=>{
  const {owner,context,ask,agree,route,fromHelper}=pair(t);
  const id=await agree();
  assert(await ask('edit',id,'line',0));
  context.ownerDevice=Symbol();
  assert.equal(owner.receive(route,fromHelper.at(-1)),false);
  assert.deepEqual(owner.viewLocal(),empty);
  assert.deepEqual(owner.state(),state('closed'));
  assert.deepEqual(await ask('state'),state('closed'));
});

test('Parallel document routes do not share grants or edits. A duplicate closes only its own pair',async t=>{
  const one=pair(t),two=pair(t);
  const [a,b]=await Promise.all([one.agree(),two.agree()]);
  assert.notEqual(a,b);
  assert(await one.ask('edit',a,'line',0));
  const duplicate=one.fromHelper.at(-1);
  assert.equal(two.owner.receive(one.route,duplicate),false);
  assert.equal(two.owner.receive(two.route,duplicate),false);
  const wrongGrant=JSON.parse(duplicate);
  wrongGrant[2]=b;
  assert.equal(two.owner.receive(two.route,JSON.stringify(wrongGrant)),false);
  assert.deepEqual(two.owner.viewLocal(),empty);
  assert.equal(one.owner.receive(one.route,duplicate),false);
  assert.deepEqual(one.owner.state(),state('closed'));
  assert.deepEqual(await one.ask('state'),state('closed'));
  assert.deepEqual(one.owner.viewLocal(),empty);
  assert(await two.ask('edit',b,'line',2));
  assert(await two.ask('edit',b,'append','Independent'));
  assert.equal(two.owner.viewLocal().lines[2],'Independent');
  two.context.trusted=false;
  assert.deepEqual(two.owner.state(),state('closed'));
  assert.deepEqual(await two.ask('state'),state('closed'));
  assert.deepEqual(two.owner.viewLocal(),empty);
});

test('Receiver enforces the document schema even if a sender bypasses its own encoder',async t=>{
  const {owner,ask,agree,route,fromHelper}=pair(t);
  const id=await agree();
  assert(await ask('edit',id,'line',1));
  const frame=JSON.parse(fromHelper.at(-1));
  frame[4]='[2,"key","Enter"]';
  assert.equal(owner.receive(route,JSON.stringify(frame)),false);
  assert.deepEqual(owner.viewLocal(),empty);
  assert.deepEqual(owner.state(),state('closed'));
  assert.deepEqual(await ask('state'),state('closed'));
});

test('Transport is bound once. Local invalidation, failed enqueue and malformed frames close it exactly once',()=>{
  for(const role of ['owner','helper']){
    const {channel,invalidate,context}=profile(role,()=>true,()=>{});
    context.focused=false;
    invalidate();
    context.focused=true;
    assert.deepEqual(channel.state(),state('closed'));
    assert.equal(channel.invitation(),null);
  }
  for(const send of [()=>false,()=>{throw Error('offline');},()=>undefined]){
    let closed=0;
    const {channel,listeners}=profile('owner',send,()=>closed++);
    assert.equal(channel.requestLocal(),null);
    channel.dispose();
    assert.equal(closed,1);
    assert.equal(listeners.size,0);
  }
  for(const malformed of [null,{},[],true,'', '!!', '😃'.repeat(257),'x'.repeat(1025),
    '[1,"reply","not-an-id",true]','[1,"key","not-an-id",1]']){
    let closed=0;
    const {channel,route}=profile('owner',()=>true,()=>closed++);
    assert(channel.requestLocal());
    assert.equal(channel.receive(Symbol(),malformed),false);
    assert.equal(closed,0);
    assert.equal(channel.receive(route,malformed),false);
    channel.dispose();
    assert.equal(closed,1);
  }
  let detached=false;
  const ch=documentChannel({role:'owner',route:Symbol(),readLocal:()=>null,send:()=>true,close:()=>{},
    onInvalidate:fn=>{fn();return ()=>{detached=true;};}});
  assert(detached);
  assert.deepEqual(ch.state(),state('closed'));
  let closed=0;
  assert.throws(()=>documentChannel({role:'owner',route:Symbol(),readLocal:()=>null,
    send:()=>true,close:()=>closed++,onInvalidate:()=>{throw Error('offline');}}),/offline/);
  assert.equal(closed,1);
});
