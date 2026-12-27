'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {AssistanceConsent}=require('../src/assistance/consent.cjs');

const handles=['session','owner','ownerDevice','peer','peerDevice','route','receiver','target','document'];
const idle={phase:'idle',input:false};
function fixture(kind='tab'){
  const c={kind,role:'owner',authenticated:true,trusted:true,sharing:true,focused:true,peerFocused:true,sensitive:false,system:false};
  for(const name of handles)c[name]=Symbol();
  const consent=new AssistanceConsent(()=>c);
  const request=()=>consent.requestLocal(c.target,c.document,c.route);
  const reply=(id,accept=true)=>consent.replyFromPeer(c.route,id,accept);
  return {c,consent,request,reply};
}

test('Only the local owner can begin, then the selected peer and owner must both confirm once',()=>{
  for(const kind of ['window','tab']){
    const {consent,c,request,reply}=fixture(kind);
    assert.deepEqual(consent.state(),idle);
    assert.equal(reply('unknown'),false);
    assert.equal(consent.requestLocal(Symbol(),c.document,c.route),null);
    assert.equal(consent.requestLocal(c.target,Symbol(),c.route),null);
    assert.equal(consent.requestLocal(c.target,c.document,Symbol()),null);
    const id=request();
    assert.ok(id);
    assert.deepEqual(consent.state(),{phase:'awaiting-peer',input:false});
    assert.equal(request(),null);
    assert.equal(consent.confirmLocal(id),false);
    assert.equal(consent.replyFromPeer(Symbol(),id,true),false);
    for(const bad of [1,'true',null,{accept:true}])assert.equal(reply(id,bad),false);
    assert.ok(reply(id));
    assert.deepEqual(consent.state(),{phase:'awaiting-owner',input:false});
    assert.equal(reply(id),false);
    assert.equal(consent.confirmLocal('another'),false);
    assert.ok(consent.confirmLocal(id));
    assert.equal(consent.confirmLocal(id),false);
    assert.deepEqual(consent.state(),{phase:'agreed',input:false});
    assert.deepEqual(Object.keys(consent),[]);
  }
});

test('Local stop and remote decline or withdrawal are final, including after a new invitation',()=>{
  const {consent,request,reply}=fixture();
  const first=request();
  assert.ok(reply(first,false));
  assert.deepEqual(consent.state(),idle);
  const second=request();
  assert.notEqual(first,second);
  assert.equal(reply(first),false);
  assert.ok(reply(second));
  consent.stop();consent.stop();
  assert.equal(consent.confirmLocal(second),false);
  const third=request();
  assert.ok(reply(third));
  assert.equal(consent.confirmLocal(second),false);
  assert.ok(consent.confirmLocal(third));
  assert.equal(reply(second,false),false);
  assert.ok(reply(third,false));
  assert.deepEqual(consent.state(),idle);
});

test('Every identity, document or safety change irrevocably cancels each phase',()=>{
  const changes={role:'guest',kind:'window',authenticated:false,trusted:false,sharing:false,
    focused:false,peerFocused:false,sensitive:true,system:true};
  for(const name of handles)changes[name]=Symbol();
  for(const [name,value] of Object.entries(changes)){
    for(let step=0;step<3;step++){
      const {consent,c,request,reply}=fixture();
      const id=request(),original=c[name];
      if(step>0)assert.ok(reply(id));
      if(step>1)assert.ok(consent.confirmLocal(id));
      c[name]=value;
      if(step===0)assert.equal(consent.replyFromPeer(c.route,id,true),false,name);
      if(step===1)assert.equal(consent.confirmLocal(id),false,name);
      assert.deepEqual(consent.state(),idle,name);
      c[name]=original;
      assert.deepEqual(consent.state(),idle,name);
      assert.equal(reply(id),false,name);
    }
  }
});

test('Unknown safety, system targets and extra data fail closed without leaking content',()=>{
  const bad=[{kind:'desktop'},{kind:'dialog'},{system:true},{role:'guest'},{trusted:1},{authenticated:false},
    {focused:false},{peerFocused:false},{sharing:false},{sensitive:null},{target:'text'},{document:Symbol('content')},
    {receiver:[Symbol(),Symbol()]},{url:'private'},{text:'private'}];
  for(const patch of bad){
    const {consent,c,request}=fixture();
    Object.assign(c,patch);
    assert.equal(request(),null);
    assert.deepEqual(consent.state(),idle);
  }
  for(const name of Object.keys(fixture().c)){
    const {c,request}=fixture();
    delete c[name];
    assert.equal(request(),null,name);
  }
  const {c,request}=fixture();
  c.peerDevice=c.ownerDevice;
  assert.equal(request(),null);
  const broken=new AssistanceConsent(()=>{throw Error('private');});
  assert.equal(broken.requestLocal(Symbol(),Symbol(),Symbol()),null);
  assert.deepEqual(broken.state(),idle);
});
