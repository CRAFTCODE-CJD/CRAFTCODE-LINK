import test from 'node:test';
import assert from 'node:assert/strict';
import {peerIceServices} from '../src/renderer/peer-ice.mjs';

const turn={urls:'turn:relay.example.invalid:3478?transport=tcp',username:'temporary',credential:'one-session-secret'};
const defaults={usePeerIce:true,publicStun:true,owner:'demo-profile'};
test('automatic ICE combines authenticated TURN, STUN and user relay without overwriting user credentials',async()=>{
  let calls=0;
  const result=await peerIceServices({...defaults,customRelay:turn,request:async opts=>{
    calls++;assert.deepEqual(opts,{op:'relay-ice',owner:'demo-profile'});
    return [{...turn,credential:'other'}, {...turn,urls:['turn:other.invalid:3478?transport=udp','turns:other.invalid:443?transport=tcp']}];
  }});
  assert.equal(calls,1);assert.equal(result.length,4);assert.deepEqual(result[1],turn);
  assert(result.every(s=>typeof s.urls==='string'));
});
test('LAN, no owner, strict proxy and stale sessions do not contact automatic TURN',async()=>{
  for(const option of [{usePeerIce:false},{owner:null},{proxyOnly:true},{current:()=>false}]){
    let calls=0;await peerIceServices({...defaults,...option,request:()=>{calls++;return [turn];}});assert.equal(calls,0);
  }
});
test('TURN service failure and timeout retain direct ICE and custom relay',async()=>{
  for(const request of [()=>{throw Error('unavailable');},()=>Promise.reject(Error('offline')),()=>new Promise(()=>{})]){
    const result=await peerIceServices({...defaults,customRelay:turn,request,timeoutMs:15});
    assert.equal(result.length,2);assert.deepEqual(result[1],turn);
  }
});
test('cancel or profile change discards credentials arriving after the session',async()=>{
  let resolve,current=true;
  const pending=peerIceServices({...defaults,current:()=>current,request:()=>new Promise(r=>{resolve=r;})});
  await Promise.resolve();current=false;resolve([turn]);assert.deepEqual(await pending,[]);
});
test('automatic ICE rejects malformed service data and only accepts validated TURN URLs',async()=>{
  for(const offered of [{iceServers:[turn]},Array(9).fill(turn),[null,{...turn,urls:'https://example.invalid/'},{...turn,username:[]},{...turn,urls:'turns:relay.invalid?transport=udp'}]]){
    const result=await peerIceServices({...defaults,request:async()=>offered});assert.equal(result.length,1);
  }
});
