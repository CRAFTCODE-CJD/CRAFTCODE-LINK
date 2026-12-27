'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {PlaySession}=require('../src/play/session.cjs');
const {encode,decode}=require('../src/play/protocol.cjs');

async function table({count=3,closing}={}){
  const events=[],links={},guests={},opened=[],frames=[],closed=[];
  let now=42;
  const host=new PlaySession({now:()=>now,route:p=>links[p],changed:()=>{},
    send:(p,ch,data,fast)=>{events.push({p,fromHost:true,data,fast});return true;},
    open:({slot,mode,text,trackClose})=>{
      assert.equal(mode,'both');assert(!text);opened.push(slot);
      if(closing&&opened.length===1)trackClose(closing.promise);
      return {close(){closed.push(slot);},write:f=>{frames.push([slot,...f]);return true;}};
    }});
  async function flush(){
    let n=0;
    while(events.length){
      assert(++n<150);
      const {p,fromHost,data,fast}=events.shift();
      if(fromHost)await guests[p].receive('owner','guest',data,fast);
      else await host.receive(p,p,data,fast);
    }
  }
  host.select({window:1});
  for(let i=1;i<=count;i++){
    const p='p'+i,back={role:'guest',room:{},wire:{},link:{}};
    links[p]={role:'host',room:{},wire:{},link:{}};
    const guest=guests[p]=new PlaySession({now:()=>now,route:()=>back,changed:()=>{},
      send:(_,ch,data,fast)=>{events.push({p,fromHost:false,data,fast});return true;}});
    host.bind(p,p);guest.bind('owner','guest');guest.discover('owner','guest');
  }
  await flush();
  const remote=p=>guests[p].peers.get('owner');
  const allow=(p,value=true)=>host.turns.allow(p,p,value);
  const take=p=>guests[p].turns.take('owner','guest',remote(p).pass);
  const give=p=>guests[p].stop('owner',remote(p).grant.id);
  return {host,guests,remote,links,opened,frames,closed,events,flush,allow,take,give,advance(ms){now+=ms;host.poll();}};
}

test('duplicate P4 preferences receive P4 and P2 only after approval and stay visible on the host',async()=>{
  const f=await table();
  let view;
  f.host.changed=s=>view=s;
  for(const p of ['p1','p2'])assert(f.guests[p].requestSeat('owner','guest','both',4));
  await f.flush();
  const slots=()=>view.peers.map(p=>p.turnSlot);
  assert.deepEqual(slots(),[undefined,undefined,undefined]);
  assert(f.allow('p1'));assert(f.allow('p2'));await f.flush();
  assert.deepEqual(slots(),[4,2,undefined]);
  assert.deepEqual([f.remote('p1').turnSlot,f.remote('p2').turnSlot],[4,2]);
  assert.deepEqual(f.opened,[]);
  assert(f.take('p2'));await f.flush();
  assert.deepEqual(slots(),[4,2,undefined]);
  assert.deepEqual(f.opened,[2]);
  assert(f.allow('p2',false));await f.flush();
  assert.deepEqual(slots(),[4,undefined,undefined]);
  assert.deepEqual(f.closed,[2]);
  assert(f.take('p1'));await f.flush();
  assert.deepEqual(f.opened,[2,4]);f.host.close();
});

test('seven friends can take turns without more host approvals, queued claims cannot steal the next turn',async()=>{
  const f=await table({count:7});
  for(const p of Object.keys(f.guests))assert(f.allow(p));
  await f.flush();assert.deepEqual(f.opened,[]);
  const expired=f.remote('p2').pass;
  for(const p of Object.keys(f.guests))assert(f.take(p));
  await f.flush();
  assert.deepEqual(f.opened,[2]);
  assert.equal(f.remote('p1').grant.phase,'active');
  assert(!f.take('p2'));assert.equal(f.remote('p2').grant,null);
  assert(!f.host.offer('p3','p3','actions',3));
  assert(!f.guests.p1.key('owner',f.remote('p1').grant.id,[2048,65],0));
  f.guests.p1.sample('owner',f.remote('p1').grant.id,[1,100,100]);await f.flush();
  assert.deepEqual(f.frames,[[2,1,100,100]]);
  f.give('p1');await f.flush();
  assert.deepEqual(f.closed,[2]);assert.notEqual(f.remote('p2').pass,expired);
  f.host.receive('p2','p2',encode('turnTake',expired),false);
  assert.equal(f.host.peers.get('p2').grant,null);
  for(const p of ['p2','p7','p1','p4']){
    assert(f.take(p));await f.flush();assert.equal(f.remote(p).grant.phase,'active');
    f.give(p);await f.flush();
  }
  assert.deepEqual(f.opened,[2,3,8,2,5]);assert.deepEqual(f.closed,f.opened);
});

test('one player can be removed while another waits, on change of source, endpoint or emergency every stale pass is denied',async()=>{
  for(const reason of ['source','emergency','wire','rebind','role','close']){
    const f=await table();
    assert(f.allow('p1'));assert(f.allow('p2'));await f.flush();
    assert(f.take('p1'));await f.flush();
    assert(f.allow('p1',false));await f.flush();
    assert.deepEqual(f.closed,[2]);assert(!f.take('p1'));
    const id=f.remote('p2').pass;assert(id);
    if(reason==='source')f.host.select({window:2});
    if(reason==='emergency')f.host.stopAll('emergency');
    if(reason==='wire'){f.links.p2.wire={};f.advance(1);}
    if(reason==='rebind')f.host.bind('p2','fresh');
    if(reason==='role')f.host.game.invalidate(null,'returning');
    if(reason==='close')f.host.close();
    await f.flush();
    await f.host.receive('p2','p2',encode('turnTake',id),false);
    assert.deepEqual(f.opened,[2],reason);
    assert(!f.host.turns.any(),reason);
  }
});

test('a late native release cannot open a new turn after revocation',async()=>{
  const closing=Promise.withResolvers(),f=await table({closing});
  f.allow('p1');f.allow('p2');await f.flush();
  f.take('p1');await f.flush();f.give('p1');await f.flush();
  f.take('p2');const opening=f.flush();
  assert.deepEqual(f.opened,[2]);
  f.host.stopAll('emergency');closing.resolve(true);await opening;
  assert.deepEqual(f.opened,[2]);assert.deepEqual(f.closed,[2]);
});

test('turns require capability, matching guest, exact schema, ordered channel and a host opt-in',async()=>{
  const f=await table();
  const row=f.host.peers.get('p1');
  row.turns=false;assert(!f.allow('p1'));row.turns=true;
  assert(!f.allow('p1',1));assert(!f.host.turns.allow('p1','p2',true));
  assert(f.allow('p1'));await f.flush();
  const id=f.remote('p1').pass;
  for(const extra of [{text:true},{mode:'xbox'},{slot:8},{peer:'p2'}])assert(!decode(encode('turnTake',id,extra)));
  assert(!decode(encode('turnTake',id),true));
  f.host.receive('p2','p2',encode('turnTake',id),false);
  assert.deepEqual(f.opened,[]);
  assert(!f.guests.p1.turns.take('owner','guest',id+'x'));
  assert(!f.guests.p1.requestSeat('owner','guest','both',2));
});
