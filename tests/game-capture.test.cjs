'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {GameCapture}=require('../src/game-capture.cjs');

function setup(){
  const owner={window:55,process:22,thread:44,started:'134180035109452818'};
  const selection={together:true,token:'a',id:'window:55:0',owner};
  const frame={send:(...event)=>events.push(event)};
  const options={op:'start',token:'a',width:2560,height:1440};
  const released=[],sent=[],imports=[],events=[],calls=[];
  let current=true,committed=false,deliver;
  const native={
    start(...args){deliver=args.pop();calls.push(args);return 1;},
    stop(){calls.push('stop');},
    resize(w,h){calls.push([w,h]);return 1;},
    release(id){released.push(id);},
  };
  const textures={
    importSharedTexture(params){
      const imported={...params,release(){this.done=true;}};
      imports.push(imported);return imported;
    },
    async sendSharedTexture(params,token){sent.push({params,token});},
  };
  const capture=new GameCapture({textures,inspect:async()=>owner,load:()=>native,
    authorized:(s,f,pending)=>current&&s===selection&&f===frame&&pending!==committed,
    commit(s){assert.equal(s,selection);committed=true;}});
  return {capture,frame,selection,owner,options,calls,released,imports,sent,events,native,textures,
    deliver:(id)=>deliver(id,2560,1440,Buffer.alloc(8)),callback:()=>deliver,
    start:()=>capture.start(options,selection,frame),expired:()=>{current=false;},
    op:(op,extra)=>capture.command({op,token:'a',...extra})};
}

test('capture binds to verified window and host consent, never a renderer supplied HWND',async()=>{
  for(const deny of [f=>f.selection.together=false,f=>f.options.token='b',f=>f.options.width=100,
    f=>f.selection.owner={...f.owner,started:'456'},f=>f.expired(),f=>f.capture.load=()=>{throw Error();}]){
    const f=setup();deny(f);assert.equal(await f.start(),false);assert.equal(f.calls.length,0);
  }
  const f=setup(),pending=f.start();f.expired();
  assert.equal(await pending,false);assert.equal(f.calls.length,0);
  const a=setup();a.options.window=667;
  assert.equal(await a.start(),true);
  assert.deepEqual(a.calls[0],[55,22,44,134180035109452818n,2560,1440]);
  assert.equal(await a.start(),false);
  assert.equal(a.op('ready'),false);
  assert.equal(a.op('stop',{token:'old'}),false);
  assert.equal(a.op('stop'),true);
});

test('release to D3D only after all Electron readers, even on stop and late delivery',async()=>{
  const f=setup();await f.start();
  await f.deliver(10);
  assert.equal(f.imports[0].done,true);
  assert.equal(f.sent[0].params.frame,f.frame);
  assert.equal(f.sent[0].token,'a');
  assert.equal(f.imports[0].textureInfo.pixelFormat,'nv12');
  assert.equal(f.op('ready'),true);
  assert.equal(f.op('ready'),false);
  assert.equal(f.op('resize',{width:1920,height:1440}),false);
  assert.equal(f.op('resize',{width:1920,height:1080}),true);
  assert.deepEqual(f.calls.at(-1),[1920,1080]);
  f.expired();
  await f.deliver(11);await f.deliver(12);
  assert.deepEqual(f.released,[11,12]);
  assert.deepEqual(f.events,[['craftlink:wgc-ended','a']]);
  assert.equal(f.calls.at(-1),'stop');
  f.imports[0].allReferencesReleased();
  assert.deepEqual(f.released,[11,12,10]);
});

test('busy renderer drops frames without growing a queue; old callback cannot stop a new session',async()=>{
  const f=setup();await f.start();
  const old=f.callback(),resume=[];
  f.textures.sendSharedTexture=()=>new Promise(resolve=>resume.push(resolve));
  const pending=[f.deliver(1),f.deliver(2)];
  await f.deliver(3);
  assert.deepEqual(f.released,[3]);assert.equal(f.imports.length,2);
  f.op('stop');await f.start();
  await old(0,0);await old(4,1,1,Buffer.alloc(8));
  assert.deepEqual(f.released,[3,4]);assert.ok(f.capture.active);
  for(const resolve of resume)resolve();
  await Promise.all(pending);f.op('stop');
  for(const item of f.imports){assert.ok(item.done);item.allReferencesReleased();}
  assert.deepEqual(f.released,[3,4,1,2]);
});

test('driver or importer failure before ready never consumes the input or audio grant',async()=>{
  const f=setup();f.native.start=()=>0;
  assert.equal(await f.start(),false);assert.equal(f.capture.active,null);
  for(const kind of ['importSharedTexture','sendSharedTexture','source-closed']){
    const a=setup();await a.start();a.textures[kind]=()=>{throw Error('device lost');};
    await a.deliver(kind==='source-closed'?0:5);
    assert.equal(a.capture.active,null);assert.equal(a.op('ready'),false);
    assert.equal(a.events.length,1);
    if(kind==='sendSharedTexture'){
      assert.ok(a.imports[0].done);assert.deepEqual(a.released,[]);
      a.imports[0].allReferencesReleased();
    }
    assert.deepEqual(a.released,kind==='source-closed'?[]:[5]);
  }
});

test('use compositor time between frames, reject stale samples and reclaim tickets',async()=>{
  const f=setup();await f.start();
  try{
    const cb=f.callback(),nt=Buffer.alloc(8);
    await cb(1,1920,1080,nt,100000000);
    await cb(2,1920,1080,nt,100016667);
    await cb(3,1920,1080,nt,100016667);
    const [a,b]=f.imports.map(v=>v.textureInfo.timestamp);
    assert.equal(b-a,16667);
    assert.deepEqual(f.released,[3]);
  }finally{f.op('stop');}
});

test('native scaling tracks a single player, restores the requested ceiling for multiple viewers',async()=>{
  const {gameSize}=await import('../src/renderer/game-capture.mjs');
  const sizes=[];
  const profile=gameSize(1440,async size=>{sizes.push(size);return true;});
  assert.equal(await profile.adapt(1,1080,0),true);
  assert.equal(await profile.adapt(1,1080,0),true);
  assert.equal(await profile.adapt(1,900,720),true);
  assert.equal(await profile.adapt(2,720,720),false);
  assert.equal(await profile.adapt(1,540,0),true);
  await profile.resize({height:1080});
  assert.equal(await profile.adapt(1,0,0),true);
  assert.equal(await profile.adapt(1,432,0),false);
  assert.deepEqual(sizes.map(({width,height})=>[width,height]),[[1920,1080],[1280,720],[2560,1440],[960,540],[1920,1080]]);
  assert.equal(await gameSize(1440,async()=>false).adapt(1,720,0),false);
});

test('OS refusal consumes the selection without starting a second backend',async()=>{
  for(const code of [0x80070005,0x800704ec,0x800704c7,0x80004004]){
    const f=setup();let denied=false;
    f.capture.deny=selection=>{assert.equal(selection,f.selection);denied=true;};
    await f.start();await f.callback()(0,code);
    assert.equal(denied,true);
    assert.equal(f.capture.active,null);
  }
});

test('transient WGC startup error retries once and never follows a new window owner',async()=>{
  for(const phase of ['ready','changed','closed','expired']){
    const f=setup();await f.start();
    const old=f.callback();
    await old(0,0x80070057);
    assert.deepEqual(f.calls.slice(1),['stop']);
    if(phase==='changed')f.capture.inspect=async()=>({...f.owner,started:'3'});
    if(phase==='expired')f.expired();
    if(phase==='closed')f.op('stop');
    await new Promise(resolve=>setTimeout(resolve,370));
    if(phase!=='ready'){assert.ok(f.calls.length>=2&&f.calls.slice(1).every(call=>call==='stop'));assert.equal(f.capture.active,null);continue;}
    assert.deepEqual(f.calls[2],f.calls[0]);
    await old(0,0x80070057);assert.ok(f.capture.active);
    await f.callback()(0,0x80070057);
    assert.equal(f.capture.active,null);
    assert.equal(f.events.length,1);
  }
});
