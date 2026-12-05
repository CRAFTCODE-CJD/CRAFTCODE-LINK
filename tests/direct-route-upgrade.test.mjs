import test from 'node:test';
import assert from 'node:assert/strict';
import {DirectRouteUpgrade,directUpgradePacket,directUpgradeSnapshot,directMediaCandidate,directMediaDescription,bridgeOnlyDescription} from '../src/renderer/media-relay-route.mjs';
import {RoomMedia} from '../src/renderer/peer.mjs';
import {createRequire} from 'node:module';
const {validateSignal}=createRequire(import.meta.url)('../src/core/protocol.cjs');

const nonce='a'.repeat(32),kind='direct-route-upgrade-v1';
const stun={urls:'stun:demo.invalid:3478'},relay={urls:'turn:127.0.0.1:45678?transport=tcp',username:'fixture',credential:'temporary'};
const control=(op,n=nonce)=>({kind,op,nonce:n});
function report(route,n,{audio=n*100,video=n*100,frames=n*3,selected='pair-'+route,videoId='video',badTransport=false}={}){
  return new Map([
    ['transport',{type:'transport',id:'transport',selectedCandidatePairId:selected}],
    [selected,{type:'candidate-pair',state:'succeeded',nominated:true,localCandidateId:'local',remoteCandidateId:'remote',bytesSent:n*200+100,bytesReceived:n*300+100}],
    ['local',{candidateType:route==='direct'?'host':'relay',protocol:'udp',address:route==='direct'?'192.0.2.10':'198.18.0.1'}],
    ['remote',{candidateType:route==='direct'?'srflx':'relay',protocol:'udp',address:route==='direct'?'192.0.2.11':'198.18.0.2'}],
    ['audio',{id:'audio',type:'inbound-rtp',kind:'audio',mid:'0',transportId:badTransport?'other':'transport',bytesReceived:audio}],
    [videoId,{id:videoId,type:'inbound-rtp',kind:'video',mid:'1',transportId:'transport',bytesReceived:video,framesDecoded:frames}],
  ]);
}
const snapshot=(...args)=>directUpgradeSnapshot(report(...args));
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(t,{drop=()=>false,deadlineMs=200}={}){
  let time=0,servers=[stun],allowed=true,canStart=true;
  const packets=[],events={host:[],guest:[]},locks=new Set(),begins=[];
  let host,guest;
  const options=role=>({host:role==='host',current:()=>allowed,canStart:()=>canStart,servers:()=>servers,now:()=>time,deadlineMs,
    acquire:()=>{if(locks.has(role))return false;locks.add(role);return true;},release:()=>locks.delete(role),
    send:p=>{packets.push({role,p});if(!drop(role,p))queueMicrotask(()=>(role==='host'?guest:host).receive(p));return true;},
    onResult:(result,job)=>events[role].push({result,tried:job.tried,keepRelay:job.keepRelay}),
    negotiate:job=>{if(host.begin(job)){begins.push(job.nonce);assert(guest.acceptOffer(job.nonce));}}});
  host=new DirectRouteUpgrade(options('host'));guest=new DirectRouteUpgrade(options('guest'));
  t.after(()=>{host.close();guest.close();});
  const both=(route,n,extra)=>{time+=2000;const s=snapshot(route,n,extra);for(const r of [host,guest])r.observe(s,true,route==='relay');};
  const warm=()=>{both('relay',1);both('relay',2);};
  const start=async()=>{guest.verifyPath(nonce);host.verifyPath(nonce);await flush();};
  return {host,guest,packets,events,locks,begins,both,warm,start,advance:ms=>{time+=ms;},setPolicy:value=>{servers=value;},setAllowed:value=>{allowed=value;},setCanStart:value=>{canStart=value;}};
}

test('upgrade messages are bounded nonce-only control schema; mixed ICE keeps only ordinary UDP or admitted bridge candidates',()=>{
  for(const op of ['prepare','ready','proof','commit','done','abort'])assert(directUpgradePacket(control(op)));
  for(const p of [null,[],control('unknown'),control('ready','old'),{...control('commit'),sdp:'unexpected'}])assert(!directUpgradePacket(p));
  const direct='candidate:1 1 udp 123 192.0.2.10 50010 typ host generation 0 ufrag abcd network-id 2';
  const c=directMediaCandidate({candidate:direct,sdpMid:'0',sdpMLineIndex:0});
  assert.equal(c.candidate,'candidate:1 1 udp 123 192.0.2.10 50010 typ host');assert.equal(c.usernameFragment,'abcd');
  assert(!directMediaCandidate({candidate:direct.replace(' ufrag abcd',''),sdpMid:'0'}));
  assert(!directMediaCandidate({candidate:direct.replace(' udp ',' tcp '),sdpMid:'0'}));
  const bridge='candidate:2 1 udp 123 198.18.0.1 40000 typ relay';
  const sdp=['v=0','a='+direct,'a='+bridge,'a='+direct.replace(' udp ',' tcp '),'a=remote-candidates:1 192.0.2.10 50010',''].join('\r\n');
  assert.equal(directMediaDescription(sdp).match(/^a=candidate:/gm).length,2);
  assert.equal(bridgeOnlyDescription(sdp).match(/^a=candidate:/gm).length,1);
});

test('verified data alone cannot migrate an idle call, nor stale media or an unsupported peer',async t=>{
  const f=fixture(t,{drop:(_,p)=>p.op==='ready',deadlineMs:25});
  assert(!f.host.verifyPath(nonce));assert(!f.host.job);
  // Two actual receive windows are required on the current nominated bridge.
  f.warm();f.advance(6000);assert(!f.host.verifyPath(nonce));
  f.both('relay',3);f.both('relay',4);
  await f.start();assert(f.host.job);assert(!f.begins.length);
  await new Promise(resolve=>setTimeout(resolve,45));
  assert(!f.host.job&&!f.guest.job);assert.equal(f.locks.size,0);
  assert(!f.events.host.some(event=>event.tried||event.result==='restored'));
});

test('both endpoints must observe fresh direct RTP and decoded frames, then mutually confirm with no extra offer',async t=>{
  const f=fixture(t);f.warm();await f.start();
  assert.deepEqual(f.begins,[nonce]);assert.equal(f.host.job.phase,'trial');assert.equal(f.guest.job.phase,'trial');
  // RTP progress on the same initial relay, or only audio on the new direct
  // pair while video is frozen, cannot commit a screen handoff.
  f.both('relay',3);f.both('relay',4);assert(!f.packets.some(({p})=>p.op==='proof'));
  f.both('direct',5);f.both('direct',6,{frames:15});f.both('direct',7,{frames:15});
  assert(!f.packets.some(({p})=>p.op==='proof'));
  // A fresh SSRC total is not an interval either. Wait for actual next rows.
  f.both('direct',8,{videoId:'video-new'});f.both('direct',9,{videoId:'video-new'});assert(!f.packets.some(({p})=>p.op==='proof'));
  f.both('direct',10,{videoId:'video-new'});await flush();
  assert.deepEqual(f.packets.map(({p})=>p.op),['prepare','ready','proof','commit','done']);
  assert.deepEqual(f.events.host.map(event=>event.result),['start','restored']);assert.deepEqual(f.events.guest.map(event=>event.result),['start','restored']);
  assert.equal(f.locks.size,0);assert(!f.host.job&&!f.guest.job);
  assert(!f.host.receive(control('done')));assert(!f.guest.receive(control('prepare')));
});

test('missing final confirmation or changed selected pair never declares a verified host handoff',async t=>{
  const f=fixture(t,{drop:(_,p)=>p.op==='done',deadlineMs:35});f.warm();await f.start();
  for(let n=3;n<=5;n++)f.both('direct',n);
  await flush();assert.equal(f.host.job.phase,'committing');assert(!f.guest.job);
  assert.equal(f.events.guest.at(-1).result,'restored');
  f.both('direct',6,{selected:'different-pair'});
  assert(!f.host.receive(control('done')));
  await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(f.events.host.at(-1).result,'kept');assert(f.events.host.at(-1).tried);assert(!f.events.host.at(-1).keepRelay);
  assert(!f.host.job&&!f.guest.job);assert.equal(f.locks.size,0);
});

test('a failed trial can retain a freshly progressing reserve, but revoked policy never commits',async t=>{
  const f=fixture(t);f.warm();await f.start();
  f.both('relay',3);f.both('relay',4);assert(f.host.job.lastRelayAt);
  f.setPolicy([]);f.both('relay',5);await flush();
  assert.equal(f.events.host.at(-1).result,'kept');assert(f.events.host.at(-1).keepRelay);assert.equal(f.locks.size,0);
  assert(!f.host.job&&!f.guest.job);
  assert(!f.host.receive(control('done')));
});

test('revoked room permission stops the trial without sending a late abort to the withdrawn route',async t=>{
  const f=fixture(t);f.warm();await f.start();const count=f.packets.length;
  f.setAllowed(false);f.both('direct',3);await flush();
  assert(!f.host.job&&!f.guest.job);assert.equal(f.locks.size,0);assert.equal(f.packets.length,count);
  assert(f.events.host.at(-1).tried&&f.events.host.at(-1).result==='kept');
});

test('snapshot rejects mixed transport provenance and only retains authorized role counters',()=>{
  const value=report('direct',1);value.set('another',{type:'transport',id:'another',selectedCandidatePairId:'second'});
  assert.equal(directUpgradeSnapshot(value),null);
  const only=directUpgradeSnapshot(report('direct',1,{badTransport:true}),(mid,kind)=>mid==='1'&&kind==='video');
  assert.deepEqual([...only.media.keys()],['video']);assert.equal(only.direct,true);
});

test('RoomMedia valid ready schedules one mixed restart and keeps the existing relay credentials, PC and track objects',async t=>{
  let config={iceServers:[relay],iceTransportPolicy:'relay'},clock=0;
  const sent=[],controls=[],events=[],configs=[],tracks=[{kind:'audio'}];
  const pc={connectionState:'connected',iceConnectionState:'completed',signalingState:'stable',remoteDescription:{sdp:'v=0\r\n'},localDescription:{sdp:'v=0\r\n'},
    getConfiguration:()=>config,setConfiguration:value=>{config=value;configs.push(value);},getTransceivers:()=>[],
    createOffer:async opts=>{assert.equal(opts.iceRestart,true);return {type:'offer',sdp:'v=0\r\n'};},
    async setLocalDescription(desc){this.localDescription=desc;this.signalingState='have-local-offer';},
    async setRemoteDescription(desc){this.remoteDescription=desc;throw Error('untagged answer must not be applied to an upgrade trial');},close(){this.signalingState='closed';}};
  const media=new RoomMedia({session:{role:'host',selfId:'host',hostId:'host',direct:true,usePeerIce:true,iceServers:[stun]},requestLinkRelay:async()=>[],
    directUpgradeEnabled:true,directCheckPolicy:()=>[stun],peerFactory:()=>pc,sendSignal:({data})=>sent.push(validateSignal(data)),onRouteEvent:e=>events.push(e)});
  t.after(()=>media.close());media.restoreCameraStreams=()=>{};media.applyEncoding=async()=>{};
  media.peers=[{id:'host',slot:0},{id:'guest',slot:1}];media.tracks.set('0:voice',tracks[0]);
  const ep=media.createEndpoint('guest',1,true);media.installChat(ep,{label:'room-chat',readyState:'open',bufferedAmount:0,send:s=>controls.push(JSON.parse(s).control)});
  ep.linkRelayActive=true;ep.bridgeSelected=true;ep.linkRelay.servers=[relay];ep.directUpgrade.now=()=>clock;
  ep.directUpgrade.observe(snapshot('relay',1),true,true);clock+=2000;ep.directUpgrade.observe(snapshot('relay',2),true,true);
  ep.directUpgrade.verifyPath(nonce);assert(controls.some(p=>p.kind===kind&&p.op==='prepare'));assert.equal(configs.length,0);
  assert(ep.directUpgrade.receive(control('ready')));await flush();await ep.queue;
  assert.equal(configs.length,1);assert.deepEqual(config.iceServers,[stun,relay]);assert.equal(config.iceTransportPolicy,'all');
  assert.equal(sent.length,1);assert.equal(sent[0].directUpgrade,nonce);assert.equal(sent[0].mediaRelay,true);
  assert.equal(ep.pc,pc);assert.equal(media.tracks.get('0:voice'),tracks[0]);
  await media.acceptSignal('guest',{type:'answer',sdp:'v=0\r\n',round:ep.round,mediaRelay:true});
  assert.equal(ep.pc.signalingState,'have-local-offer');assert.equal(sent.length,1);
  // A bounded failed trial with fresh relay media must not restart that reserve.
  pc.signalingState='stable';clock+=2000;ep.directUpgrade.observe(snapshot('relay',3),true,true);clock+=2000;ep.directUpgrade.observe(snapshot('relay',4),true,true);
  assert(ep.directUpgrade.receive(control('abort')));assert.deepEqual(config.iceServers,[relay]);assert.equal(config.iceTransportPolicy,'relay');
  assert.equal(sent.length,1);assert.equal(ep.pc,pc);assert(!ep.recovery);assert(!ep.directPreferred);
  assert(events.some(e=>e.phase==='direct-upgrade-kept'));
});

test('withdrawn strict/profile scope closes committed direct endpoint; no ordinary ICE, control or late retry',async t=>{
  let allowed=true,closed=0,writes=0,configurations=0;
  const signals=[],states=[],events=[],errors=[];
  const pc={connectionState:'connected',iceConnectionState:'completed',signalingState:'stable',createDataChannel(){return {label:'room-chat',readyState:'open',bufferedAmount:0,send(){writes++;}};},
    close(){closed++;this.signalingState='closed';},setConfiguration(){configurations++;},getTransceivers:()=>[]};
  const media=new RoomMedia({session:{role:'host',selfId:'host',hostId:'host',direct:true,usePeerIce:true,iceServers:[stun]},requestLinkRelay:async()=>[],files:{attach(){},detach(){},close(){}},
    directUpgradeEnabled:true,directCheckPolicy:()=>allowed?[stun]:null,peerFactory:()=>pc,sendSignal:value=>signals.push(value),onRouteEvent:e=>events.push(e),onState:s=>states.push(s),onError:e=>errors.push(e)});
  t.after(()=>media.close());media.peers=[{id:'host',slot:0},{id:'guest',slot:1}];
  const ep=media.createEndpoint('guest',1,true);ep.linkRelayActive=true;ep.linkRelay.servers=[relay];ep.directPreferred=true;
  allowed=false;assert(!media.sendControl('guest',{kind:'route-ping',nonce:1}));
  assert(ep.directRouteRevoked);assert(!ep.directPreferred);assert.equal(closed,1);assert.equal(writes,0);
  media.checkRoute(ep);media.routeChanged(ep,'retry');media.maybeRestart(ep);await ep.queue;
  assert.deepEqual(signals,[]);assert.equal(configurations,0);assert.equal(states.at(-1).state,'unreachable');
  assert(events.some(event=>event.phase==='direct-upgrade-revoked'));assert.match(errors.at(-1),/приватности/);
  assert(!ep.routeWatchTimer&&!ep.disconnectedTimer);
});

test('ordinary production RoomMedia keeps data-only direct checkpoint and original fallback signalling',async t=>{
  const calls=[],events=[],signals=[];
  const pc={connectionState:'connected',iceConnectionState:'completed',signalingState:'stable',createDataChannel(){return {label:'room-chat',readyState:'open',bufferedAmount:0,send:()=>calls.push('control')};},
    remoteDescription:{sdp:'v=0\r\na=ice-ufrag:fixture\r\n'},addIceCandidate:async()=>calls.push('candidate'),close(){this.signalingState='closed';},getTransceivers:()=>[]};
  const media=new RoomMedia({session:{role:'host',selfId:'host',hostId:'host',direct:true,usePeerIce:true,iceServers:[stun]},requestLinkRelay:async()=>[],files:{attach(){},close(){}},
    peerFactory:()=>pc,sendSignal:s=>signals.push(s),onRouteEvent:e=>events.push(e)});
  t.after(()=>media.close());const ep=media.createEndpoint('guest',1,true);media.peers=[{id:'host',slot:0},{id:'guest',slot:1}];
  ep.linkRelayActive=true;ep.bridgeSelected=true;ep.linkRelay.servers=[relay];
  assert(ep.directCheck&&!ep.directUpgrade);ep.directCheck.onResult('verified',nonce);
  assert(events.some(e=>e.phase==='direct-check-verified'));assert.deepEqual(calls,[]);assert.deepEqual(signals,[]);
  const candidate='candidate:1 1 udp 123 192.0.2.10 50010 typ host';
  await media.acceptSignal('guest',{type:'ice',candidate:{candidate,usernameFragment:'fixture',sdpMid:'0'}});
  assert.deepEqual(calls,['candidate']);assert.equal(media.routeDescription(ep,'v=0\r\na='+candidate+'\r\n',true),'v=0\r\na='+candidate+'\r\n');
});
