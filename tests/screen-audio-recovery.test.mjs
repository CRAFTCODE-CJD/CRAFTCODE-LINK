import test from 'node:test';
import assert from 'node:assert/strict';
import {ScreenAudioRecovery} from '../src/renderer/screen-audio-recovery.mjs';
import {audioContinuity} from '../src/renderer/link-quality.mjs';

function fixture(){
  let now=0;
  const track={kind:'audio',readyState:'live',enabled:true,muted:false};
  const ep={pc:{getTransceivers:()=>[{mid:'0',receiver:{track:{}}},{mid:'8',receiver:{track}}]}};
  const calls=[],updates=[],setting={volume:87,muted:false,active:true};
  const mixer={deafened:false,roomVolume:95,getSetting:()=>setting,
    screenPlaybackStalled:()=>true,restartScreenAudio:async (peer,item)=>{calls.push([peer,item]);return true;}};
  const media={isHost:false,session:{selfId:'self',hostId:'host'},endpoints:new Map([['host',ep]]),
    watchBuffer:{selected:'friend',preferences:new Map(),recoverSound:(peer,item)=>updates.push([peer,item])},
    peers:[{id:'friend',slot:2,sharing:true}],videoSource:()=>'screen',getTrack:()=>track};
  const c=new ScreenAudioRecovery({mixer,now:()=>now});
  const select=()=>c.select({media,peerId:'friend',slot:2,track});
  const sample=(row={},stats={})=>{
    now+=2000;
    return c.observe(media,{peerId:'host',sampledAt:now,state:'connected',audio:[{mid:'8',
      receivedBytes:9700,receivedSamples:96000,emittedSamples:96000,intervalSeconds:2,
      concealedPct:0,acceleratedPct:0,lostPackets:0,discardedPackets:0,...row}],...stats});
  };
  select();return {c,calls,updates,mixer,track,media,sample,select,setting};
}
test('only consecutive fresh intervals with incoming system bytes can start local repair',async()=>{
  for(const sample of [f=>f.sample({receivedBytes:0}),f=>f.sample({intervalSeconds:null}),
      f=>f.sample({intervalSeconds:11}),f=>f.sample({mid:'0'}),f=>f.sample({},{state:'disconnected'})]){
    const f=fixture();f.sample();sample(f);f.sample();assert.equal(f.calls.length,0);
    assert(await f.sample());assert.deepEqual(f.calls,[['friend',f.track]]);
    assert.deepEqual(f.updates,f.calls);
  }
  const f=fixture();f.sample();f.sample({},{sampledAt:2000});f.sample({},{peerId:'elsewhere'});
  assert.equal(f.calls.length,0);assert(await f.sample());
});
test('true silence, disabled output and an unselected or replaced track do not request repair',async()=>{
  for(const change of [f=>f.mixer.screenPlaybackStalled=()=>false,
    f=>f.track.muted=true,f=>f.track.enabled=false,f=>f.track.readyState='ended',
    f=>f.mixer.deafened=true,f=>f.mixer.roomVolume=0,f=>f.setting.muted=true,
    f=>f.setting.active=false,f=>f.setting.volume=0,f=>f.media.closed=true,
    f=>f.media.peers[0].sharing=false,f=>f.media.peers[0].slot=5,
    f=>f.media.session.selfId='friend',f=>f.media.watchBuffer.selected='other',
    f=>f.media.watchBuffer.interactive='friend',f=>f.media.screenSubscriptions={audioOnly:true},
    f=>f.media.videoSource=()=>'camera',f=>f.media.getTrack=()=>({...f.track}),
    f=>f.media.endpoints.clear(),f=>f.c.select(null)]){
    const f=fixture();change(f);
    for(let i=0;i<15;i++)await f.sample({totalAudioEnergy:0});
    assert.equal(f.calls.length,0,String(change));
  }
});
test('no autoplay loop on persistent failure, and a manual restart remains available',async()=>{
  const f=fixture();
  f.mixer.restartScreenAudio=async()=>{f.calls.push('attempt');return false;};
  for(let i=0;i<35;i++)await f.sample();
  assert.equal(f.calls.length,2);assert.equal(f.updates.length,0);
  assert.equal(await f.c.restart(),false);assert.equal(f.calls.length,3);
  assert(!f.c.busy);
});
test('sustained rough audio with acceleration is retried once, never chasing network loss or manual buffering',async()=>{
  const rough={bufferMs:430,acceleratedPct:4,concealedPct:7};
  for(const gap of [{lostPackets:2},{discardedPackets:1},{bufferMs:42},{acceleratedPct:.4},{concealedPct:null},null]){
    const f=fixture();f.mixer.screenPlaybackStalled=()=>false;
    if(!gap){f.media.watchBuffer.preferences.set('friend',1000);f.select();}
    for(let i=0;i<20;i++)await f.sample({...rough,...gap});
    assert.equal(f.calls.length,0);
  }
  const f=fixture();f.mixer.screenPlaybackStalled=()=>false;
  f.sample(rough);f.sample(rough);assert.equal(f.calls.length,0);assert(await f.sample(rough));
  for(let i=0;i<25;i++)await f.sample(rough);
  assert.equal(f.calls.length,1);
  for(let i=0;i<3;i++)await f.sample();
  for(let i=0;i<3;i++)await f.sample(rough);
  assert.equal(f.calls.length,2);
});
test('a late completion cannot align another screen or overwrite its busy status',async()=>{
  const f=fixture();let done,signal;
  f.mixer.restartScreenAudio=(_,__,scope)=>new Promise(resolve=>{done=resolve;signal=scope;});
  const first=f.c.restart();assert(f.c.busy);assert.equal(f.c.restart(),first);
  await Promise.resolve();
  f.c.select(null);assert(signal.aborted);f.select();done(true);
  assert.equal(await first,false);assert.equal(f.updates.length,0);assert.equal(f.c.busy,false);
});
test('fresh bytes without any decoded samples trigger a repair on the selected host route',async()=>{
  const f=fixture();f.mixer.screenPlaybackStalled=()=>false;
  f.media.isHost=true;f.media.endpoints.set('friend',f.media.endpoints.get('host'));
  let history=new Map();
  for(let i=0;i<3;i++){
    const report={mid:'8',ssrc:17,id:'stable',kind:'audio',type:'inbound-rtp',bytesReceived:i*12000+10,
      totalSamplesReceived:0,jitterBufferEmittedCount:0,timestamp:2000*i};
    const {samples,next}=audioContinuity([report],history,new Map());history=next;
    await f.sample(samples[0],{peerId:'friend'});
    assert.equal(f.calls.length,i===2?1:0);
  }
});

test('sparse silence packets and unreported acceleration do not retrigger recovery',async()=>{
  const f=fixture();f.mixer.screenPlaybackStalled=()=>false;
  for(let i=0;i<5;i++)await f.sample({receivedBytes:32,receivedSamples:0,emittedSamples:0});
  assert.equal(f.calls.length,0);
  const rough={bufferMs:430,acceleratedPct:4,concealedPct:7};
  for(let i=0;i<3;i++)await f.sample(rough);
  for(let i=0;i<20;i++)await f.sample({acceleratedPct:null});
  for(let i=0;i<4;i++)await f.sample(rough);
  assert.equal(f.calls.length,1);
});
