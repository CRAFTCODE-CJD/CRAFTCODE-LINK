import test from 'node:test';
import assert from 'node:assert/strict';
import { freshFrameGate } from '../src/renderer/play-fresh-frame.mjs';

function fixture(){
  const callbacks=[],cancelled=[],ready=[];
  const track=Object.assign(new EventTarget(),{readyState:'live',muted:false,enabled:true});
  const stream=Object.assign(new EventTarget(),{getVideoTracks:()=>[track]});
  const doc=Object.assign(new EventTarget(),{hasFocus:()=>true,defaultView:new EventTarget()});
  const video=Object.assign(new EventTarget(),{
    ownerDocument:doc,srcObject:stream,videoWidth:2560,
    requestVideoFrameCallback:fn=>callbacks.push(fn)-1,
    cancelVideoFrameCallback:id=>cancelled.push(id)
  });
  let time=100;
  const gate=freshFrameGate(video,key=>ready.push(key),()=>time);
  // Keep even cancelled callbacks to simulate events already in the dispatch queue.
  const frame=(id,fields={})=>{
    time+=10;
    callbacks[id](time,{presentationTime:time-2,...fields});
  };
  return {gate,video,doc,stream,track,frame,ready,callbacks,cancelled,tick:ms=>{time+=ms;}};
}

test('waiting is idempotent and only a newly received and presented frame permits resumption',()=>{
  const {gate,frame,ready,callbacks,tick}=fixture();
  assert.equal(gate.wait('A'),true);
  assert.equal(gate.wait('A'),true);
  assert.equal(callbacks.length,1);
  assert.equal(gate.isReady('A'),false);
  frame(0,{presentationTime:100});
  frame(1,{receiveTime:95});
  frame(2,{presentationTime:NaN});
  frame(3,{presentationTime:150});
  tick(550);
  frame(4,{presentationTime:156});
  assert.deepEqual(ready,[]);
  frame(5,{receiveTime:670});
  assert.deepEqual(ready,['A']);
  assert.equal(gate.isReady('B'),false);
  assert.equal(gate.isReady('A'),true);
  assert.equal(gate.wait('A'),true);
  assert.equal(callbacks.length,6);
  tick(351);
  assert.equal(gate.isReady('A'),false);
  assert.equal(gate.wait('A'),true);
  frame(6);
  assert.deepEqual(ready,['A','A']);
});

test('a late callback cannot unlock another grant or survive clear, including handle zero',()=>{
  const {gate,frame,cancelled,ready}=fixture();
  gate.wait('A');
  gate.wait('B');
  frame(0);
  gate.clear();
  gate.clear();
  gate.wait('B');
  frame(1);
  assert.deepEqual(cancelled,[0,1]);
  assert.deepEqual(ready,[]);
  frame(2);
  assert.deepEqual(ready,['B']);
  gate.clear();
  assert.equal(gate.isReady('B'),false);
});

test('a stream that is still starting must supply a frame with a valid width',()=>{
  const {gate,video,frame,ready}=fixture();
  video.videoWidth=0;
  gate.wait('A');
  frame(0);
  assert.deepEqual(ready,[]);
  video.videoWidth=640;
  frame(1);
  assert.deepEqual(ready,['A']);
  video.videoWidth=0;
  assert.equal(gate.isReady('A'),false);
});

test('source or track replacement needs another frame even for the same key',()=>{
  const {gate,video,stream,track,frame,ready}=fixture();
  gate.wait('A');
  video.srcObject={getVideoTracks:stream.getVideoTracks};
  frame(0);
  assert.deepEqual(ready,[]);
  gate.wait('A');
  const replacement=Object.assign(new EventTarget(),{...track});
  video.srcObject.getVideoTracks=()=>[replacement];
  gate.wait('A');
  frame(1);
  assert.deepEqual(ready,[]);
  frame(2);
  assert.equal(gate.isReady('A'),true);
  video.srcObject=stream;
  assert.equal(gate.isReady('A'),false);
});

test('focus, visibility, playback and track health are checked before and after each wait',()=>{
  for(const invalidate of [
    ({doc})=>{doc.hasFocus=()=>false;},
    ({doc})=>{doc.hidden=true;},
    ({doc})=>{doc.visibilityState='hidden';},
    ({video})=>{video.hidden=true;},
    ({video})=>{video.paused=true;},
    ({video})=>{video.isConnected=false;},
    ({video})=>{video.srcObject=null;},
    ({track})=>{track.muted=true;},
    ({track})=>{track.enabled=false;},
    ({track})=>{track.readyState='ended';},
    ({stream,track})=>{stream.getVideoTracks=()=>[track,track];}
  ]){
    const f=fixture();
    f.gate.wait('A');
    invalidate(f);
    f.frame(0);
    assert.deepEqual(f.ready,[]);
    assert.equal(f.gate.wait('A'),false);
    const g=fixture();
    g.gate.wait('A');
    g.frame(0);
    invalidate(g);
    assert.equal(g.gate.isReady('A'),false);
  }
});

test('brief interruption invalidates the subscription even if focus or playback already returned',()=>{
  const {gate,doc,track,video,frame,ready,cancelled}=fixture();
  gate.wait('A');
  doc.defaultView.dispatchEvent(new Event('blur'));
  gate.wait('A');
  track.dispatchEvent(new Event('mute'));
  gate.wait('A');
  video.dispatchEvent(new Event('pause'));
  gate.wait('A');
  doc.dispatchEvent(new Event('visibilitychange'));
  for(let n=0;n<4;n++)frame(n);
  assert.deepEqual(ready,[]);
  assert.deepEqual(cancelled,[0,1,2,3]);
  gate.wait('A');
  frame(4);
  assert.deepEqual(ready,['A']);
});

test('missing or unavailable frame callbacks fail closed without interrupting manual recovery',()=>{
  const {gate,video}=fixture();
  assert.equal(gate.wait(''),false);
  video.requestVideoFrameCallback=undefined;
  assert.equal(gate.wait('A'),false);
  video.requestVideoFrameCallback=()=>{throw new Error('disposed');};
  assert.equal(gate.wait('A'),false);
  assert.equal(gate.isReady('A'),false);
});
