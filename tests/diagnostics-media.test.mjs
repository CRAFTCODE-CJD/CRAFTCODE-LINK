import test from 'node:test';
import assert from 'node:assert/strict';
import {diagnosticMediaSample} from '../src/renderer/diagnostic-media.mjs';
import {validMedia} from '../src/diagnostic-reports/contract.cjs';
import {randomUUID} from 'node:crypto';

const now=Date.now(),secret='fixture-private-data';
const lane=(direction,mid,height=1440)=>({
  direction,mid:String(mid),height,width:2560,codec:'h264',fps:59.78,mbps:13.12,fractionLost:.013,recent:{lossPct:.6},
  workMs:2.1,bufferMs:120,encoder:secret,pipeline:{captureFps:60,encodedFps:59.5,sentFps:58.3,sendQueueMs:6,decodedFps:57,droppedFrames:3}
});
const snapshot=(data={})=>({
  state:'connected',candidateType:'srflx',protocol:'udp',sampledAt:new Date(now).toISOString(),
  rttMs:35,incomingMbps:14.5,outgoingMbps:13.8,available:32000000,attempts:1,
  video:[lane('in',4),lane('out',1)],audio:[{mid:'0',concealedPct:0,jitterMs:1.9,bufferMs:30},{mid:'2',concealedPct:8.9,bufferMs:488.1}],
  audioTx:[{role:'system',bitrate:100000}],iceErrors:[secret],servers:[secret],remoteSdp:secret,...data
});
function active(){
  return {
    session:{role:'host',selfId:'self',hostId:'self'},selectedPeerId:'friend',sharing:true,shareStarted:now-10,
    peers:[{id:'self',slot:0,sharing:true},{id:'friend',slot:1,sharing:true,name:secret},{id:secret,slot:2}],
    stats:new Map([['friend',snapshot()],[secret,snapshot({candidateType:'relay',relayProtocol:'tls',rttMs:50,
      video:[lane('out',1,720),lane('out',4,180)],audio:[{mid:'6',concealedPct:1.7,jitterMs:11}]})]]),
    connectionStates:new Map(),
    protectedSound:{track:{readyState:'live',label:secret},timing:{peakQueueMs:29,nativePeakQueueMs:30,underruns:681,droppedMs:631}}
  };
}
const checked=(state,playback,direct)=>{
  const sample=diagnosticMediaSample(state,playback,now,direct);
  assert(!JSON.stringify(sample).includes(secret));
  assert(validMedia({ticket:randomUUID(),sample}));
  return sample;
};
test('mixed direct and TURN links record aggregate network, audio queues, selected view and lowest local send',()=>{
  const state=active();
  const s=checked(state,{slot:1,fps:56.2});
  assert.equal(s.role,'host');assert.equal(s.peers,2);assert.equal(s.connected,2);assert.equal(s.sampled,2);
  assert.equal(s.route,'mixed');assert.equal(s.transport,'mixed');assert.equal(s.rttMs,50);
  assert.equal(s.upKbps,27600);assert.equal(s.downKbps,29000);assert.equal(s.availableKbps,64000);
  assert.deepEqual(s.voice,{jitterMs:11,bufferMs:30,concealedPermille:17,txKbps:null});
  assert.deepEqual(s.system,{jitterMs:null,bufferMs:488,concealedPermille:89,txKbps:200});
  assert.deepEqual(s.queue,{peakMs:29,nativePeakMs:30,underruns:681,droppedMs:631});
  assert.deepEqual(s.inbound,{codec:'H264',width:2560,height:1440,fps:60,kbps:13120,workMs:2,lossPermille:6,
    bufferMs:120,decodedFps:57,dropped:3,shownFps:56});
  assert.deepEqual(s.outbound,{codec:'H264',width:2560,height:720,fps:60,kbps:13120,workMs:2,lossPermille:13,
    captureFps:60,encodedFps:60,sentFps:58,sendQueueMs:6,limit:null});
  assert.equal(state.stats.get(secret).video[0].height,720);
});
test('guest uses current host hop for forwarded stream, ignores disconnected endpoints, stale and previous share',()=>{
  const state=active();
  state.session={role:'guest',selfId:secret,hostId:'self'};
  state.stats.set('self',snapshot({candidateType:'relay',linkRelayState:'active',video:[lane('in',4,1080),lane('out',7)]}));
  let s=checked(state,{slot:2,fps:60});
  assert.equal(s.route,'link');assert.equal(s.peers,1);assert.equal(s.outbound.height,1440);
  assert.equal(s.inbound.height,1080);assert.equal(s.inbound.shownFps,null);
  state.shareStarted=now+1;state.protectedSound.track.readyState='ended';
  s=checked(state);assert.equal(s.outbound,null);assert.equal(s.queue,null);
  state.connectionStates.set('self','disconnected');
  s=checked(state);assert(s.recovering);assert.equal(s.connected,0);assert.equal(s.inbound,null);assert.equal(s.rttMs,null);
  state.connectionStates.set('self','connected');
  state.stats.get('self').sampledAt=new Date(now-9000).toISOString();
  s=checked(state);assert.equal(s.connected,1);assert.equal(s.sampled,0);assert.equal(s.route,'unknown');assert.equal(s.inbound,null);
  state.session=null;assert.equal(diagnosticMediaSample(state),null);
});
test('untrusted metadata, bogus values and arbitrary codec/driver/transport names cannot enter the report',()=>{
  const state=active();
  state.stats.delete(secret);
  const a=state.stats.get('friend');
  Object.assign(a,{candidateType:secret,protocol:secret,rttMs:Infinity,available:-45,incomingMbps:NaN,outgoingMbps:secret});
  Object.assign(a.video[0],{codec:secret,fps:-2,width:1e10,mbps:NaN});
  a.video[1].reason=secret;
  const s=checked(state);
  assert.equal(s.route,'unknown');assert.equal(s.transport,'unknown');assert.equal(s.rttMs,null);
  assert.equal(s.upKbps,null);assert.equal(s.downKbps,null);assert.equal(s.availableKbps,null);
  assert.equal(s.inbound.codec,null);assert.equal(s.inbound.width,16384);assert.equal(s.inbound.fps,null);
  assert.equal(s.outbound.limit,null);
  assert(!validMedia({ticket:randomUUID(),sample:{...s,outbound:{...s.outbound,codec:secret}}}));
});

test('guest uses separate game video without reclassifying the voice route, bitrate or round-trip time',()=>{
  const state=active();
  state.session={role:'guest',selfId:secret,hostId:'self'};
  state.stats.set('self',snapshot({candidateType:'relay',relayProtocol:'tls',video:[lane('in',4,180)]}));
  const playback={slot:1,fps:55};
  const regular=checked(state,playback);
  assert.equal(regular.inbound.height,180);
  const direct={...lane('in',0,1440),candidateType:'host',rttMs:1,peer:secret,remoteSdp:secret};
  const game=checked(state,playback,direct);
  assert.equal(game.inbound.height,1440);assert.equal(game.inbound.shownFps,55);
  assert.equal(game.route,'turn');assert.equal(game.transport,'tls');assert.equal(game.rttMs,35);
  assert.deepEqual({...game,inbound:null},{...regular,inbound:null});
  assert.equal(checked(state,playback,null).inbound,null);
  assert.equal(checked(state,playback,lane('out',0)).inbound,null);
  assert.equal(checked(state,playback).inbound.height,180);
  state.stats.clear();
  const onlyGame=checked(state,playback,direct);
  assert.equal(onlyGame.inbound.height,1440);assert.equal(onlyGame.route,'unknown');assert.equal(onlyGame.rttMs,null);
  state.selectedPeerId=state.session.hostId;
  assert.equal(checked(state,playback,direct).inbound,null);
  assert.equal(checked(active(),playback,null).inbound.height,1440);
});

test('direct sender reports the game instead of an obsolete room hop and never exports private fields',()=>{
  const state=active();
  state.session={role:'guest',selfId:secret,hostId:'self'};
  state.stats.set('self',snapshot({video:[lane('out',7,180)]}));
  const read=direct=>{
    const sample=diagnosticMediaSample(state,null,now,undefined,direct);
    assert(!JSON.stringify(sample).includes(secret));
    assert(validMedia({ticket:randomUUID(),sample}));
    return sample.outbound;
  };
  const send=lane('out',0,1440);
  assert.equal(read(undefined).height,180);
  assert.equal(read(null),null);
  assert.equal(read(send).height,1440);
  assert.equal(read(send).sendQueueMs,6);
  state.sharing=false;assert.equal(read(send),null);
});

test('direct game reports keep route and bitrate with the selected video only and reject extra data',()=>{
  const state=active();
  state.session={role:'guest',selfId:secret,hostId:'self'};
  state.stats.set('self',snapshot({candidateType:'relay',relayProtocol:'tls',video:[lane('in',4,180)]}));
  const details={route:'direct',transport:'udp',rttMs:4.7,availableKbps:9600.1,targetKbps:5700,ip:secret};
  const v=direction=>({...lane(direction,0),gamePath:details});
  const sample=diagnosticMediaSample(state,null,now,v('in'),v('out'));
  const check=sample=>validMedia({ticket:randomUUID(),sample});
  assert(check(sample));assert(!JSON.stringify(sample).includes(secret));
  assert.equal(sample.route,'turn');assert.equal(sample.rttMs,35);
  const path={route:'direct',transport:'udp',rttMs:5};
  assert.deepEqual(sample.inbound.gamePath,path);
  assert.deepEqual(sample.outbound.gamePath,{...path,availableKbps:9600,targetKbps:5700});
  const amend=(key,extra)=>check({...sample,[key]:{...sample[key],gamePath:{...sample[key].gamePath,...extra}}});
  for(const field of [{ip:secret},{rttMs:NaN},{rttMs:60001},{rttMs:-1},{transport:secret},{route:secret}]){
    for(const key of ['inbound','outbound'])assert.equal(amend(key,field),false);
  }
  assert(!amend('inbound',{targetKbps:1}));
  assert(!amend('outbound',{targetKbps:1000001}));
  assert(!amend('outbound',{availableKbps:10000001}));
  const regular=checked(active());
  assert(!('gamePath' in regular.inbound)&&!('gamePath' in regular.outbound));
});

test('direct game telemetry never guesses the selected pair or includes ICE addresses and tokens',async()=>{
  const {gamePath,selectedGamePair,gamePathText}=await import('../src/renderer/game-path.mjs');
  const pair={type:'candidate-pair',state:'succeeded',id:'selected',currentRoundTripTime:.065,
    localCandidateId:'local',remoteCandidateId:'remote',availableOutgoingBitrate:7800720};
  const report=new Map([['old',{...pair,id:'old',currentRoundTripTime:.123}],
    ['local',{type:'local-candidate',candidateType:'host',protocol:'udp',address:secret}],
    ['remote',{type:'remote-candidate',candidateType:'srflx',address:secret}],['selected',pair]]);
  const read=()=>gamePath(report,selectedGamePair(report),{targetBitrate:3500100});
  assert.equal(read(),undefined);
  report.set('ice',{type:'transport',selectedCandidatePairId:'selected'});
  assert.deepEqual(read(),{route:'direct',transport:'udp',rttMs:65,availableKbps:7801,targetKbps:3500});
  assert.match(gamePathText(read(),false),/Соединение игры · Напрямую · UDP · RTT 65 мс/);
  assert.match(gamePathText(read(),true),/Game connection · Direct · UDP · RTT 65 ms/);
  report.get('remote').candidateType='relay';
  assert.equal(read().route,'turn');
  report.get('local').candidateType='relay';report.get('local').relayProtocol='tls';
  assert.equal(read().transport,'tls');
  report.get('local').relayProtocol=secret;pair.currentRoundTripTime=null;
  assert.equal(read().transport,'unknown');assert.equal(read().rttMs,null);
  assert(!gamePathText(read(),false).includes('RTT'));
  assert(!gamePathText({...read(),transport:secret,route:secret},true).includes(secret));
  report.set('extra',{type:'transport',selectedCandidatePairId:'old'});
  assert.equal(read(),undefined);
  report.delete('extra');pair.state='failed';assert.equal(read(),undefined);
});
