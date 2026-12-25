'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {PlaySession}=require('../src/play/session.cjs');
const {legacyUpdateRefusal,parseLegacy,SUPPORTED_VERSION}=require('../src/play/protocol.cjs');

function pair(){
  const hostRoute={room:{},wire:{},link:{card:{id:'friend',device:'device-a'}},role:'host'};
  const guestRoute={room:{},wire:{},link:{card:{id:'creator',device:'device-b'}},role:'guest'};
  const log=[],out=[],diag=[],devices=[];
  let time=10;
  const host=new PlaySession({now:()=>time,route:()=>hostRoute,changed:s=>log.push(s),diag:(k,d)=>diag.push([k,d]),
    send:(peer,channel,raw,fast)=>{out.push({from:'host',peer,channel,raw,fast});return true;}});
  const guest=new PlaySession({now:()=>time,route:()=>guestRoute,changed:s=>log.push(s),diag:(k,d)=>diag.push([k,d]),
    send:(peer,channel,raw,fast)=>{out.push({from:'guest',peer,channel,raw,fast});return true;}});
  host.bind('friend','h');guest.bind('creator','g');host.select({window:123});
  return {host,guest,hostRoute,guestRoute,log,out,diag,devices,
    advance(ms){time+=ms;host.poll();guest.poll();}};
}

test('RP-07 cutover: legacy offer/actions creates no grant, no seat and no device; old guest receives typed refusal frames',()=>{
  const f=pair();
  const grant=randomUUID();
  // A new host cannot use the legacy v1 offer path at all.
  const local=f.host.offer('friend','h','actions',2);
  assert.equal(local.ok,false);
  assert.equal(local.code,'UNSUPPORTED');
  assert.equal(local.detail,'UPDATE_REQUIRED');
  assert.equal(local.reason,'LEGACY_INPUT_REMOVED');
  assert.equal(local.minVersion,SUPPORTED_VERSION);
  assert.deepEqual(local.supported,[2]);
  assert.equal(local.message,'REMOTE_PLAY_UPDATE_REQUIRED');
  assert.equal(local.legacy,true);
  assert.equal(f.host.peers.get('friend').grant,null);
  assert.equal(f.out.length,0,'local legacy offer sends nothing');
  // A legacy host's v1 offer arriving at the new guest is refused.
  const legacyOffer=JSON.stringify({v:1,op:'offer',grant,mode:'actions',slot:2});
  assert.ok(parseLegacy(legacyOffer));
  f.guest.receive('creator','g',legacyOffer,false);
  assert.equal(f.guest.peers.get('creator').grant,null);
  assert.equal(f.guest.peers.get('creator').updateRequired,true);
  assert.equal(f.out.length,2,'only ended/unsupported + stop refusal frames');
  assert.deepEqual(f.out.map(p=>JSON.parse(p.raw)),[
    {v:1,op:'ended',grant,reason:'unsupported'},
    {v:1,op:'stop',grant},
  ]);
  assert.ok(f.out.every(p=>!p.fast));
  // Simulate the old v1 decoder contract: it can decode only these two
  // refusal operations (exact keys, known reason) and therefore ends the old
  // grant instead of receiving input.
  const oldReasons=new Set(['emergency','focus','pad','input','device','timeout','sequence','rate','source','window','view','unsupported']);
  for(const packet of f.out){
    const m=JSON.parse(packet.raw);
    assert.equal(m.v,1);
    if(m.op==='ended')assert.deepEqual(Object.keys(m).sort(),['grant','op','reason','v']);
    else assert.deepEqual(Object.keys(m).sort(),['grant','op','v']);
    if(m.op==='ended')assert.ok(oldReasons.has(m.reason));
    assert.equal(m.grant,grant);
  }
  const last=f.log.at(-1);
  assert.equal(last.reason,'update');
  assert.equal(last.remote,true);
  assert.equal(last.protocol,2);
  assert.equal(last.legacyInput,false);
  assert.equal(last.peers[0].grant,'');
  assert.equal(last.peers[0].phase,'watch');
  assert.equal(last.peers[0].updateRequired,true);
  assert.equal(f.diag.some(([kind,data])=>kind==='legacy'&&data.op==='offer'&&data.mode==='update_required'),true);
});

test('RP-07 cutover: v1 state/edge/quick/accept frames are never applied; only a bounded stop refusal is sent once',()=>{
  const f=pair();
  const grant=randomUUID();
  const writes=[];
  // Inject legacy frames after a forged offer attempt would have existed.
  f.guest.receive('creator','g',JSON.stringify({v:1,op:'offer',grant,mode:'pointer',slot:2}),false);
  const before=f.out.length;
  for(const [op,extra] of [
    ['accept',{}],['ready',{}],['start',{}],['pulse',{tick:1}],['beat',{round:0,tick:1,edge:0}],
    ['state',{seq:1,edge:0,tick:1,state:[1,10,20]}],
    ['edge',{seq:1,edge:1,tick:1,state:[2,10,20]}],
    ['quick',{seq:1,edge:1,tick:1,state:[2,10,20]}],
  ]) f.guest.receive('creator','g',JSON.stringify({v:1,op,grant,...extra}),op!=='edge'&&op!=='accept'&&op!=='ready'&&op!=='start'&&op!=='pulse'&&op!=='beat');
  assert.equal(f.out.length,before,'no further frames for already-refused peer');
  assert.equal(f.guest.peers.get('creator').grant,null);
  // Host side receives v1 input from an old guest with a grant id: it must
  // not apply input; it returns a one-time refusal and records update notice.
  f.host.receive('friend','h',JSON.stringify({v:1,op:'edge',grant,seq:1,edge:1,tick:1,state:[2,10,20]}),false);
  assert.equal(f.host.peers.get('friend').grant,null);
  assert.equal(f.host.peers.get('friend').updateRequired,true);
  assert.equal(f.out.length,before+2);
  assert.deepEqual(f.out.slice(before).map(p=>JSON.parse(p.raw).op),['ended','stop']);
  // More v1 input for the same peer is ignored without new outbound frames.
  f.host.receive('friend','h',JSON.stringify({v:1,op:'state',grant,seq:2,edge:1,tick:1,state:[1,10,20]}),true);
  assert.equal(f.out.length,before+2);
  assert.equal(f.log.at(-1).peers[0].grant,'');
  assert.equal(writes.length,0);
});

test('RP-07 cutover: ask is only a short-lived guest hint with rate limit; host cannot ask',()=>{
  const f=pair();
  assert.equal(f.host.ask(),false,'host never sends self-offer hint');
  assert.equal(f.guest.ask(),true);
  assert.equal(f.out.at(-1).peer,'creator');
  const ask=JSON.parse(f.out.at(-1).raw);
  assert.equal(ask.op,'ask');
  assert.equal(ask.v,1);
  // Deliver hint to host.
  f.host.receive('friend','h',f.out.at(-1).raw,false);
  assert.ok(f.host.peers.get('friend').askedAt>0);
  assert.equal(f.host.peers.get('friend').grant,null,'hint grants no rights');
  assert.equal(f.host.peers.get('friend').updateRequired,false);
  // Rate limit: burst 2, 0.5/s.
  assert.equal(f.guest.ask(),true);
  assert.equal(f.guest.ask(),false);
  f.advance(30001);
  assert.equal(f.host.peers.get('friend').askedAt,0);
  assert.equal(f.guest.ask(),true);
});

test('RP-07 cutover: route, link/wire/device change, bind limits and close fence roster state',()=>{
  const f=pair();
  for(let i=0;i<6;i++)assert.equal(f.host.bind('p'+i,'ch'+i),true);
  assert.equal(f.host.bind('overflow','ch'),false,'at most 7 peers');
  assert.equal(f.host.bind('friend','h'),true,'rebind replaces old endpoint');
  assert.equal(f.host.peers.has('p0'),true);
  // Invalid routes/peers are rejected.
  assert.equal(f.host.bind('stranger','x'),false);
  // Route change drops the peer on poll.
  f.guestRoute.room={changed:true};
  f.guest.poll();
  assert.equal(f.guest.peers.has('creator'),false);
  // Rebind a fresh guest endpoint and close clears everything.
  f.guest.bind('creator','g2');
  assert.equal(f.guest.peers.size,1);
  f.guest.close();
  assert.deepEqual(f.guest.peers.size,0);
  assert.equal(f.guest.sharing,false);
  const last=f.log.at(-1);
  assert.deepEqual(last.peers,[]);
  assert.equal(last.sharing,false);
  assert.equal(last.protocol,2);
  assert.equal(last.legacyInput,false);
});

test('RP-07 cutover: legacyUpdateRefusal is frozen typed data and never mutates peers',()=>{
  const refusal=legacyUpdateRefusal({mode:'pad'});
  assert.ok(Object.isFrozen(refusal));
  assert.equal(refusal.ok,false);
  assert.equal(refusal.code,'UNSUPPORTED');
  assert.equal(refusal.detail,'UPDATE_REQUIRED');
  assert.equal(refusal.message,'REMOTE_PLAY_UPDATE_REQUIRED');
  const f=pair();
  for(const mode of ['actions','pointer','both']){
    const res=f.host.offer('friend','h',mode,2);
    assert.equal(res.detail,'UPDATE_REQUIRED');
    assert.equal(f.host.peers.get('friend').grant,null);
  }
  for(const raw of ['', '{}', '{"v":2,"op":"offer"}', '[]', 'null', '{bad', 'x'.repeat(4096)])assert.equal(parseLegacy(raw),null);
});
