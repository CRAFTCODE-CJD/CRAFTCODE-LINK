import test from 'node:test';
import assert from 'node:assert/strict';
import {RoomMedia} from '../src/renderer/peer.mjs';
import {RouteRecoveryEvidence,mediaIceGeneration,directUpgradeSnapshot} from '../src/renderer/media-relay-route.mjs';

const stun={urls:'stun:demo.invalid:3478'};
const relay={urls:'turn:127.0.0.1:45678?transport=tcp',username:'demo',credential:'fixture'};

function fixture(t,{request=async()=>[relay],refresh=async()=>[stun],session={}}={}){
  t.mock.timers.enable({apis:['setTimeout','Date'],now:100000});
  const signals=[],controls=[],events=[],requests=[],configurations=[],errors=[];
  let config={iceServers:[stun],iceTransportPolicy:'all'};
  const pc={connectionState:'new',iceConnectionState:'new',signalingState:'stable',iceGatheringState:'complete',
    remoteDescription:{sdp:'v=0\r\na=ice-ufrag:old\r\n'},localDescription:{type:'answer',sdp:'v=0\r\n'},
    getConfiguration:()=>config,setConfiguration:value=>{config=value;configurations.push(value);},
    getTransceivers:()=>[],getStats:async()=>new Map(),createOffer:async()=>({type:'offer',sdp:'v=0\r\n'}),
    setLocalDescription:async value=>{pc.localDescription=value;pc.signalingState='have-local-offer';},
    close(){pc.signalingState='closed';}};
  const media=new RoomMedia({session:{role:'host',selfId:'host',hostId:'host',direct:true,usePeerIce:true,iceServers:[stun],...session},
    peerFactory:()=>pc,sendSignal:value=>signals.push(value),onRouteEvent:e=>events.push(e),
    refreshIce:refresh,requestLinkRelay:opts=>{requests.push(opts);return request(opts);},onError:e=>errors.push(e)});
  media.restoreCameraStreams=()=>{};media.publishViewHeights=()=>{};media.publishShareProfile=()=>{};
  media.applyEncoding=async()=>{};media.peers=[{id:'host',slot:0},{id:'guest',slot:1}];
  const ep=media.createEndpoint('guest',1);
  const channel={label:'room-chat',readyState:'open',bufferedAmount:0,send:s=>controls.push(JSON.parse(s).control)};
  media.installChat(ep,channel);
  const connected=()=>{pc.connectionState='connected';pc.iceConnectionState='completed';pc.signalingState='stable';pc.onconnectionstatechange();};
  const lost=state=>{pc.connectionState=state;pc.iceConnectionState=state;pc.onconnectionstatechange();pc.oniceconnectionstatechange();};
  const pings=()=>controls.filter(e=>e.kind==='route-ping');
  const pong=()=>channel.onmessage({data:JSON.stringify({control:{kind:'route-pong',nonce:pings().at(-1).nonce}})});
  const tick=ms=>t.mock.timers.tick(ms);
  t.after(()=>{media.close();assert.deepEqual(errors,[]);});
  return {media,ep,pc,channel,events,requests,signals,configurations,connected,lost,pings,pong,tick};
}

test('one bounded network watch detects a media path that fails 13 seconds after an interface hint',async t=>{
  const f=fixture(t);f.connected();
  f.media.checkRoute(f.ep);f.pong();
  for(let n=0;n<3;n++){
    f.tick(4000);f.pong();
    f.media.checkRoute(f.ep); // A stream of duplicate VPN notifications.
  }
  assert.equal(f.pings().length,4);assert.equal(f.signals.length,0);
  // The actual rebind happens after 13 sec. Chromium's state remains stale
  // but fresh data-channel pongs and incoming RTP no longer arrive.
  f.tick(1000);f.tick(3000);assert.equal(f.pings().length,5);
  f.tick(3499);assert.equal(f.signals.length,0);
  f.tick(1);await f.ep.queue;
  assert.equal(f.signals.length,1);assert.equal(f.signals[0].data.type,'offer');
  assert.equal(f.requests.length,0,'a long-lived call does not treat its age as duration of the outage');
  assert(f.events.some(e=>e.phase==='probe-missed'));
  assert.equal(f.events.filter(e=>e.phase==='network-hint').length,1);
});

test('healthy VPN interface storm keeps the existing generation and has a hard observation bound',async t=>{
  const f=fixture(t);f.connected();f.media.checkRoute(f.ep);f.pong();
  for(let n=1;n<9;n++){
    f.tick(4000);f.pong();f.media.checkRoute(f.ep);
  }
  f.tick(4000);await f.ep.queue;
  assert.equal(f.pings().length,9);assert.equal(f.signals.length,0);
  assert.equal(f.ep.routeWatchTimer,null);assert.equal(f.events.filter(e=>e.phase==='observe-end').length,1);
  assert.equal(f.events.filter(e=>e.phase==='network-hint').length,1);
  assert.equal(f.requests.length,0);
  f.media.checkRoute(f.ep);assert.equal(f.pings().length,10,'next distinct network change can begin a fresh watch');
});

test('a busy SCTP channel or a delayed pong cannot destroy healthy progressing media',async t=>{
  const f=fixture(t);f.connected();
  f.channel.bufferedAmount=100000;f.media.checkRoute(f.ep);
  assert.equal(f.pings().length,0);assert(f.events.some(e=>e.phase==='probe-busy'));
  f.media.recordRouteProgress(f.ep,{pairId:'opaque-fixture',received:10,framesDecoded:1,pair:{bytesReceived:10,responsesReceived:2}});
  f.channel.bufferedAmount=0;f.tick(4000);assert.equal(f.pings().length,1);
  f.tick(2000);
  f.media.recordRouteProgress(f.ep,{pairId:'opaque-fixture',received:20,framesDecoded:2,pair:{bytesReceived:20,responsesReceived:2}});
  f.tick(1500);await f.ep.queue;assert.equal(f.signals.length,0);assert.equal(f.ep.recovery,false);
  assert(f.events.some(e=>e.phase==='media-progress'));
  assert(f.events.some(e=>e.phase==='probe-missed'));
});

test('a confirmed failed ICE event replaces the later disconnected timer without starting duplicate negotiations',async t=>{
  const f=fixture(t);f.connected();f.lost('disconnected');f.tick(1000);
  f.lost('failed');const due=f.ep.restartDueAt;
  f.pc.onconnectionstatechange();f.pc.oniceconnectionstatechange();assert.equal(f.ep.restartDueAt,due);
  f.tick(299);assert.equal(f.signals.length,0);
  f.tick(1);await f.ep.queue;
  assert.equal(f.signals.length,1);assert.deepEqual(f.requests,[{peerId:'guest',reason:'ice-failed'}]);
  assert.equal(f.events.filter(e=>e.phase==='ice-failed').length,1);
});

test('an established disconnected call first tries the ordinary route, then accelerates confirmed failure',async t=>{
  const f=fixture(t);f.connected();f.tick(30000);
  f.lost('disconnected');f.tick(2500);await f.ep.queue;
  assert.equal(f.requests.length,0);assert.equal(f.signals.length,1);
  const ordinaryDeadline=f.ep.restartDueAt;
  f.tick(1000);f.lost('failed');assert(f.ep.restartDueAt<ordinaryDeadline);
  f.tick(300);await f.ep.queue;assert.equal(f.signals.length,1,'minimum spacing remains even for urgent recovery');
  f.tick(200);await f.ep.queue;
  assert.equal(f.signals.length,2);assert.equal(f.requests.length,1);assert.equal(f.signals.at(-1).data.mediaRelay,true);
});

test('an established transient loss uses the outage budget instead of the age of the call',async t=>{
  const f=fixture(t);f.connected();f.tick(30000);f.lost('disconnected');
  f.tick(2500);await f.ep.queue;assert.equal(f.requests.length,0);
  // The first direct offer was answered, but no candidate has become usable.
  f.pc.signalingState='stable';f.tick(6000);await f.ep.queue;
  assert.equal(f.requests.length,1);assert.equal(f.requests[0].reason,'timeout');
  assert(f.signals.at(-1).data.mediaRelay);
});

test('rapid hints while ICE provider is pending cannot append an offer storm',async t=>{
  let resolve;
  const f=fixture(t,{refresh:()=>new Promise(r=>{resolve=r;})});f.connected();f.lost('disconnected');
  f.tick(2500);await Promise.resolve();await Promise.resolve();
  assert(f.ep.restartWork);assert.equal(typeof resolve,'function');
  const queued=f.ep.queue;
  for(let i=0;i<100;i++){f.media.routeChanged(f.ep);f.media.checkRoute(f.ep);f.media.maybeRestart(f.ep);}
  assert.equal(f.ep.queue,queued);
  resolve([stun]);await f.ep.queue;
  assert.equal(f.signals.length,1);assert.equal(f.ep.restartCount,1);
  f.tick(100);assert.equal(f.signals.length,1);
});

test('a recovered route invalidates an asynchronous fallback operation before it reconfigures ICE',async t=>{
  let resolve;
  const f=fixture(t,{request:()=>new Promise(r=>{resolve=r;})});f.connected();f.lost('failed');f.tick(300);
  for(let i=0;i<6;i++)await Promise.resolve();
  assert.equal(typeof resolve,'function');assert(f.ep.restartWork);
  f.connected();assert(f.ep.recovery,'native connected alone must not abort recovery');
  assert.equal(f.pings().length,1);f.pong(); // fresh matching peer response
  const epoch=f.ep.recoveryEpoch;
  resolve([relay]);await f.ep.queue;
  assert.equal(f.ep.recovery,false);assert.equal(f.ep.recoveryEpoch,epoch);
  assert(!f.ep.linkRelayActive);assert.equal(f.configurations.length,0);assert.equal(f.signals.length,0);
  assert(f.events.some(e=>e.phase==='restored'));
  assert(!f.events.some(e=>e.phase==='bridge-ready'));
});

test('connected DTLS during ICE checking does not complete recovery or cancel the pending attempt',async t=>{
  const f=fixture(t);f.connected();f.lost('disconnected');f.tick(2500);await f.ep.queue;
  assert(f.ep.recovery);const epoch=f.ep.recoveryEpoch,deadline=f.ep.restartDueAt;
  f.pc.signalingState='stable';f.pc.connectionState='connected';f.pc.iceConnectionState='checking';
  f.pc.onconnectionstatechange();f.pc.oniceconnectionstatechange();
  assert.equal(f.media.routeHealth(f.ep),'checking');assert(f.ep.recovery);
  assert.equal(f.ep.recoveryEpoch,epoch);assert.equal(f.ep.restartDueAt,deadline);
  f.media.checkRoute(f.ep);assert.equal(f.pings().length,1);f.pong();
  assert(f.ep.recovery,'fresh pong during checking is not a completed ICE route');
  assert.equal(f.ep.recoveryEpoch,epoch);
  f.pc.iceConnectionState='completed';f.pc.oniceconnectionstatechange();
  assert.equal(f.ep.recovery,false,'stable nominated transport plus fresh response is sufficient');
  assert.equal(f.ep.outageAt,undefined);
});

test('late statistics from before outage or a different selected pair cannot finish recovery',async t=>{
  const f=fixture(t);f.connected();
  const sample=(pairId,received,framesDecoded)=>f.media.recordRouteProgress(f.ep,{pairId,received,framesDecoded,pair:{bytesReceived:received,responsesReceived:2}});
  sample('old',1000,30);
  f.tick(1000);f.lost('disconnected');f.tick(2500);await f.ep.queue;
  f.connected();assert(f.ep.recovery);
  sample('old',1100,31);assert(f.ep.recovery,'interval beginning before the outage is too old');
  f.tick(100);sample('new',1250,32);assert(f.ep.recovery,'aggregate RTP delta during selected-pair change is ambiguous');
  f.tick(100);sample('new',1600,38);
  assert.equal(f.ep.recovery,false);assert.equal(f.ep.outageAt,undefined);
  assert.equal(f.events.filter(e=>e.phase==='restored').length,1);
});

test('a transient disconnect before the retry starts clears its outage budget only on proof',async t=>{
  const f=fixture(t);f.connected();f.lost('disconnected');const firstOutage=f.ep.outageAt;
  f.tick(300);f.connected();assert.equal(f.ep.recovery,false);assert.equal(f.ep.outageAt,firstOutage);
  assert.equal(f.pings().length,1);f.pong();
  assert.equal(f.ep.outageAt,undefined);assert.equal(f.ep.disconnectedTimer,null);
  f.tick(4000);f.lost('disconnected');assert(f.ep.outageAt>firstOutage);
  assert.equal(f.signals.length,0);
});

test('an expired watch whose timer callback was delayed does not swallow a distinct new hint',async t=>{
  const f=fixture(t);f.connected();f.media.checkRoute(f.ep);f.pong();
  const oldTimer=f.ep.routeWatchTimer;
  // Model sleep/renderer load: time advances, but JavaScript timers have not
  // fired. The late notification must not merely extend a past hard limit.
  t.mock.timers.setTime(Date.now()+37000);
  f.media.checkRoute(f.ep);
  assert.notEqual(f.ep.routeWatchTimer,oldTimer);assert.equal(f.ep.routeWatchLimit,Date.now()+36000);
  assert.equal(f.events.filter(e=>e.phase==='observe-end').length,1);
  assert.equal(f.events.filter(e=>e.phase==='network-hint').length,2);
  assert.equal(f.pings().length,2);f.pong();
  f.tick(4000);f.pong();assert.equal(f.pings().length,3,'expired callback was retired, not duplicated');
  assert.equal(f.signals.length,0);
});

test('room exit stops post-change observation and emits no delayed recovery events',async t=>{
  const f=fixture(t);f.connected();f.media.checkRoute(f.ep);assert.equal(f.pings().length,1);
  f.media.close();const count=f.events.length;f.tick(60000);await f.ep.queue;
  assert.equal(f.events.length,count);assert.equal(f.signals.length,0);assert.equal(f.pings().length,1);
});

const rtp=(generation,n,{id='pair',audioId='voice',videoId='screen',audio=n*100,video=n*100,frames=n*3,received=n*300}={})=>({id,generation,received,
  media:new Map([[audioId,{mid:'3',kind:'audio',bytes:audio,frames:0}],[videoId,{mid:'4',kind:'video',bytes:video,frames}]])});

test('media recovery binds fresh per-role counters to the selected pair and negotiated generation; new SSRC totals are not proof',()=>{
  const evidence=new RouteRecoveryEvidence();
  evidence.observe(rtp('old',1),true,false,1000);evidence.observe(rtp('old',2),true,false,3000);
  const expected=evidence.expected(3000);assert.deepEqual([...expected],['3:audio','4:video']);
  // Pair ID reused by a new ICE generation. New RTP IDs and lifetime totals
  // must first establish a baseline, even if the old counters were large.
  evidence.observe(rtp('new',800,{audioId:'voice-new',videoId:'video-new'}),true,true,5000);
  assert(!evidence.confirms(expected,4000,5000,true));
  evidence.observe(rtp('new',801,{audioId:'voice-new',videoId:'video-new',frames:2400}),true,true,7000);
  assert(!evidence.confirms(expected,4000,7000,true),'voice and received video bytes do not prove a decoded frame');
  evidence.observe(rtp('new',802,{audioId:'voice-new',videoId:'video-new'}),true,true,9000);
  assert(evidence.confirms(expected,4000,9000,true));
  // A changed pair or expired transport evidence cannot keep old proof alive.
  evidence.observe(rtp('new',803,{id:'different',audioId:'voice-new',videoId:'video-new'}),true,true,10000);
  assert(!evidence.confirms(expected,4000,10000,true));
  assert(!evidence.confirms(expected,4000,20000,true));
});

test('negotiated generation is local and remote ICE fragments; SDP without valid fragments cannot prove media',()=>{
  const pc={localDescription:{sdp:'v=0\r\na=ice-ufrag:fixture1\r\na=ice-pwd:unused\r\n'},remoteDescription:{sdp:'v=0\r\na=ice-ufrag:fixture2\r\n'}};
  assert.equal(mediaIceGeneration(pc),'fixture1\0fixture2');
  pc.remoteDescription.sdp='v=0\r\na=ice-ufrag:\r\n';assert.equal(mediaIceGeneration(pc),null);
  assert.equal(directUpgradeSnapshot(new Map(),()=>true,'gen'),null);
});

test('idle or initial recovery retains transport-only compatibility when browser has no usable RTP snapshot',async t=>{
  const f=fixture(t);f.connected();f.lost('disconnected');f.tick(2500);await f.ep.queue;f.connected();
  assert.equal(f.ep.recoveryExpected.size,0);
  const sample=n=>f.media.recordRouteProgress(f.ep,{pairId:'opaque-current',generation:null,mediaSnapshot:null,received:0,framesDecoded:0,pair:{bytesReceived:n,responsesReceived:n}});
  f.tick(1000);sample(10);f.tick(1000);sample(20);
  assert(!f.ep.recovery,'actual same-pair transport proof is sufficient for a call without prior active RTP');
});

test('active media cannot be declared restored by a pong or relay nomination until fresh expected lanes actually progress',async t=>{
  const f=fixture(t);f.connected();f.media.peers[1].sharing=true;
  const generation=value=>{
    f.pc.localDescription={sdp:`v=0\r\na=ice-ufrag:${value}Left\r\n`};f.pc.remoteDescription={sdp:`v=0\r\na=ice-ufrag:${value}Right\r\n`};
    return mediaIceGeneration(f.pc);
  };
  const sample=(gen,n,extra={},relay=false)=>{
    const snapshot=rtp(gen,n,extra);
    f.media.recordRouteProgress(f.ep,{pairId:snapshot.id,generation:gen,mediaSnapshot:snapshot,received:n*200,framesDecoded:n*3,
      pair:{bytesReceived:snapshot.received,responsesReceived:n},linkRelaySelected:relay,bilateralRelay:relay});
  };
  const old=generation('before');sample(old,1);f.tick(2000);sample(old,2);
  f.ep.returningFromDirect=true;f.lost('disconnected');assert.deepEqual([...f.ep.recoveryExpected],['3:audio','4:video']);
  f.tick(2500);await f.ep.queue;f.connected();f.pong();assert(f.ep.recovery);
  const next=generation('after');f.tick(1000);sample(next,100,{},true);
  f.tick(1200);sample(next,101,{frames:300},true);
  assert(f.ep.recovery,'relay with advancing RTP but frozen video is not all media restored');
  const deadline=f.ep.mediaWaitUntil;assert(Number.isFinite(deadline));
  f.media.routeProof(f.ep,Date.now());assert.equal(f.ep.mediaWaitUntil,deadline,'transport proof cannot renew settling deadline');
  f.tick(1200);sample(next,102,{},true);
  assert(!f.ep.recovery);assert.equal(f.ep.returningFromDirect,false);assert.equal(f.ep.recoveryExpected,null);
});

test('muting or stopping an explicitly expected lane during recovery revokes just that expectation',async t=>{
  const f=fixture(t);f.connected();f.media.peers[1].sharing=true;
  f.pc.localDescription={sdp:'v=0\r\na=ice-ufrag:fixtureLeft\r\n'};
  f.pc.remoteDescription={sdp:'v=0\r\na=ice-ufrag:fixtureRight\r\n'};const gen=mediaIceGeneration(f.pc);
  const sample=(n,extra)=>f.media.recordRouteProgress(f.ep,{pairId:'pair',generation:gen,mediaSnapshot:rtp(gen,n,extra),received:n*200,framesDecoded:n*3,pair:{bytesReceived:n*300}});
  sample(1);f.tick(2000);sample(2);f.lost('disconnected');assert.equal(f.ep.recoveryExpected.size,2);
  f.tick(200);f.connected();f.pong();assert(f.ep.outageAt!==undefined);
  f.media.peers[1].sharing=false;f.tick(1000);sample(3,{video:200,frames:6});f.tick(1000);sample(4,{video:200,frames:6});
  assert.equal(f.ep.outageAt,undefined,'continuing voice suffices after the screen source explicitly stops');
});

test('a partially recovered route keeps live voice instead of restarting repeatedly for a static screen; later frames really restore it',async t=>{
  const f=fixture(t);f.connected();f.media.peers[1].sharing=true;
  const generation=value=>{
    f.pc.localDescription={sdp:`v=0\r\na=ice-ufrag:${value}Left\r\n`};f.pc.remoteDescription={sdp:`v=0\r\na=ice-ufrag:${value}Right\r\n`};return mediaIceGeneration(f.pc);
  };
  const sample=(gen,n,extra)=>f.media.recordRouteProgress(f.ep,{pairId:'pair',generation:gen,mediaSnapshot:rtp(gen,n,extra),received:n*200,framesDecoded:n*3,pair:{bytesReceived:n*300,responsesReceived:n}});
  const prior=generation('before');sample(prior,1);f.tick(2000);sample(prior,2);
  f.lost('disconnected');f.tick(2500);await f.ep.queue;f.connected();f.pong();
  const current=generation('after');f.tick(1000);sample(current,100,{video:200,frames:6});
  for(let n=101;n<=108;n++){f.tick(2000);sample(current,n,{video:200,frames:6});await f.ep.queue;}
  assert(f.ep.mediaPartial&&f.ep.recovery);assert.equal(f.signals.length,1,'no ICE offer storm while voice is continuously delivered');
  assert(!f.events.some(event=>event.phase==='restored'));assert.equal(f.events.filter(event=>event.phase==='media-recovery-partial').length,1);
  assert.equal(f.ep.disconnectedTimer,null);
  f.tick(2000);sample(current,109,{video:300,frames:8});
  assert(!f.ep.recovery&&!f.ep.mediaPartial);assert(f.events.some(event=>event.phase==='restored'));
});
