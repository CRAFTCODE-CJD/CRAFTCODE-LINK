import test from 'node:test';
import assert from 'node:assert/strict';
import {DirectPathCheck,directCheckDescription,directCheckPacket,directCheckServers,directPairVerified} from '../src/renderer/media-relay-route.mjs';
import {RoomMedia} from '../src/renderer/peer.mjs';
import {NetworkJournal,journalLines} from '../src/renderer/network-journal.mjs';
import {peerStunServers} from '../src/renderer/peer-ice.mjs';

const nonce='a'.repeat(32),kind='direct-route-check-v1';
const candidate='a=candidate:10 1 udp 2122260223 192.0.2.10 50010 typ host';
const stun={urls:['stun:demo.invalid:3478','turn:demo.invalid:3478'],username:'temporary',credential:'fixture'};
const sdp=(type='offer',items=[candidate])=>['v=0','o=- 123 2 IN IP4 127.0.0.1','s=-','t=0 0','a=group:BUNDLE 0',
  'a=extmap-allow-mixed','a=msid-semantic: WMS','m=application 50010 UDP/DTLS/SCTP webrtc-datachannel','c=IN IP4 192.0.2.10',
  ...items,'a=ice-ufrag:demo','a=ice-pwd:sampleSampleSampleSample','a=ice-options:trickle','a=fingerprint:sha-256 '+Array(32).fill('00').join(':'),
  `a=setup:${type==='offer'?'actpass':'active'}`,'a=mid:0','a=sctp-port:5000','a=max-message-size:262144'].join('\r\n')+'\r\n';

function stats({candidateType='host',protocol='udp',nominated=true,bytesSent=40,bytesReceived=30,address='192.0.2.10'}={}){
  return new Map([['transport',{type:'transport',selectedCandidatePairId:'pair'}],['pair',{state:'succeeded',nominated,localCandidateId:'local',remoteCandidateId:'remote',bytesSent,bytesReceived}],
    ['local',{candidateType,protocol,address}],['remote',{candidateType:'srflx',protocol:'udp',address:'192.0.2.11'}]]);
}
const packet=(op,extra={})=>({kind,op,...(op==='hint'?{}:{nonce}),...extra});

test('direct check derives only previously configured exact STUN URLs, no relay or credentials',()=>{
  assert.deepEqual(directCheckServers([stun,{urls:['stun:demo.invalid:3478','stun:other.invalid:3478','stuns:[2001:db8::1]:5349','stun:demo.invalid?credential=fixture']},null]),
    [{urls:'stun:demo.invalid:3478'},{urls:'stun:other.invalid:3478'},{urls:'stuns:[2001:db8::1]:5349'}]);
  assert.deepEqual(directCheckServers([{urls:'turn:127.0.0.1:45678?transport=tcp',credential:'secret'}]),[]);
  assert.deepEqual(peerStunServers({publicStun:false,proxyOnly:false}),[]);
  assert.deepEqual(peerStunServers({publicStun:true,proxyOnly:true}),[]);
  assert.deepEqual(peerStunServers({publicStun:true,proxyOnly:false}),[{urls:'stun:stun.cloudflare.com:3478'}]);
});
test('probe SDP permits a single narrow SCTP lane and bounded direct UDP candidates only',()=>{
  const raw=sdp('offer',[`${candidate} generation 0 network-id 2 network-cost 10`,candidate.replace('192.0.2.10','198.18.0.1'),
    candidate.replace('typ host','typ relay'),candidate.replace(' udp ',' tcp '),candidate.replace('192.0.2.10','127.0.0.1'),
    candidate.replace('192.0.2.10','169.254.1.1'),candidate.replace('192.0.2.10','224.0.0.1'),candidate.replace('192.0.2.10','0.0.0.0')]);
  const clean=directCheckDescription(raw,'offer');assert(clean);assert.match(clean,/m=application 9 /);assert.match(clean,/c=IN IP4 0\.0\.0\.0/);
  assert.equal(clean.match(/a=candidate:/g)?.length,1);assert(!/network-id|network-cost|198\.18\.0\.1|typ relay| tcp /.test(clean));
  assert.equal(directCheckDescription(clean,'offer',{remote:true}),clean);
  assert.equal(directCheckDescription(raw,'offer',{remote:true}),null);
  assert.equal(directCheckDescription(clean+'m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n','offer',{remote:true}),null);
  assert.equal(directCheckDescription(clean+'a=ice-lite\r\n','offer',{remote:true}),null);
  assert.equal(directCheckDescription(clean.replace(candidate,candidate.replace('typ host','typ relay')),'offer',{remote:true}),null);
  assert.equal(directCheckDescription(clean.replace('a=setup:actpass','a=setup:active'),'offer',{remote:true}),null);
  assert.equal(directCheckDescription(sdp('offer',[]),'offer'),null);
});
test('probe packet schema rejects unsolicited media, extension data, missing fields and uncanonical input',()=>{
  const canonical=directCheckDescription(sdp(),'offer');
  assert(directCheckPacket(packet('hint')));assert(directCheckPacket(packet('begin')));assert(directCheckPacket(packet('offer',{sdp:canonical})));
  for(const p of [null,[],packet('constructor'),packet('begin',{nonce:'short'}),packet('hint',{credential:'no'}),packet('offer',{sdp:sdp()}),
    packet('offer',{sdp:canonical,mediaRelay:true}),packet('ready',{url:'stun:other.invalid'}),packet('done',{sdp:canonical}),packet('offer',{sdp:'x'.repeat(20000)})])assert.equal(directCheckPacket(p),false);
});
test('proof requires actual nominated successful direct UDP pair and bidirectional bytes',()=>{
  assert(directPairVerified(stats()));
  for(const overrides of [{candidateType:'relay'},{protocol:'tcp'},{nominated:false},{bytesSent:0},{bytesReceived:0},{address:'198.18.0.2'}])assert(!directPairVerified(stats(overrides)));
  assert(!directPairVerified(new Map()));
});

function pairFixture(t,{healthy=true,hostReply=true}={}){
  let now=100;const results={host:[],guest:[]},packets=[],pcs=[],channels=[],options=[];
  let host,guest;
  const connect=()=>{
    const h=pcs.find(pc=>pc.role==='host'),g=pcs.find(pc=>pc.role==='guest');
    if(!h||!g||!h.channel)return;
    const make=()=>({label:h.channel.label,readyState:'open',close(){this.closed=true;},send(data){queueMicrotask(()=>this.peer.onmessage?.({data}));}});
    const channel=make();channels.push(channel);channel.peer=h.channel;h.channel.peer=channel;
    g.ondatachannel({channel});g.connectionState=h.connectionState='connected';queueMicrotask(()=>h.channel.onopen?.());
  };
  const factory=role=>config=>{
    options.push(config);const pc={role,connectionState:'new',iceGatheringState:'complete',closed:false,
      createDataChannel(label){const channel={label,readyState:'open',close(){this.closed=true;},send(data){queueMicrotask(()=>this.peer.onmessage?.({data}));}};
        channels.push(channel);this.channel=channel;return channel;},
      createOffer:async()=>({type:'offer',sdp:sdp()}),createAnswer:async()=>({type:'answer',sdp:sdp('answer')}),
      async setLocalDescription(desc){this.localDescription=desc;},async setRemoteDescription(desc){this.remoteDescription=desc;if(role==='host'&&desc.type==='answer')connect();},
      getStats:async()=>stats(),close(){this.closed=true;this.connectionState='closed';}};
    pcs.push(pc);return pc;
  };
  const optionsFor=role=>({host:role==='host',nonce:()=>nonce,now:()=>now,timeoutMs:100,cooldownMs:120000,current:()=>healthy,
    servers:()=>[stun],factory:factory(role),onResult:result=>results[role].push(result),send:p=>{
      packets.push({role,p});if(role==='host'&&hostReply||role==='guest')queueMicrotask(()=>(role==='host'?guest:host).receive(p));return true;
    }});
  host=new DirectPathCheck(optionsFor('host'));guest=new DirectPathCheck(optionsFor('guest'));
  t.after(()=>{host.close();guest.close();});
  return {host,guest,pcs,channels,results,packets,options,setHealthy:v=>{healthy=v;},advance:value=>{now+=value;}};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('data-only probe performs bounded bidirectional exchange, verifies both peers and releases all resources',async t=>{
  const f=pairFixture(t);
  assert(f.guest.trigger());await flush();await flush();
  assert.deepEqual(f.results,{host:['start','verified'],guest:['start','verified']});
  assert.deepEqual(f.packets.map(({p})=>p.op),['hint','begin','ready','offer','answer','done']);
  assert.equal(f.pcs.length,2);assert(f.pcs.every(pc=>pc.closed));assert(f.channels.every(c=>c.closed));
  assert(f.options.every(config=>config.iceTransportPolicy==='all'&&config.iceServers.length===1&&config.iceServers[0].urls==='stun:demo.invalid:3478'));
  assert(!f.host.job&&!f.guest.job);assert(!f.host.trigger());assert(!f.guest.trigger());
  assert(!f.guest.receive(packet('begin')));assert(!f.host.receive(packet('ready')));
});
test('legacy/nonresponsive guest results in one bounded attempt and zero new PeerConnections',async t=>{
  const f=pairFixture(t,{hostReply:false});assert(f.host.trigger());assert(!f.host.trigger());
  assert(!f.host.receive(packet('ready',{nonce:'b'.repeat(32)})));
  await new Promise(resolve=>setTimeout(resolve,130));
  assert.deepEqual(f.results.host,['start','unconfirmed']);assert.equal(f.pcs.length,0);assert(!f.host.trigger());
  f.advance(120001);assert(f.host.trigger());f.host.close();assert(!f.host.job);
  assert(!f.host.receive(packet('ready')));assert.equal(f.pcs.length,0);
});
test('revoking route scope during negotiation closes probe and suppresses late signaling or success',async t=>{
  const f=pairFixture(t);
  assert(f.host.trigger());await Promise.resolve(); // begin reached guest; ready still queued
  f.setHealthy(false);f.host.cancel();f.guest.cancel();await flush();
  assert(!f.host.job&&!f.guest.job);assert.equal(f.pcs.length,0);
  assert.deepEqual(f.results.host,['start']);assert.deepEqual(f.results.guest,['start']);
  assert(!f.host.trigger());assert(!f.guest.trigger());
});
test('route-check timeline contains only phase and participant slot, never private session data',()=>{
  const journal=new NetworkJournal({clock:()=>100,wall:()=>0});
  journal.add({phase:'direct-check-start',slot:1,address:'192.0.2.10',credential:'fixture'});
  journal.add({phase:'direct-check-verified',slot:1,sdp:sdp(),nonce});
  const report=JSON.stringify(journal.snapshot())+'\n'+journalLines(journal.snapshot()).join('\n');
  assert.match(report,/Прямой маршрут подтверждён проверкой данных/);assert(!/192\.0\.2\.10|fixture|ice-pwd|aaaaaa/.test(report));
});
test('RoomMedia initiates checkpoint only on selected healthy LINK relay; no own PC restart/configuration/track change',async t=>{
  const sent=[],events=[],calls=[];
  let allowed=false;
  const pc={connectionState:'connected',iceConnectionState:'completed',signalingState:'stable',createDataChannel(){return {label:'room-chat',readyState:'open',bufferedAmount:0,send:body=>sent.push(JSON.parse(body).control)};},
    close(){this.signalingState='closed';},setConfiguration(){calls.push('configuration');},getConfiguration:()=>({iceServers:[stun]}),getStats:async()=>new Map(),getTransceivers:()=>[]};
  const media=new RoomMedia({session:{role:'host',selfId:'host',hostId:'host',direct:true,usePeerIce:true,iceServers:[stun]},
    requestLinkRelay:async()=>[],files:{attach(){},close(){}},sendSignal:()=>calls.push('signal'),peerFactory:()=>pc,
    directCheckPolicy:()=>allowed?[stun]:null,
    directCheckFactory:()=>{calls.push('probe-factory');throw Error('should wait for handshake');},onRouteEvent:e=>events.push(e)});
  t.after(()=>media.close());
  const ep=media.createEndpoint('guest',1,true);media.peers=[{id:'host',slot:0},{id:'guest',slot:1}];
  const voice={kind:'audio'};media.tracks.set('0:voice',voice);
  media.checkRoute(ep);assert(!sent.some(p=>p?.kind===kind));
  // Select an active bridge only through the endpoint's verified stats state.
  clearTimeout(ep.routeWatchTimer);ep.routeWatchTimer=null;ep.linkRelayActive=true;ep.bridgeSelected=true;
  media.checkRoute(ep);assert(!sent.some(p=>p?.kind===kind));
  clearTimeout(ep.routeWatchTimer);ep.routeWatchTimer=null;allowed=true;
  media.checkRoute(ep);assert(sent.some(p=>p?.kind===kind&&p.op==='begin'));assert(ep.directCheck.job);
  assert.deepEqual(calls,[]);assert.equal(media.tracks.get('0:voice'),voice);assert.equal(pc.signalingState,'stable');
  const pending=sent.find(p=>p?.kind===kind&&p.op==='begin');allowed=false;
  assert(!ep.directCheck.receive(packet('ready',{nonce:pending.nonce})));assert(!ep.directCheck.job);assert(!media.activeDirectCheck);
  media.close();assert(!ep.directCheck.job);assert(!media.activeDirectCheck);
});
