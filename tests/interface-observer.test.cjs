'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {InterfaceObserver}=require('../src/core/interface-observer.cjs');
const adapter=(address,netmask='255.255.255.0')=>[{family:'IPv4',address,netmask,internal:false}];
test('interface observer starts at room entry and reports only anonymous added/removed/changed counts',()=>{
  let state={ethernet:adapter('192.0.2.10')};const observer=new InterfaceObserver(()=>state);
  observer.start();
  state={...state,virtual:adapter('198.51.100.1','255.255.255.252')};
  assert.deepEqual(observer.poll(),{added:1,removed:0,changed:0});assert.equal(observer.poll(),null);
  state={virtual:state.virtual,ethernet:state.ethernet};assert.equal(observer.poll(),null);
  state={ethernet:adapter('192.0.2.11')};assert.deepEqual(observer.poll(),{added:0,removed:1,changed:1});
  observer.stop();state={newNetwork:adapter('203.0.113.1')};observer.start();assert.equal(observer.poll(),null);
});
test('interface enumeration errors do not invent a removal and an actual empty network is visible',()=>{
  let state={ethernet:adapter('192.0.2.10')},readable=true;
  const observer=new InterfaceObserver(()=>{if(!readable)throw Error('unavailable');return state;});
  observer.start();readable=false;assert.equal(observer.poll(),null);readable=true;assert.equal(observer.poll(),null);
  state={};assert.deepEqual(observer.poll(),{added:0,removed:1,changed:0});
  state={ethernet:adapter('192.0.2.10')};assert.deepEqual(observer.poll(),{added:1,removed:0,changed:0});
});

test('route-only changes are coalesced with the existing interface observation, without reading routes',()=>{
  let state={ethernet:adapter('192.0.2.10')};let starts=0,stops=0,hint;
  const routes={start(callback){starts++;hint=callback;},stop(){stops++;}};
  const observer=new InterfaceObserver(()=>state,routes);
  assert.equal(observer.poll(),null);
  observer.start();assert.equal(starts,1);assert.equal(observer.poll(),null);
  // Split-tunnel route-only changes can keep identical IP bindings.
  for(let i=0;i<1000;i++)hint();
  assert.deepEqual(observer.poll(),{added:0,removed:0,changed:0,reason:'route-table'});
  assert.equal(observer.poll(),null);
  state={...state,virtual:adapter('198.51.100.1')};hint();
  assert.deepEqual(observer.poll(),{added:1,removed:0,changed:0,reason:'route-table'});
  assert.equal(observer.poll(),null);
  const oldHint=hint;observer.stop();observer.stop();assert.equal(stops,1);
  oldHint();assert.equal(observer.poll(),null);
  observer.start();assert.equal(starts,2);oldHint();assert.equal(observer.poll(),null);
  hint();assert.equal(observer.poll().reason,'route-table');observer.stop();assert.equal(stops,2);
});

test('optional route observation failure preserves interface polling and independent route hints',()=>{
  let state={ethernet:adapter('192.0.2.10')},readable=true,hint;
  const observer=new InterfaceObserver(()=>{if(!readable)throw Error('unavailable');return state;},
    {start(callback){hint=callback;},stop(){throw Error('unavailable');}});
  observer.start();readable=false;hint();
  assert.deepEqual(observer.poll(),{added:0,removed:0,changed:0,reason:'route-table'});
  assert.equal(observer.poll(),null);
  readable=true;state={};assert.deepEqual(observer.poll(),{added:0,removed:1,changed:0});
  observer.stop();
  const fallback=new InterfaceObserver(()=>state,{start(){throw Error('missing helper');},stop(){}});
  fallback.start();state={ethernet:adapter('203.0.113.1')};assert.deepEqual(fallback.poll(),{added:1,removed:0,changed:0});fallback.stop();
});
