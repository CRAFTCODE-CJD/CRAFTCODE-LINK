import test from 'node:test';
import assert from 'node:assert/strict';
import {MediaRelayRoute,localMediaRelayServers,isMediaRelayCandidate,mediaRelayDescription} from '../src/renderer/media-relay-route.mjs';
import {RoomMedia} from '../src/renderer/peer.mjs';
import {routeProblem,roomReport} from '../src/renderer/diagnostics.mjs';

const relay={urls:'turn:127.0.0.1:45678?transport=tcp',username:'temporary-fixture',credential:'private-fixture'};
const stun={urls:'stun:stun.example.invalid:3478'};
// The mock PC already exposes the eight-slot layout. Include that layout in
// its SDP too, as the real PC does before setRemoteDescription can emit tracks.
const roomSdp='v=0\r\n'+Array.from({length:24},(_,mid)=>{
  const video=mid%3===1;
  return `m=${video?'video':'audio'} 9 UDP/TLS/RTP/SAVPF ${video?96:111}\r\na=mid:${mid}\r\n`;
}).join('')+'m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:24\r\n';
test('local media adapter accepts only authenticated loopback TURN/TCP endpoints',()=>{
  assert.deepEqual(localMediaRelayServers([relay]),[relay]);
  for(const value of [null,[],[relay,relay,relay],[{...relay,urls:'turn:example.invalid:45678?transport=tcp'}],
    [{...relay,urls:'turn:127.0.0.1:0?transport=tcp'}],[{...relay,urls:'turn:127.0.0.1:45678?transport=udp'}],
    [{...relay,username:''}],[{...relay,credential:[]}],[{...relay,urls:[relay.urls]}]])assert.deepEqual(localMediaRelayServers(value),[]);
});
test('one pending adapter request is shared and endpoint close discards late credentials',async()=>{
  let resolve,calls=0;
  const route=new MediaRelayRoute({request:()=>{calls++;return new Promise(r=>{resolve=r;});}});
  const a=route.prepare('timeout'),b=route.prepare('remote');
  await Promise.resolve();assert.equal(calls,1);route.close();resolve([relay]);
  assert.deepEqual(await a,[]);assert.deepEqual(await b,[]);assert.deepEqual(route.servers,[]);
});
test('adapter timeout is bounded, automatic retries back off and an explicit retry can recover',async()=>{
  let ready=false,calls=0,now=100;
  const route=new MediaRelayRoute({request:()=>{calls++;return ready?[relay]:new Promise(()=>{});},timeoutMs:10,now:()=>now});
  assert.deepEqual(await route.prepare('timeout'),[]);assert.equal(route.state,'unavailable');
  assert.deepEqual(await route.prepare('ice-failed'),[]);assert.equal(calls,1);
  ready=true;assert.deepEqual(await route.prepare('retry',{force:true}),[relay]);assert.equal(calls,2);
  assert.equal(route.selected({candidateType:'relay',url:relay.urls}),true);
  assert.equal(route.selected({candidateType:'relay',url:'turn:other.invalid:45678'}),false);
  assert.equal(route.selected({candidateType:'host',url:relay.urls}),false);
  route.close();
});

function fixture(t,{role='host',session={},request=async()=>[relay],expectedErrors=[]}={}){
  const configs=[],signals=[],events=[],errors=[];
  let config={iceServers:[stun],iceTransportPolicy:'all'};
  const transceivers=Array.from({length:24},()=>({sender:{replaceTrack:async()=>{},setStreams(){}},receiver:{}}));
  const pc={connectionState:'new',iceConnectionState:'new',signalingState:'stable',iceGatheringState:'complete',remoteDescription:null,
    getConfiguration:()=>config,setConfiguration:value=>{configs.push(value);config=value;events.push('configure');},
    getTransceivers:()=>transceivers,getStats:async()=>new Map(),createOffer:async()=>({type:'offer',sdp:roomSdp}),
    createAnswer:async()=>({type:'answer',sdp:roomSdp}),addIceCandidate:async()=>{},
    setLocalDescription:async value=>{pc.localDescription=value;pc.signalingState=value.type==='offer'?'have-local-offer':'stable';},
    setRemoteDescription:async value=>{events.push('remote');pc.remoteDescription=value;pc.signalingState=value.type==='offer'?'have-remote-offer':'stable';},
    close(){pc.signalingState='closed';},addTransceiver(){return {sender:{}};}};
  const media=new RoomMedia({session:{role,selfId:role==='host'?'host':'guest',hostId:'host',direct:true,usePeerIce:true,iceServers:[stun],...session},
    sendSignal:data=>signals.push(data),refreshIce:async()=>[stun],requestLinkRelay:request,peerFactory:()=>pc,onError:error=>errors.push(error)});
  media.senderStreams=()=>[];media.restoreCameraStreams=()=>{};media.applyEncoding=async()=>{};
  media.scheduleRestart=()=>{};
  media.peers=[{id:'host',slot:0},{id:'guest',slot:1}];
  const ep=media.createEndpoint(role==='host'?'guest':'host',role==='host'?1:0);
  t.after(()=>{media.close();assert.deepEqual(errors,expectedErrors);});
  return {media,ep,pc,configs,signals,events};
}
test('failed direct ICE prepares one scoped LINK route and negotiates without changing tracks or rights',async t=>{
  const requests=[];
  const f=fixture(t,{request:async value=>{requests.push(value);return [relay];}});
  const voice={kind:'audio'},screen={kind:'video'};
  f.media.tracks.set('0:voice',voice);f.media.tracks.set('0:screen',screen);f.media.speakers.add('guest');
  f.pc.connectionState='failed';f.pc.iceConnectionState='failed';
  f.media.maybeRestart(f.ep);await f.ep.queue;
  assert.deepEqual(requests,[{peerId:'guest',reason:'ice-failed'}]);
  assert.deepEqual(f.configs.at(-1).iceServers,[relay]);assert.equal(f.configs.at(-1).iceTransportPolicy,'relay');
  assert.equal(f.signals.at(-1).data.mediaRelay,true);
  assert.equal(f.media.tracks.get('0:voice'),voice);assert.equal(f.media.tracks.get('0:screen'),screen);
  assert(f.media.speakers.has('guest'));assert.equal(f.media.allowedVoice,true);
});
test('an isolated STUN gathering error does not move a healthy call or request the local adapter',async t=>{
  let calls=0;const f=fixture(t,{request:()=>{calls++;return [relay];}});
  f.pc.connectionState='connected';f.pc.iceConnectionState='completed';
  f.pc.onicecandidateerror({errorCode:701,errorText:'private error',url:'turn:secret.invalid'});
  assert.equal(calls,0);assert.equal(f.configs.length,0);assert.deepEqual([...f.ep.iceErrors],[701]);
  assert.equal(await f.media.prepareLinkRelay(f.ep,'timeout'),false);assert.equal(calls,0);
});
test('unsupported backend, manual IP rooms, group calls and strict mode retain their original ICE',async t=>{
  const unavailable=fixture(t,{request:async()=>[]});unavailable.pc.connectionState='failed';
  unavailable.media.maybeRestart(unavailable.ep);await unavailable.ep.queue;
  assert.deepEqual(unavailable.configs.at(-1).iceServers,[stun]);assert.equal(unavailable.configs.at(-1).iceTransportPolicy,'all');
  assert.equal(unavailable.signals.at(-1).data.mediaRelay,undefined);
  for(const session of [{direct:false},{direct:false,internet:true},{groupVoice:{group:'demo'}},{relayOnly:true},{usePeerIce:false}]){
    // No chat/data channels are needed for these contract checks.
    if(session.internet)continue;
    let calls=0;const f=fixture(t,{session,request:()=>{calls++;return [relay];}});
    f.pc.connectionState='failed';f.media.maybeRestart(f.ep);await f.ep.queue;
    assert.equal(calls,0);assert.equal(f.ep.linkRelay,undefined);
  }
});
test('guest prepares its adapter before answering a LINK fallback offer',async t=>{
  const f=fixture(t,{role:'guest',request:async()=>{f.events.push('adapter');return [relay];}});
  await f.media.acceptSignal('host',{type:'offer',sdp:roomSdp,round:1,mediaRelay:true});
  assert.deepEqual(f.events.slice(0,3),['adapter','configure','remote']);
  assert.equal(f.signals.at(-1).data.type,'answer');assert.equal(f.signals.at(-1).data.mediaRelay,true);
});
test('a remote fallback flag cannot switch a healthy direct path',async t=>{
  let calls=0;const f=fixture(t,{role:'guest',request:()=>{calls++;return [relay];}});
  f.pc.connectionState='connected';f.pc.iceConnectionState='completed';
  await f.media.acceptSignal('host',{type:'offer',sdp:roomSdp,round:1,mediaRelay:true});
  assert.equal(calls,0);assert.equal(f.ep.linkRelayActive,undefined);assert.equal(f.signals.at(-1).data.mediaRelay,undefined);
});
test('synthetic addresses stay out of ordinary remote SDP and trickled candidates',async t=>{
  const candidate='candidate:demo 1 udp 1234 198.18.0.2 40000 typ relay';
  const sdp=roomSdp+'c=IN IP4 198.18.0.2\r\na='+candidate+'\r\n';
  assert.equal(isMediaRelayCandidate(candidate),true);
  assert.equal(isMediaRelayCandidate('candidate:vpn 1 udp 1234 198.18.0.1 45832 typ host'),false);
  assert.doesNotMatch(mediaRelayDescription(sdp,false),/198\.18\.0\.[12]/);
  assert.equal(mediaRelayDescription(sdp,true),sdp);
  const f=fixture(t,{role:'guest',request:async()=>[]});
  let iceCalls=0;f.pc.addIceCandidate=async()=>{iceCalls++;};
  await f.media.acceptSignal('host',{type:'offer',sdp,round:1,mediaRelay:true});
  assert.doesNotMatch(f.pc.remoteDescription.sdp,/198\.18\.0\.[12]/);
  await f.media.acceptSignal('host',{type:'ice',candidate:{candidate},mediaRelay:true});
  assert.equal(iceCalls,0);assert.equal(f.ep.candidates.length,0);
  f.ep.candidates.push({candidate});await f.media.flushCandidates(f.ep);
  assert.equal(iceCalls,0,'queued synthetic candidates cannot survive a return to ordinary ICE');
});
test('a guest rejects an incompatible layout before accepting remote media tracks',async t=>{
  const f=fixture(t,{role:'guest',expectedErrors:['Медиа: Несовместимая версия структуры медиа']});
  await f.media.acceptSignal('host',{type:'offer',sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\n',round:1});
  assert.equal(f.pc.remoteDescription,null);
  assert.equal(f.signals.length,0);
  assert(!f.events.includes('remote'));
});
test('a host returns to ordinary ICE when an older counterpart does not acknowledge the fallback',async t=>{
  const f=fixture(t);f.pc.connectionState='failed';f.media.maybeRestart(f.ep);await f.ep.queue;
  const round=f.ep.round;assert.equal(f.ep.offerRelay,true);
  await f.media.acceptSignal('guest',{type:'answer',sdp:roomSdp,round});
  assert.equal(f.ep.linkRelayActive,false);assert.deepEqual(f.configs.at(-1).iceServers,[stun]);
  assert.equal(f.signals.at(-1).data.mediaRelay,undefined);assert(f.ep.round>round);
});
test('late fallback availability cannot reconfigure an endpoint after room exit',async t=>{
  let resolve;const f=fixture(t,{request:()=>new Promise(r=>{resolve=r;})});
  f.pc.connectionState='failed';f.media.maybeRestart(f.ep);await Promise.resolve();await Promise.resolve();
  f.media.close();resolve?.([relay]);await f.ep.queue;assert.equal(f.configs.length,0);assert.equal(f.signals.length,0);
});

test('a failed local adapter returns to ordinary ICE and a manual retry can prepare it again',async t=>{
  let available=true,calls=0;
  const f=fixture(t,{request:async()=>{calls++;return available?[relay]:[];}});
  f.pc.connectionState='failed';f.pc.iceConnectionState='failed';
  f.media.maybeRestart(f.ep);await f.ep.queue;
  assert.equal(f.ep.linkRelayActive,true);
  // Move both local timing guards back: manual retries retain the real minimum
  // spacing between completed negotiations, even if a provider was slow.
  available=false;f.ep.lastRestart=f.ep.lastRestartFinished=0;f.media.routeChanged(f.ep,'retry');await f.ep.queue;
  assert.equal(f.ep.linkRelayActive,false);assert.equal(f.ep.linkRelay.state,'unavailable');
  assert.deepEqual(f.ep.linkRelay.servers,[]);
  assert.deepEqual(f.configs.at(-1).iceServers,[stun]);assert.equal(f.signals.at(-1).data.mediaRelay,undefined);
  available=true;f.ep.lastRestart=f.ep.lastRestartFinished=0;f.media.routeChanged(f.ep,'retry');await f.ep.queue;
  assert.equal(f.ep.linkRelayActive,true);assert.equal(calls,3);
  assert.equal(f.signals.at(-1).data.mediaRelay,true);
});

test('fallback diagnostics report measured selection and counters without relay credentials or addresses',()=>{
  const sample={state:'connected',sampledAt:'demo',iceState:'completed',gatheringState:'complete',localCandidates:1,rttMs:3,
    localTypes:['relay'],remoteTypes:['relay'],servers:['turn'],linkRelayState:'active',linkRelayAttempts:2,
    iceFailures:1,iceTimeouts:1,candidateType:'relay',protocol:'udp',relayProtocol:'tcp',inbound:[],
    rawPrivate:relay,localAddress:'198.18.0.1'};
  const result=roomReport({environment:{version:'test'},session:{role:'host',selfId:'host'},
    peers:[{id:'host',slot:0},{id:'guest',slot:1}],stats:new Map([['guest',sample]])});
  assert.match(result,/Резервный канал LINK · используется · попыток 2/);
  assert.match(result,/Сбои ICE 1 · истечения времени ожидания 1/);
  assert.match(result,/Маршрут LINK/);
  for(const secret of [relay.urls,relay.username,relay.credential,'198.18.0.1'])assert(!result.includes(secret));
});
test('preparing LINK fallback suppresses the misleading no-relay diagnosis',()=>{
  const sample={remoteSdp:true,state:'connecting',gatheringState:'complete',routeAge:30000,candidateType:'',localTypes:['host'],remoteTypes:['host'],servers:[],linkRelayState:'preparing'};
  assert.equal(routeProblem([sample],{publicStun:true}).noRelay,false);
});
