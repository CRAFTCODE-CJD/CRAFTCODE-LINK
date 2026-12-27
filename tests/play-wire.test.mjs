import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setImmediate as flush} from 'node:timers/promises';
import {PlayWire,playLabel} from '../src/renderer/play-wire.mjs';
import {hostingPanel} from '../src/renderer/play-ownership.mjs';
import {RoomMedia} from '../src/renderer/peer.mjs';
import {playIPC} from '../src/play/ipc.cjs';

// Two real room control handlers and IPC sessions. Only the data channels
// and the input device are simulated. No signalling server or OS input.
async function pair(t){
  const token=randomUUID();
  function side(role,peer){
    const route={room:{},wire:{},link:{card:{id:peer,device:peer}},role};
    const ep={id:peer},pc={connectionState:'connected',iceConnectionState:'connected'};
    const media=Object.assign(Object.create(RoomMedia.prototype),{
      endpoints:new Map([[peer,ep]]),session:{role},closed:false,directCheckPolicy:()=>[]
    });
    const s={pc,route,media,peer,ep,online:true,opens:0,ends:0,packets:[],signals:[]};
    const chat={label:'room-chat',readyState:'open',bufferedAmount:0,send(data){
      s.signals.push(data);
      if(!s.silent)queueMicrotask(()=>s.other.ep.channel.onmessage({data}));
    }};
    media.installChat(ep,chat);
    s.bridge=playIPC({route:id=>id===peer&&s.online?route:null,focused:()=>true,
      shortcut:{register:()=>true,unregister(){}},handle:(_,fn)=>s.call=fn,
      open:async()=>{s.opens++;return {write:()=>true,close:()=>s.ends++};},
      emit:event=>queueMicrotask(()=>{
        if(media.closed)return;
        if(event.snapshot){
          const before=s.row;
          s.row=event.snapshot.peers[0];
          if(before&&before.channel!==s.row?.channel)media.playLost(before);
        }else if(event.type==='play-packet'){
          s.packets.push(event);
          if(!media.sendPlay(event))s.call({op:'drop',peer,channel:event.channel});
        }
      })
    });
    s.wire=ep.play=new PlayWire({host:role==='host',peer,pc,current:()=>!media.closed,
      control:msg=>media.sendControl(peer,msg),notify:async event=>{
        if(event.op==='canRetry')await s.auth;
        return s.call(event);
      }});
    s.retry=()=>media.reconnectPlay(peer);
    s.command=(op,fields={})=>s.call({op,token,peer,channel:s.wire.channel,...fields});
    t.after(()=>{media.closed=true;s.wire.dispose();s.bridge.reset();});
    return s;
  }
  const h=side('host','guest'),g=side('guest','host');
  h.other=g;g.other=h;
  h.pc.createDataChannel=(label,params)=>{
    assert.ok(playLabel(label));
    const lane=()=>({label,...params,readyState:'open',bufferedAmount:0,send(data){
      queueMicrotask(()=>this.remote.onmessage?.({data}));
    },close(){
      this.readyState='closed';
      queueMicrotask(()=>this.remote.onclose?.());
    }});
    const a=lane(),b=lane();a.remote=b;b.remote=a;
    queueMicrotask(()=>g.wire.attach(b));
    return a;
  };
  h.bridge.selection(token,{window:4,process:5,thread:6,started:'7'});
  assert.equal(h.command('share'),true);
  g.media.sendControl('host',{kind:'play-capable-v1'});
  await flush();
  assert.ok(h.row.seatRequests&&g.row.seatRequests);
  return {h,g};
}

for(const side of ['host','guest','both']){
  test('play retry from '+side+' after ordered congestion revokes the old turn and only reopens the two game lanes',async t=>{
    const {h,g}=await pair(t);
    assert.equal(h.command('offer',{mode:'actions',slot:2}),true);await flush();
    assert.equal(g.command('accept',{grant:g.row.grant}),true);await flush();
    assert.equal(h.row.phase,'active');assert.equal(h.opens,1);
    const old=h.wire.channel,initial=g.wire.channel;
    const lane=h.wire.lanes.get('link-play-control-v1');
    lane.bufferedAmount=4200;
    assert.equal(h.media.sendPlay({channel:old,peer:h.peer,data:'{}',fast:false}),false);
    await flush();
    assert.equal(h.ends,1);assert.equal(h.row,undefined);assert.equal(g.row,undefined);
    assert.equal(g.media.playIssues()[0].issue,'lost');
    if(side!=='guest')h.retry();
    if(side!=='host')g.retry();
    await flush();
    assert.notEqual(h.wire.channel,old);assert.notEqual(g.wire.channel,initial);
    for(const s of [h,g]){
      assert.equal(s.row.phase,'watch');assert.ok(s.row.seatRequests);assert.equal(s.row.request,null);
      assert.deepEqual(s.media.playIssues(),[]);assert.equal(s.wire.lanes.size,2);
      assert.equal(s.ep.channel.readyState,'open');assert.ok(s.wire.live());
    }
    assert.equal(h.media.sendPlay(h.packets[0]),false);
    h.media.playLost({peer:h.peer,channel:old});
    const fresh=h.wire.channel;
    for(const data of g.signals)h.ep.channel.onmessage({data});
    await flush();assert.equal(h.wire.channel,fresh);
    assert.equal(g.command('seatRequest',{mode:'actions',slot:3}),true);await flush();
    assert.equal(h.row.request.slot,3);assert.equal(h.opens,1);
  });
}

test('loss of the authenticated control route closes the isolated pair even when WebRTC stays connected',async t=>{
  const {h,g}=await pair(t);
  g.command('seatRequest',{mode:'actions',slot:2});await flush();
  const before=h.row.request.id;
  h.online=false;h.bridge.poll();await flush();
  assert.ok(h.wire.closed&&g.wire.closed);assert.equal(h.pc.connectionState,'connected');
  h.online=true;g.retry();await flush();
  assert.ok(g.row.seatRequests);assert.equal(h.row.request,null);
  g.command('seatRequest',{mode:'actions',slot:2});await flush();
  assert.notEqual(h.row.request.id,before);
});

test('a room creator can reconnect to the previous game host while viewing, without restoring P2',async t=>{
  const {h,g}=await pair(t);
  assert(g.command('gamePropose',{bid:g.row.bid}));await flush();
  assert(h.command('gameApprove',{bid:h.row.bid}));await flush();
  const token=randomUUID();
  g.bridge.selection(token,{window:9,process:5,thread:6,started:'7'});
  assert(g.command('share',{token}));
  assert(g.command('offer',{token,mode:'actions',slot:2}));await flush();
  const grant=h.row.grant;
  assert(h.command('accept',{grant}));await flush();
  assert.equal(h.row.phase,'active');assert.equal(h.row.slot,2);assert.equal(g.opens,1);
  h.wire.close();await flush();
  assert.equal(g.ends,1);
  const {game}=h.bridge.snapshot();
  assert.deepEqual(game,{phase:'reconnecting',peer:null,recoveryPeer:h.peer});
  assert.equal(h.bridge.captureAuthority('host'),null);

  // Only the hosting area is visible in this phase. Exercise its real action
  // with the room media bridge and a minimal DOM, without starting Electron.
  const element=()=>({children:[],dataset:{},setAttribute(){},
    append(...items){this.children.push(...items);},
    replaceChildren(){this.children=[];},
    contains(child){return this.children.some(c=>child===c||c.contains(child));}});
  const previous=globalThis.document;
  globalThis.document={createElement:element};
  t.after(()=>{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;});
  const ui={playHosting:element(),playBtn:element(),playDialog:{open:true}};
  h.media.peers=[{id:h.peer},{id:'other'}];
  const state={session:h.media.session,media:h.media,peers:h.media.peers};
  const panel=hostingPanel({$:id=>ui[id],t:(_,en)=>en,person:id=>id,state,status:{},command:assert.fail});
  function draw(snapshot=h.bridge.snapshot()){
    panel.update(snapshot,true,false,true);
    if(!ui.playHosting.hidden)return ui.playHosting.children[0]?.children[1];
  }
  assert.equal(draw({...h.bridge.snapshot(),game:{...game,recoveryPeer:'other'}}),undefined);
  const retry=draw();
  assert.equal(retry.textContent,'Reconnect');
  state.peers.shift();
  assert.equal(draw(),undefined,'no reconnect action if the previous host left the room');
  state.peers.unshift({id:h.peer});
  const current=draw();
  retry.onclick();
  assert.equal(h.wire.issue,'lost','a detached button cannot retry the connection');
  const auth=Promise.withResolvers();h.auth=auth.promise;
  current.onclick();
  const checking=draw();
  assert.equal(checking.disabled,true);
  assert.equal(h.wire.issue,'waiting');
  assert.equal(h.bridge.captureAuthority('host'),null);
  auth.resolve(true);await flush();
  for(const s of [h,g]){
    assert.equal(s.bridge.snapshot().game.phase,'local');
    assert.equal(s.bridge.snapshot().game.recoveryPeer,undefined);
    assert.equal(s.row.phase,'watch');assert.equal(s.row.grant,'');
    assert(s.row.seatRequests);assert.equal(s.ep.channel.readyState,'open');
  }
  assert(h.bridge.captureAuthority('host'));
  assert.equal(h.command('accept',{grant}),false);
  assert.equal(draw(),undefined);
  assert.equal(g.opens,1);
});

for(const change of ['device','person','room','route']){
  test('play retry rejects changed '+change+' without reopening the game channels',async t=>{
    const {h,g}=await pair(t);h.wire.close();await flush();
    if(change==='device')h.route.link.card.device='different';
    if(change==='person')h.route.link.card.id='different';
    if(change==='room')h.route.room={};
    if(change==='route')h.online=false;
    g.retry();await flush();
    assert.equal(h.wire.issue,'access');assert.equal(g.wire.issue,'access');
    assert.ok(h.wire.closed&&g.wire.closed);assert.equal(h.wire.lanes.size,0);
    assert.equal(h.opens,0);
  });
}

test('old peers, stale replies and a disposed room cannot reopen a pair',async t=>{
  const {h,g}=await pair(t);h.wire.close();await flush();
  h.silent=true;h.retry();await flush();
  assert.equal(h.wire.issue,'waiting');assert.equal(h.wire.lanes.size,0);
  const ready={kind:'play-reconnect-v1',step:'ready',nonce:h.wire.retry.nonce};
  h.wire.retrySignal({...ready,nonce:randomUUID()});h.wire.retrySignal({...ready,extra:true});
  await flush();assert.ok(h.wire.closed);assert.equal(h.wire.retry.step,'offer');
  let release;h.auth=new Promise(resolve=>{release=resolve;});
  h.wire.retrySignal(ready);
  h.wire.dispose();release();await flush();
  assert.equal(h.wire.retry,null);assert.equal(h.wire.lanes.size,0);
  assert.equal(g.row,undefined);
});

// Model the negotiated main-process flag independently of the turn itself.
// The transport may reopen its lanes, never authorize a device on its own.
async function repairPair(t){
  const {h,g}=await pair(t);
  let now=performance.now();
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  const tick=async ms=>{now+=ms;t.mock.timers.tick(ms);await flush();};
  for(const s of [h,g]){
    s.initial=s.wire.channel;
    s.status=(resumable,channel=s.initial)=>s.media.playRecovery([{peer:s.peer,channel,resumable}]);
    s.status(true);
    s.repairs=()=>s.signals.filter(data=>JSON.parse(data).control?.step==='repair').length;
  }
  return {h,g,tick};
}

test('approved pair repairs its own two lanes once after loss, empty status and stale updates',async t=>{
  const {h,g,tick}=await repairPair(t);
  g.wire.close();await flush();
  for(const s of [h,g]){
    s.media.playRecovery([]);
    s.status(false,randomUUID());
    assert.ok(s.wire.closed);
  }
  await tick(350);
  assert.equal(h.repairs(),1);assert.equal(g.repairs(),0);
  for(const s of [h,g]){
    assert.ok(s.wire.live());assert.equal(s.ep.channel.readyState,'open');
    assert.notEqual(s.wire.channel,s.initial);
    assert.equal(s.row.phase,'watch');assert.equal(s.row.grant,'');
    assert.equal(s.opens,0);assert.deepEqual(s.media.playIssues(),[]);
    s.status(true); // old binding cannot authorize another retry
  }
  h.wire.close();await flush();await tick(2000);
  assert.equal(h.repairs(),1);assert.ok(h.wire.closed&&g.wire.closed);
});

for(const reason of ['host revoke','guest revoke','access','device','dispose','timeout']){
  test('automatic lane repair stops on '+reason,async t=>{
    const {h,g,tick}=await repairPair(t);
    if(reason==='timeout')h.pc.connectionState='disconnected';
    h.wire.close(reason==='access'?'access':'lost');await flush();
    if(reason==='host revoke')h.status(false);
    if(reason==='guest revoke')g.status(false);
    if(reason==='device')g.route.link.card.device='different';
    if(reason==='dispose')h.wire.dispose();
    if(reason==='timeout'){
      await tick(31000);
      h.pc.connectionState='connected';h.wire.sync();
    }
    await tick(350);await tick(31000);
    if(reason!=='guest revoke'&&reason!=='device')assert.equal(h.repairs(),0);
    assert.ok(h.wire.closed&&g.wire.closed);
    assert.equal(h.opens,0);assert.equal(h.wire.lanes.size,0);
    assert.equal(h.ep.channel.readyState,'open');
  });
}

test('automatic repair waits for ICE and rechecks both parties while authorization is pending',async t=>{
  const {h,g,tick}=await repairPair(t);
  h.pc.connectionState='disconnected';g.wire.close();await flush();
  await tick(1000);assert.equal(h.repairs(),0);
  h.pc.connectionState='connected';h.wire.sync();
  const auth=Promise.withResolvers();g.auth=auth.promise;
  await tick(350);assert.equal(h.repairs(),1);assert.equal(g.wire.issue,'waiting');
  g.status(false);auth.resolve(true);await flush();
  assert.ok(h.wire.closed&&g.wire.closed);
  assert.equal(h.wire.issue,'access');assert.equal(h.opens,0);
});

test('three unanswered repairs stop without taking away manual reconnect',async t=>{
  const {h,g,tick}=await repairPair(t);
  h.silent=true;h.wire.close();await flush();
  for(const delay of [350,1250,2650]){await tick(delay);await tick(6550);}
  assert.equal(h.repairs(),3);
  await tick(60000);assert.equal(h.repairs(),3);
  assert.ok(h.wire.closed&&g.wire.closed);
  h.silent=false;h.retry();await flush();
  assert.ok(h.wire.live()&&g.wire.live());assert.equal(h.opens,0);
});

test('revocation while the new SCTP lanes are opening prevents even the bind',async t=>{
  const {h,g,tick}=await repairPair(t);
  const create=h.pc.createDataChannel;
  const pending=[];
  h.pc.createDataChannel=(...args)=>{
    const lane=create(...args);
    lane.readyState=lane.remote.readyState='connecting';
    pending.push(lane);
    return lane;
  };
  h.wire.close();await flush();await tick(350);
  assert.equal(pending.length,2);
  g.status(false);
  for(const lane of pending){lane.remote.readyState='open';lane.remote.onopen?.();}
  await flush();
  assert.ok(h.wire.closed&&g.wire.closed);
  assert.equal(g.row,undefined);assert.equal(h.row,undefined);
  assert.equal(g.wire.issue,'access');
});

test('the 30 second window bounds even a repair started just before expiry',async t=>{
  const {h,g,tick}=await repairPair(t);
  h.pc.connectionState='disconnected';g.wire.close();await flush();
  await tick(29000);
  h.silent=true;h.pc.connectionState='connected';h.wire.sync();
  await tick(350);assert.equal(h.repairs(),1);assert.equal(h.wire.issue,'waiting');
  await tick(651);assert.equal(h.wire.issue,'timeout');assert.equal(h.wire.retry,null);
  await tick(60000);assert.equal(h.repairs(),1);
});
