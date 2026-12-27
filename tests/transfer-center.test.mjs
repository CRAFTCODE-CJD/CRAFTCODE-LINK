import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mergeTransfers,remainingSeconds,formatRemaining,actionRequest,transferCategory} from '../src/renderer/transfer-center-model.mjs';
const require=createRequire(import.meta.url),{transferStatus,transferAction}=require('../src/direct/transfer-status.cjs');
const profile={id:'a'.repeat(64),device:'b'.repeat(64)},id='00000000-0000-4000-8000-000000000001';
function item(scope,extra={}){return {scope,id,name:'document.bin',size:1024,done:256,rate:128,status:'receiving',direction:'in',time:1,actions:['cancel'],...extra};}

test('manager separates overlapping IDs across transports, bounds rows and keeps actual active operations visible',()=>{
  const direct=[...Array.from({length:300},(_,i)=>item('dm',{id:'offer-'+i,contact:profile.id,status:'offered',time:100+i})),item('lan',{room:id})];
  const rows=mergeTransfers(direct,[item('room',{time:2,actions:['pause','cancel']})]);
  assert.equal(rows.length,240);assert.equal(rows[0].scope,'room');assert.equal(rows[1].scope,'lan');
  assert.equal(transferCategory('queued'),'pending');assert.equal(transferCategory('saved'),'complete');assert.equal(transferCategory('failed'),'failed');
  assert.equal(remainingSeconds(rows[0]),6);assert.equal(formatRemaining(6),'0:06');assert.equal(formatRemaining(3661),'1:01:01');
  assert.equal(remainingSeconds({...rows[0],status:'paused'}),null);assert.equal(remainingSeconds({...rows[0],rate:0}),null);
  assert.equal(actionRequest(rows[0],'pause',profile),null,'room uses its own live controller');
  assert.equal(actionRequest(rows[1],'resume',profile),null,'LAN cannot resume');
  assert.deepEqual(actionRequest(rows[1],'cancel',profile),{op:'transfer-action',profileId:profile.id,profileDevice:profile.device,scope:'lan',room:id,id,action:'cancel'});
});

test('active transfers and revocable LAN shares survive both 240-row limits',async()=>{
  const personal=Array.from({length:260},(_,i)=>item('dm',{id:'offer-'+i,contact:profile.id,status:'offered',time:100+i,actions:['download','withdraw']}));
  const shared=item('lan',{room:id,direction:'out',time:1,status:'sent',actions:['withdraw']});
  const incoming=item('lan',{room:id,id:'other',actions:['withdraw','cancel']});
  const calls=[],scope={profileId:profile.id,profileDevice:profile.device};
  const service={me:profile,chats:{files:{transferSnapshot:()=>personal}},
    game:{files:{transferSnapshot:()=>[shared,incoming],command:request=>calls.push(request)}}};
  const backend=transferStatus(service,{op:'transfer-status',...scope});
  assert.equal(backend.length,240);
  assert.deepEqual(backend[0].actions,['cancel']);
  assert.deepEqual(backend[1].actions,['withdraw']);
  assert.deepEqual(backend[2].actions,['download']);
  const rows=mergeTransfers(backend,[item('room',{time:500})]);
  assert.equal(rows.length,240);
  assert.deepEqual(rows.slice(0,3).map(row=>row.scope),['room','lan','lan']);
  const request=actionRequest(rows[2],'withdraw',profile);
  assert.deepEqual(request,{op:'transfer-action',...scope,scope:'lan',room:id,id,action:'withdraw'});
  await assert.rejects(transferAction(service,{...request,id:'other'}));
  await assert.rejects(transferAction(service,{...request,room:'stale'}));
  await assert.rejects(transferAction(service,{...request,profileDevice:'stale'}));
  await transferAction(service,request);
  assert.deepEqual(calls,[{op:'game-file',profileId:profile.id,room:id,messageId:id,action:'withdraw'}]);
});

test('status is metadata-only, action dispatch is scoped to current profile/device and current supported operation',async()=>{
  const calls=[],scope={profileId:profile.id,profileDevice:profile.device},record=item('dm',{contact:'c'.repeat(64),actions:['download'],status:'offered',path:'not-for-renderer',sha:'private'});
  let visible=true;
  const service={me:profile,chats:{files:{transferSnapshot:()=>visible?[record]:[],command:a=>{calls.push(a);return true;}}}};
  const status=()=>transferStatus(service,{op:'transfer-status',...scope});
  const request={op:'transfer-action',...scope,scope:'dm',id,contact:record.contact,action:'download'};
  assert.equal(status().length,1);assert(!('path' in status()[0]));assert(!('sha' in status()[0]));
  assert.equal(calls.length,0);await assert.rejects(transferAction(service,{...request,action:'resume'}));
  await assert.rejects(transferAction(service,{...request,profileDevice:'wrong'}));await assert.rejects(transferAction(service,{...request,contact:'wrong'}));
  await assert.rejects(transferAction(service,{...request,path:'anything'}));
  assert.equal(await transferAction(service,request),true);assert.deepEqual(calls,[{op:'chat-attachment',profileId:profile.id,id:record.contact,messageId:id,action:'download'}]);
  visible=false;await assert.rejects(transferAction(service,request));assert.deepEqual(status(),[]);
  service.strict=true;assert.throws(status);assert.equal(calls.length,1);
});
