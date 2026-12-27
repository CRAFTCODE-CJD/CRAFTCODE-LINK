import test from 'node:test';
import assert from 'node:assert/strict';
import {RoomMedia} from '../src/renderer/peer.mjs';
import {rememberHostWatch,restoreHostWatch,reconcileHostWatch,rememberDelegatedWatch,reconcileDelegatedWatch,rememberDirectWatch,reconcileDirectWatch,
  rememberGuestShare,guestShareStatus} from '../src/renderer/watch-resume.mjs';

const session={direct:true,role:'guest',mixRoom:'synthetic-room',hostPerson:'person',hostDevice:'device',hostId:'host'};
const peer={id:'host',slot:0,sharing:true};
const scope={session,owner:'local-profile',epoch:7,peer,visible:true,now:1000};
const choice={...scope,selected:'host',source:'screen'};
const sources=[{peerId:'host',slot:0,source:'screen'}];

test('only an explicitly selected authenticated host screen is remembered for control rejoin',()=>{
  const saved=rememberHostWatch(choice);assert(saved);
  assert.equal(restoreHostWatch(saved,{...scope,sources,now:2000}),'host');
  for(const variant of [{selected:null},{selected:'guest'},{source:'camera'},{visible:false},{owner:null},
    {peer:{...peer,sharing:false}},{peer:{id:'other',slot:1,sharing:true},selected:'other'},
    {session:{...session,direct:false}},{session:{...session,groupVoice:{}}},{session:{...session,role:'host'}},{session:{...session,hostDevice:''}}])
    assert.equal(rememberHostWatch({...choice,...variant}),null);
});

test('restoring the watched host requires the exact profile, room epoch, authenticated device and confirmed current screen',()=>{
  const saved=rememberHostWatch(choice);const request={...scope,sources,now:2000};
  for(const variant of [{owner:'other-profile'},{epoch:8},{visible:false},{now:121001},{now:999},
    {session:{...session,mixRoom:'other-room'}},{session:{...session,hostDevice:'second-device'}},{session:{...session,hostPerson:'other-person'}},
    {session:{...session,hostId:'replacement'}},{peer:{...peer,slot:1}},{peer:{...peer,sharing:false}},
    {sources:undefined},{sources:[]},{sources:[{peerId:'host',slot:0,source:'camera'}]},
    {sources:[{peerId:'host',slot:1,source:'screen'}]}])
    assert.equal(restoreHostWatch(saved,{...request,...variant}),null);
  assert.equal(restoreHostWatch(null,request),null);
});

test('source, sharing roster and a visible room can return in any order',()=>{
  const changes=[{sources},{peer},{visible:true}];
  for(const first of changes)for(const second of changes){
    if(first===second)continue;
    const last=changes.find(change=>change!==first&&change!==second);
    const options={...scope,peer:{...peer,sharing:false},visible:false,now:2000};
    let pending={saved:rememberHostWatch(choice),rejoinedSession:session};
    for(const step of [{sources:[]},first,second,last]){
      Object.assign(options,step);
      pending=reconcileHostWatch(pending,options);
      assert.equal(pending.restored,step===last?'host':null);
      delete options.sources;
    }
  }
});

test('a later choice or conflicting host cancels an early screen confirmation',()=>{
  const initial={saved:rememberHostWatch(choice),rejoinedSession:session};
  const pending=reconcileHostWatch(initial,{...scope,sources,visible:false});
  assert.equal(pending.confirmed,true);
  for(const variant of [
    {owner:'other-profile'},{epoch:8},{now:121001},{now:999},{session:{...session}},
    {selected:'second'},{source:'camera'},{peer:{...peer,id:'other'}},{peer:{...peer,slot:1}},
    {sources:[{peerId:peer.id,slot:0,source:'camera'}]},
    {sources:[{peerId:'other',slot:0,source:'screen'}]},
    {sources:[{peerId:peer.id,slot:1,source:'screen'}]}
  ]){
    assert.equal(reconcileHostWatch(pending,{...scope,...variant}),null);
  }
  // An explicit stop or exit clears the pending object. A delayed packet
  // must never recreate a choice that has already been withdrawn.
  assert.equal(reconcileHostWatch(null,{...scope,sources}),null);
});

test('subsequent source lists replace earlier confirmations, including an empty list',()=>{
  const initial={saved:rememberHostWatch(choice),rejoinedSession:session};
  const first=reconcileHostWatch(initial,{...scope,sources,peer:undefined});
  const empty=reconcileHostWatch(first,{...scope,sources:[]});
  assert.equal(reconcileHostWatch(empty,scope).restored,null);
  assert.equal(reconcileHostWatch(empty,{...scope,sources}).restored,peer.id);
});

test('a second reconnect needs its own validated sources and cannot extend the original deadline',()=>{
  const first={saved:rememberHostWatch(choice),rejoinedSession:session};
  const pending=reconcileHostWatch(first,{...scope,sources,visible:false});
  const secondSession={...session,selfId:'new-guest'};
  const second={saved:pending.saved,rejoinedSession:secondSession};
  const secondScope={...scope,session:secondSession,now:120900};
  assert.equal(reconcileHostWatch(second,secondScope).restored,null);
  assert.equal(reconcileHostWatch(second,{...secondScope,sources}).restored,peer.id);
  assert.equal(reconcileHostWatch(second,{...secondScope,sources,now:121001}),null);
});

const creator={direct:true,role:'host',mixRoom:'synthetic-room',hostId:'host'};
const leader={id:'delegation',host:false,peer:'first',waiting:false};
const watching={...scope,session:creator,peer:{id:'first',slot:1,sharing:true},delegation:leader,
  selected:'first',source:'screen'};
const returned={...watching,selected:null,peer:{id:'second',slot:3,sharing:true},delegation:{...leader,peer:'second'}};

test('a creator can resume the same delegated game across a new peer ID and slot only with new screen metadata',()=>{
  const pending=rememberDelegatedWatch(watching);
  assert.ok(pending);
  for(const wait of [
    {delegation:{...returned.delegation,waiting:true}},{peer:null},{source:null},{visible:false},
    {peer:{...returned.peer,sharing:false}}
  ]){
    const later=reconcileDelegatedWatch(pending,{...returned,...wait});
    assert.equal(later.restored,null);
    assert.equal(reconcileDelegatedWatch(later,returned).restored,'second');
  }
  for(const change of [
    {session:{...creator}},{owner:'other-profile'},{epoch:8},{now:121001},{source:'camera'},
    {selected:'someone'},{peer:{...returned.peer,id:'unrelated'}},{peer:{...returned.peer,slot:0}},
    {delegation:null},{delegation:{...returned.delegation,id:'other'}},{delegation:{...returned.delegation,host:true}}
  ])assert.equal(reconcileDelegatedWatch(pending,{...returned,...change}),null);
  for(const change of [
    {delegation:null},{delegation:{...leader,host:true}},{source:'camera'},{source:null},{selected:null},
    {selected:'second'},{visible:false},{session},{session:{...creator,groupVoice:{}}}
  ])assert.equal(rememberDelegatedWatch({...watching,...change}),null);
  assert.equal(reconcileDelegatedWatch(null,returned),null);
});

test('a delegated game host can only reuse the original live window and token in its authenticated room',()=>{
  const track={kind:'video',readyState:'live'};
  const delegation={id:'approved',peer:'host',host:true,waiting:false};
  const share={...scope,token:'one',kind:'screen',sharing:true,track,delegation};
  const saved=rememberGuestShare(share);
  assert.ok(saved);
  const back={...share,session:{...session,selfId:'second'},now:2000};
  assert.equal(guestShareStatus(saved,{...back,delegation:{...delegation,waiting:true}}),'wait');
  assert.equal(guestShareStatus(saved,back),'ready');
  for(const change of [
    {owner:'other-profile'},{epoch:8},{now:121001},{now:999},{token:'two'},{token:null},{sharing:false},
    {kind:'camera'},{track:null},{track:{...track}},{session:{...session,hostDevice:'other'}},
    {session:{...session,hostPerson:'other'}},{session:{...session,mixRoom:'other'}},
    {session:{...session,internet:true}},{session:{...session,groupVoice:{}}},{session:creator},
    {delegation:null},{delegation:{...delegation,host:false}},{delegation:{...delegation,peer:'other'}},
    {delegation:{...delegation,id:'another'}}
  ])assert.equal(guestShareStatus(saved,{...back,...change}),'stop');
  track.getSettings=()=>({facingMode:'user'});
  assert.equal(guestShareStatus(saved,back),'stop');
  track.getSettings=()=>({});
  track.readyState='ended';
  assert.equal(guestShareStatus(saved,back),'stop');
});

test('default screen lane and retired endpoints cannot authorize a delegated watch',t=>{
  let updates=0;
  const room=new RoomMedia({session:{...creator,selfId:'host'},videoSourceChanged(){updates++;}});
  t.after(()=>room.close());
  const player=watching.peer;
  room.peers=[peer,player];
  const ep={id:player.id,remoteSlot:player.slot,pc:{close(){}}};
  room.endpoints.set(ep.id,ep);
  const packet={kind:'video-source',peerId:player.id,slot:player.slot,source:'screen'};
  assert.equal(room.videoSource(player.slot),'screen');
  assert.equal(room.confirmedGuestSource(player),null);
  room.receiveVideoSource(ep,{...packet,slot:2});
  assert.equal(room.confirmedGuestSource(player),null);
  room.receiveVideoSource(ep,packet);
  assert.equal(room.confirmedGuestSource(player),'screen');
  assert.equal(updates,1);
  room.endpoints.set(ep.id,{...ep,confirmedSource:undefined});
  room.receiveVideoSource(ep,packet);
  assert.equal(room.confirmedGuestSource(player),null);
  assert.equal(updates,1);
});

test('a third player follows only its accepted seat and the new confirmed direct channel',()=>{
  const direct={grant:'first',peer:'leader',slot:3,waiting:true};
  const initial={...scope,direct,selected:'leader',source:'screen',peer:{id:'leader',sharing:true,slot:1}};
  const pending=rememberDirectWatch(initial);
  assert.ok(pending);
  const fresh={...initial,selected:null,peer:{id:'new',sharing:true,slot:2},linked:true,
    direct:{grant:'second',peer:'new',slot:3,waiting:false,resumedFrom:'first'}};
  for(const wait of [{linked:false},{visible:false},{peer:null},{source:null},{peer:{...fresh.peer,sharing:false}}]){
    const later=reconcileDirectWatch(pending,{...fresh,...wait});
    assert.equal(later.restored,null);
    assert.equal(reconcileDirectWatch(later,fresh).restored,'new');
  }
  for(const change of [{owner:'another'},{session:{...session}},{now:121001},{source:'camera'},
    {selected:'another'},{direct:null},{direct:{...fresh.direct,resumedFrom:'other'}},
    {direct:{...fresh.direct,slot:4}},{direct:{...direct,peer:'new'}},{peer:{...fresh.peer,slot:0}}])
    assert.equal(reconcileDirectWatch(pending,{...fresh,...change}),null);
  assert.equal(rememberDirectWatch({...initial,selected:'another'}),null);
  assert.equal(rememberDirectWatch({...initial,source:'camera'}),null);
  assert.equal(reconcileDirectWatch(pending,{...initial,selected:null,linked:true}).restored,null);
  const half=reconcileDirectWatch(pending,{...fresh,linked:false});
  const again=reconcileDirectWatch(half,{...fresh,direct:{...fresh.direct,waiting:true}});
  assert.equal(again.restored,null);
  assert.equal(reconcileDirectWatch(again,{...fresh,direct:{...fresh.direct,grant:'third',resumedFrom:'second'}}).restored,'new');
});
