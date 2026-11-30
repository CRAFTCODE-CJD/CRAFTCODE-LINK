'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {MediaKeys}=require('../src/direct/media-keys.cjs');

test('only current admitted wire exchanges an independent ephemeral key; remote request does not start a media lane',async()=>{
  const wireId='00000000-0000-4000-8000-000000000001';
  const make=role=>({role,wire:Object.assign(new EventEmitter(),{wireId}),link:{socket:{}}});
  const host=make('host'),guest=make('guest');host.link.wire=host.wire;guest.link.wire=guest.wire;
  let allowed=true;
  const resolve=scope=>(link,id)=>allowed&&link===scope.link&&id===scope.wire.wireId?scope:null;
  const a=new MediaKeys({resolve:resolve(host)}),b=new MediaKeys({resolve:resolve(guest)});
  let replies=0;
  host.link.send=message=>{replies++;b.receive(guest.link,message);return true;};
  guest.link.send=message=>{a.receive(host.link,message);return true;};
  a.receive({}, {kind:'media-key',wire:wireId,op:'request'});assert.equal(replies,0);
  a.receive(host.link,{kind:'media-key',wire:'00000000-0000-4000-8000-000000000002',op:'request'});assert.equal(replies,0);
  const options={valid:()=>allowed,signal:new AbortController().signal};
  const guestKey=await b.get(guest,options),hostKey=await a.get(host,options);
  assert(Buffer.isBuffer(guestKey));assert.equal(guestKey.length,32);assert.deepEqual(guestKey,hostKey);
  assert(!guestKey.equals(Buffer.alloc(32)));assert.equal(replies,1);
  b.receive(guest.link,{kind:'media-key',wire:wireId,op:'key',key:'ff'.repeat(32)});
  assert.deepEqual(await b.get(guest,options),guestKey);
  allowed=false;assert.equal(await a.get(host,options),null);assert.equal(await b.get(guest,options),null);
  guest.wire.emit('close');host.wire.emit('close');assert(guestKey.equals(Buffer.alloc(32)));assert(hostKey.equals(Buffer.alloc(32)));
});

test('revoking the local room while waiting for a key cancels immediately',async()=>{
  const wire=Object.assign(new EventEmitter(),{wireId:'00000000-0000-4000-8000-000000000003'});
  const link={wire,socket:{},send:()=>true};const keys=new MediaKeys({resolve:()=>null});
  const controller=new AbortController();
  const pending=keys.get({role:'guest',wire,link},{signal:controller.signal,valid:()=>true});
  controller.abort();assert.equal(await pending,null);wire.emit('close');
});
