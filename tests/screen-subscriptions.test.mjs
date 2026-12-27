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
  assert.deepEqual(s.negotiation(first,'offer'),{screenSubscription:2,screenDemand:true}); // second unknown/legacy
  assert.equal(s.receiveNegotiation(first,{type:'answer',screenSubscription:1,screenView:null}),false);
  assert.equal(s.receiveNegotiation(first,{type:'answer',screenSubscription:2,screenView:null}),true);
  assert.equal(s.permits(first,0,'screen'),false);
  assert.equal(s.permits(second,0,'screen'),true);
  assert.equal(s.permits(first,0,'voice'),true);
});

test('a compatible viewer chooses exactly one current sharing peer; device identities survive slot reuse safely',()=>{
  const {subscriptions:s,media,first,second,denied}=fixture();
  s.receiveNegotiation(first,{type:'answer',screenSubscription:2,screenView:view('host')});
  s.receiveNegotiation(second,{type:'answer',screenSubscription:2,screenView:null});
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
  s.receiveNegotiation(first,{type:'answer',screenSubscription:2,screenView:null});
  assert.equal(s.sourceWanted(first),true); // second has not supplied capability
  s.receiveNegotiation(second,{type:'answer',screenSubscription:2,screenView:null});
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
  assert.equal(s.receiveNegotiation(first,{type:'offer',screenSubscription:2,screenDemand:false}),true);
  assert.equal(s.permits(first,1,'screen'),false);assert.equal(s.permits(first,1,'system'),false);
  assert.equal(s.permits(first,1,'voice'),true);
  assert.equal(s.receiveControl(second,{kind:'screen-demand-v1',wanted:true}),false);
  assert.equal(s.receiveControl(first,{kind:'screen-demand-v1',wanted:true,extra:1}),false);
  assert.equal(s.receiveControl(first,{kind:'screen-demand-v1',wanted:true}),true);
  assert.equal(s.permits(first,1,'screen'),true);
  assert.equal(s.receiveControl(first,{kind:'screen-demand-v1',wanted:false}),true);
  assert.equal(s.receiveNegotiation(first,{type:'offer',screenSubscription:2,screenDemand:true}),false);
  assert.equal(s.permits(first,1,'screen'),false);
  cameras.add(1);assert.equal(s.permits(first,1,'screen'),false);assert.equal(s.permits(first,1,'camera'),true);assert.equal(s.permits(first,1,'system'),false);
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

test('isolated camera lanes never reinterpret the previous screen receiver as a camera; legacy source requires a view',t=>{
  const room=new RoomMedia({session:{role:'host',selfId:'host',hostId:'host'},sendSignal:()=>{},screenSubscriptions:true});
  t.after(()=>room.close());room.peers=roster.slice();
  const first={id:'first',remoteSlot:1,screenSubscriptions:true,cameraLanes:true,baseSlots:8,pc:{signalingState:'stable',close(){}}};
  const second={id:'second',remoteSlot:2,screenSubscriptions:true,cameraLanes:true,baseSlots:8,pc:{signalingState:'stable',close(){}}};
  room.endpoints.set(first.id,first);room.endpoints.set(second.id,second);
  const oldScreen={kind:'video',readyState:'live'},camera={kind:'video',readyState:'live'};
  room.tracks.set('1:screen',oldScreen);room.tracks.set('1:camera',camera);
  room.videoSources.set('first','camera');
  assert.deepEqual(room.endpointTrackIdentity(first,4),{slot:1,role:'screen'});
  assert.deepEqual(room.endpointTrackIdentity(first,25),{slot:1,role:'camera'});
  assert.equal(room.getTrack(1,'screen'),camera);
  assert.equal(room.screenSubscriptions.permits(second,1,'camera'),true);
  assert.equal(room.screenSubscriptions.permits(second,1,'screen'),false);
  room.videoSources.delete('first');
  assert.equal(room.screenSubscriptions.permits(second,1,'camera'),false);
  assert.equal(room.screenSubscriptions.permits(second,1,'screen'),false);
  first.screenSubscriptions=false;first.cameraLanes=false;room.videoSources.set(first.id,'camera');
  assert.equal(room.visualNeedsSelection(1),true);
  assert.equal(room.screenSubscriptions.permits(second,1,'camera'),false);
  assert.equal(room.screenSubscriptions.permits(second,1,'screen'),false);
  assert.equal(room.screenSubscriptions.receiveControl(second,{kind:'screen-view-v1',view:view('first')}),true);
  assert.equal(room.screenSubscriptions.permits(second,1,'screen'),true);
  assert.equal(room.getTrack(1,'screen'),oldScreen);
});

test('a canceled local visual change cannot attach to a later generation',async t=>{
  const room=new RoomMedia({session:{role:'host',selfId:'host',hostId:'host'},sendSignal:()=>{},screenSubscriptions:true});
  t.after(()=>room.close());room.peers=roster.slice();
  const calls=[];let entered,release;const waiting=new Promise(resolve=>entered=resolve);
  room.setLocalTrack=async(role,track)=>{
    calls.push([role,track]);
    if(calls.length===1){entered();await new Promise(resolve=>release=resolve);}
  };
  room.setVideoSource=source=>calls.push(['source',source]);
  const screen={kind:'video'},camera={kind:'video'};
  const stale=room.setLocalVisual(screen,null,'screen');await waiting;
  const replacement=room.setLocalVisual(camera,null,'camera');release();
  assert.equal(await stale,false);assert.equal(await replacement,true);
  assert.ok(!calls.some(([,track])=>track===screen));
  assert.deepEqual(calls.at(-1),['camera',camera]);
});

test('direct play suppresses only the duplicate guest screen and restores it on fallback',async t=>{
  const viewer=new RoomMedia({session:{role:'guest',selfId:'first',hostId:'host'},sendSignal:()=>{},screenSubscriptions:true});
  t.after(()=>viewer.close());viewer.peers=roster.slice();
  const {subscriptions:s,first,second,media}=fixture();
  s.receiveNegotiation(first,{type:'answer',screenSubscription:2,screenView:null});
  s.receiveNegotiation(second,{type:'answer',screenSubscription:2,screenView:null});
  const fromHost={id:'host',screenSubscriptions:true};
  const packet=()=>viewer.screenSubscriptions.control(fromHost);
  await viewer.setScreenViewer('second');
  assert(s.receiveControl(first,packet()));
  assert(s.permits(first,2,'screen'));assert(s.permits(first,2,'system'));
  await viewer.setScreenViewer('second',true);
  assert.deepEqual(packet(),{kind:'screen-view-v1',view:view('second'),audioOnly:true});
  assert(s.receiveControl(first,packet()));
  assert(!s.permits(first,2,'screen'));assert(s.permits(first,2,'system'));assert(s.permits(first,2,'voice'));
  assert(s.sourceWanted(second));assert(!s.permits(first,0,'system'));
  assert(!s.receiveControl(first,packet()));
  await viewer.setScreenViewer('second',false);
  assert(s.receiveControl(first,packet()));
  assert(s.permits(first,2,'screen'));assert(s.permits(first,2,'system'));
  await viewer.setScreenViewer('second',true);assert(s.receiveControl(first,packet()));
  media.peers=media.peers.map(p=>p.slot===2?{...p,id:'other'}:p);
  s.prune();assert.equal(first.screenView,null);assert(!first.screenAudioOnly);
  assert(!s.receiveControl(first,packet()));assert(!s.permits(first,2,'system'));
  await viewer.setScreenViewer('host',true);
  assert.deepEqual(packet(),{kind:'screen-view-v1',view:view('host')});
  await viewer.setScreenViewer(null,true);
  assert.deepEqual(packet(),{kind:'screen-view-v1',view:null});
});

test('a guest cannot widen permissions with the direct video hint',()=>{
  const {subscriptions:s,first,second,denied}=fixture();
  s.receiveNegotiation(first,{type:'answer',screenSubscription:2,screenView:view('host')});
  const request={kind:'screen-view-v1',view:view('second'),audioOnly:true};
  for(const delta of [{view:null},{view:view('host')},{view:view('first')},{view:{peerId:'second',slot:1}},
    {audioOnly:1},{audioOnly:false},{extra:'invalid'}]){
    assert(!s.receiveControl(first,{...request,...delta}));
    assert(s.permits(first,0,'screen'));assert(!s.permits(first,2,'system'));
  }
  denied.add(2);assert(!s.receiveControl(first,request));denied.clear();
  assert(s.receiveControl(first,request));assert(!s.permits(first,2,'screen'));
  assert(s.permits(second,0,'screen')); // independent legacy viewer
  assert(s.channelClosed(first));assert(!first.screenAudioOnly);
  assert(!s.permits(first,2,'screen'));assert(!s.permits(first,2,'system'));
});

test('direct-only viewing cuts duplicate encoding at the source, preserving sound and other watchers',()=>{
  const {subscriptions:s,first,second}=fixture();
  const {subscriptions:guest,first:fromHost}=fixture(false);
  guest.receiveNegotiation(fromHost,{type:'offer',screenSubscription:2,screenDemand:true});
  s.receiveNegotiation(first,{type:'answer',...guest.negotiation(fromHost,'answer')});
  s.receiveNegotiation(second,{type:'answer',screenSubscription:2,screenView:null});
  assert(s.receiveControl(second,{kind:'screen-view-v1',view:view('first'),audioOnly:true}));
  const audio=s.control(first);
  assert.deepEqual(audio,{kind:'screen-demand-v1',wanted:true,audioOnly:true});
  assert(guest.receiveControl(fromHost,audio));
  assert(guest.permits(fromHost,1,'system'));assert(!guest.permits(fromHost,1,'screen'));
  assert(guest.permits(fromHost,1,'voice'));
  assert(!guest.receiveControl(fromHost,{...audio,wanted:false}));
  assert(!guest.receiveControl(fromHost,{...audio,audioOnly:0}));
  s.selected('first');assert(guest.receiveControl(fromHost,s.control(first)));
  assert(guest.permits(fromHost,1,'screen'));
  s.selected(null);first.splitScreenDemand=false;
  assert.deepEqual(s.control(first),{kind:'screen-demand-v1',wanted:true});
  first.splitScreenDemand=true;s.channelClosed(second);
  assert(guest.receiveControl(fromHost,s.control(first)));
  assert(!guest.permits(fromHost,1,'system')&&!guest.permits(fromHost,1,'screen'));
});
