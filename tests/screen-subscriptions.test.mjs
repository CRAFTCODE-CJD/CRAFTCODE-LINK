import assert from 'node:assert/strict';
import test from 'node:test';
import {ScreenSubscriptions} from '../src/renderer/screen-subscriptions.mjs';
import {RoomMedia} from '../src/renderer/peer.mjs';

const roster=[{id:'host',slot:0,sharing:true},{id:'first',slot:1,sharing:true},{id:'second',slot:2,sharing:true}];
const view=id=>{const p=roster.find(p=>p.id===id);return {peerId:p.id,slot:p.slot};};
function fixture(isHost=true,enabled=true){
  const first={id:isHost?'first':'host',remoteSlot:isHost?1:0,pc:{signalingState:'stable'}};
  const second={id:'second',remoteSlot:2,pc:{signalingState:'stable'}};
  const cameras=new Set(),denied=new Set();
  const media={isHost,peers:roster.slice(),session:{hostId:'host',selfId:isHost?'host':'first'},selfSlot:isHost?0:1,
    endpoints:new Map(isHost?[[first.id,first],[second.id,second]]:[[first.id,first]]),
    allowed:slot=>!denied.has(slot),videoSource:slot=>cameras.has(slot)?'camera':'screen'};
  return {media,first,second,cameras,denied,subscriptions:new ScreenSubscriptions(media,enabled)};
}

test('screen capability is opt-in and legacy endpoint still receives all ordinary tracks',()=>{
  const legacy=fixture(true,false);
  assert.deepEqual(legacy.subscriptions.negotiation(legacy.first,'offer'),{});
  assert.equal(legacy.subscriptions.receiveNegotiation(legacy.first,{type:'answer',screenSubscription:1,screenView:null}),false);
  assert.equal(legacy.subscriptions.permits(legacy.first,0,'screen'),true);
  const {subscriptions:s,first,second}=fixture();
  assert.deepEqual(s.negotiation(first,'offer'),{screenSubscription:1,screenDemand:true}); // second unknown/legacy
  assert.equal(s.receiveNegotiation(first,{type:'answer',screenSubscription:1,screenView:null}),true);
  assert.equal(s.permits(first,0,'screen'),false);
  assert.equal(s.permits(second,0,'screen'),true);
  assert.equal(s.permits(first,0,'voice'),true);
});

test('a compatible viewer chooses exactly one current sharing peer; device identities survive slot reuse safely',()=>{
  const {subscriptions:s,media,first,second,denied}=fixture();
  s.receiveNegotiation(first,{type:'answer',screenSubscription:1,screenView:view('host')});
  s.receiveNegotiation(second,{type:'answer',screenSubscription:1,screenView:null});
  assert.equal(s.permits(first,0,'screen'),true);assert.equal(s.permits(first,0,'system'),true);
  assert.equal(s.permits(first,2,'screen'),false);assert.equal(s.permits(second,0,'screen'),false);
  for(const choice of [view('first'),{peerId:'other',slot:2},{peerId:'second',slot:1},{...view('second'),extra:1}])
    assert.equal(s.receiveControl(first,{kind:'screen-view-v1',view:choice}),false);
  assert.equal(s.receiveControl(first,{kind:'screen-view-v1',view:view('second')}),true);
  assert.equal(s.permits(first,2,'system'),true);assert.equal(s.permits(first,0,'screen'),false);
  media.peers[2]={id:'replacement',slot:2,sharing:true};s.prune();
  assert.equal(first.screenView,null);assert.equal(s.permits(first,2,'screen'),false);
  denied.add(0);assert.equal(s.receiveControl(first,{kind:'screen-view-v1',view:view('host')}),false);
});

test('host aggregates local and compatible remote demand without withholding media from a legacy viewer',()=>{
  const {subscriptions:s,media,first,second}=fixture();
  s.receiveNegotiation(first,{type:'answer',screenSubscription:1,screenView:null});
  assert.equal(s.sourceWanted(first),true); // second has not supplied capability
  s.receiveNegotiation(second,{type:'answer',screenSubscription:1,screenView:null});
  assert.equal(s.sourceWanted(first),false);
  assert.equal(s.selected('first'),true);assert.equal(s.sourceWanted(first),true);
  s.receiveControl(second,{kind:'screen-view-v1',view:view('first')});
  s.selected(null);assert.equal(s.sourceWanted(first),true);
  s.channelClosed(second);assert.equal(s.sourceWanted(first),false);
  assert.equal(s.receiveControl(second,{kind:'screen-view-v1',view:view('first')}),true);
  media.peers[1]={...media.peers[1],sharing:false};s.prune();
  assert.equal(s.sourceWanted(first),false);assert.equal(second.screenView,null);
});

test('guest trusts demand only from the negotiated host, not arbitrary participants or late signaling',()=>{
  const {subscriptions:s,first,second,cameras}=fixture(false);
  assert.equal(s.receiveControl(first,{kind:'screen-demand-v1',wanted:false}),false);
  assert.equal(s.permits(first,1,'screen'),true); // unknown host supports legacy
  assert.equal(s.receiveNegotiation(first,{type:'offer',screenSubscription:1,screenDemand:false}),true);
  assert.equal(s.permits(first,1,'screen'),false);assert.equal(s.permits(first,1,'system'),false);
  assert.equal(s.permits(first,1,'voice'),true);
  assert.equal(s.receiveControl(second,{kind:'screen-demand-v1',wanted:true}),false);
  assert.equal(s.receiveControl(first,{kind:'screen-demand-v1',wanted:true,extra:1}),false);
  assert.equal(s.receiveControl(first,{kind:'screen-demand-v1',wanted:true}),true);
  assert.equal(s.permits(first,1,'screen'),true);
  assert.equal(s.receiveControl(first,{kind:'screen-demand-v1',wanted:false}),true);
  assert.equal(s.receiveNegotiation(first,{type:'offer',screenSubscription:1,screenDemand:true}),false);
  assert.equal(s.permits(first,1,'screen'),false);
  cameras.add(1);assert.equal(s.permits(first,1,'screen'),true);assert.equal(s.permits(first,1,'system'),false);
  cameras.delete(1);s.receiveControl(first,{kind:'screen-demand-v1',wanted:true});s.channelClosed(first);
  assert.equal(s.permits(first,1,'screen'),false);
});

test('one slow sender keeps at most a single dirty update; closing a view wins over pending attach',async t=>{
  const room=new RoomMedia({session:{role:'host',selfId:'host',hostId:'host'},sendSignal:()=>{},screenSubscriptions:true});
  t.after(()=>room.close());
  room.peers=roster.slice();room.senderStreams=()=>[];room.applyEncoding=async()=>{};
  let release,started;const began=new Promise(resolve=>started=resolve);
  const video={kind:'video',readyState:'live'},system={kind:'audio',readyState:'live'},voice={kind:'audio',readyState:'live'};
  const transitions=[];
  const senders=[{track:voice},{track:null},{track:null}].map(s=>({...s,async replaceTrack(track){
    transitions.push(track);
    if(track===video){started();await new Promise(resolve=>release=resolve);}
    this.track=track;
  },setStreams(){}}));
  const ep={id:'first',remoteSlot:1,screenSubscriptions:true,screenView:view('host'),pc:{signalingState:'stable',
    getTransceivers:()=>senders.map(sender=>({sender})),close(){}}};
  room.endpoints.set(ep.id,ep);room.tracks.set('0:screen',video);room.tracks.set('0:system',system);
  const pending=room.reconcileEndpointScreens(ep);await began;
  ep.screenView=null;
  for(let n=0;n<200;n++)assert.equal(room.reconcileEndpointScreens(ep),pending);
  release();await pending;
  assert.equal(senders[0].track,voice);assert.equal(senders[1].track,null);assert.equal(senders[2].track,null);
  assert.deepEqual(transitions,[video,null]);assert.equal(ep.screenTrackQueue,null);
});

test('unsubscribed sender encoding is inactive even when native track detach has not completed',async t=>{
  const room=new RoomMedia({session:{role:'host',selfId:'host',hostId:'host'},sendSignal:()=>{},screenSubscriptions:true});
  t.after(()=>room.close());room.peers=roster.slice();
  const senders=['audio','video','audio'].map(kind=>({track:{kind,readyState:'live'},params:{encodings:[{active:true}]},
    getParameters(){return this.params;},async setParameters(params){this.params=params;}}));
  const ep={id:'first',remoteSlot:1,screenSubscriptions:true,screenView:null,pc:{signalingState:'stable',remoteDescription:{},
    getTransceivers:()=>senders.map(sender=>({sender,direction:'sendonly'})),close(){}}};
  room.endpoints.set(ep.id,ep);
  await room.applyEncodingNow(ep);
  assert.equal(senders[0].params.encodings[0].active,true);
  assert.equal(senders[1].params.encodings[0].active,false);assert.equal(senders[2].params.encodings[0].active,false);
});
