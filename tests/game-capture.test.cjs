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
    if(phase!=='ready'){assert.equal(f.calls.length,2);assert.equal(f.capture.active,null);continue;}
    assert.deepEqual(f.calls[2],f.calls[0]);
    await old(0,0x80070057);assert.ok(f.capture.active);
    await f.callback()(0,0x80070057);
    assert.equal(f.capture.active,null);
    assert.equal(f.events.length,1);
  }
});

test('direct play restores the full texture for a separate encoder and respects the selected quality',async()=>{
  const {gameSize}=await import('../src/renderer/game-capture.mjs');
  const actual=[];
  const profile=gameSize(1440,async size=>{actual.push(size.height);return true;});
  assert.equal(await profile.adapt(1,720,0),true);
  await profile.shared(true);
  assert.equal(await profile.adapt(1,540,0),false);
  assert.equal(profile.shared(true),null);
  await profile.resize({height:1080});
  await profile.shared(false);
  assert.deepEqual(actual,[720,1440,1080,540]);
});

test('native shutdown never blocks the event loop, and a new capture must wait for the previous worker',async()=>{
  const f=setup();
  let idle=false;
  f.native.idle=()=>idle;
  assert(await f.start());const old=f.callback();
  assert(f.op('stop'));assert.equal(f.capture.active,null);
  assert.equal(await f.capture.drained(0),false);
  const retry=f.start();
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(f.calls.length,2);
  await old(17,2560,1440,Buffer.alloc(8));
  assert.deepEqual(f.released,[17]);assert.equal(f.sent.length,0);
  idle=true;
  assert(await retry);assert.equal(f.calls.length,3);assert.equal(f.capture.retiring,null);
  assert(f.op('stop'));assert(await f.capture.drained(0));
});
test('revocation and unknown worker status block both restart and fallback',async()=>{
  const f=setup();let idle=false;
  f.native.idle=()=>idle;
  assert(await f.start());assert(f.op('stop'));
  const retry=f.start();f.expired();idle=true;
  assert.equal(await retry,false);assert.equal(f.calls.length,2);
  const a=setup();
  a.native.idle=()=>{throw Error('lost worker');};
  assert(await a.start());assert(a.op('stop'));
  assert.equal(await a.capture.drained(),false);
  assert.equal(await a.start(),false);
  assert.equal(a.calls.length,2);
});
test('failed transfer releases the imported reference before cancellation and preserves reader ownership',async()=>{
  const f=setup(),order=[];
  f.native.stop=()=>order.push('stop');
  f.textures.sendSharedTexture=async({importedSharedTexture:t})=>{
    t.release=()=>{order.push('release');throw Error('detached renderer');};
    throw Error('send failed');
  };
  assert(await f.start());await f.deliver(61);
  assert.deepEqual(order,['release','stop']);
  assert.deepEqual(f.released,[]);
  f.imports[0].allReferencesReleased();
  assert.deepEqual(f.released,[61]);
  assert.equal(f.capture.active,null);assert.equal(f.events.length,1);
});

test('a late owner check cannot start a second worker after the startup deadline',async()=>{
  for(const phase of ['before','during']){
    const f=setup();
    assert(await f.start());
    const s=f.capture.active;
    await f.callback()(0,0x80070057);
    let inspected=false;
    f.capture.inspect=async()=>{inspected=true;s.until=0;return f.owner;};
    if(phase==='before')s.until=0;
    await f.capture.reopen(s);
    assert.equal(inspected,phase==='during');
    assert.equal(f.calls.length,2);
    assert.equal(f.capture.active,null);
    assert.equal(f.events.length,1);
  }
});

test('fallback awaits a real frame, skips a minimized strip and releases its clone on every exit',async t=>{
  const {windowFrameReady}=await import('../src/renderer/game-capture.mjs');
  const previous=globalThis.MediaStreamTrackProcessor;
  t.after(()=>{if(previous)globalThis.MediaStreamTrackProcessor=previous;else delete globalThis.MediaStreamTrackProcessor;});
  for(const mode of ['frame','ended','abort','timeout','error']){
    const events=[];
    const ac=new AbortController(),track=new EventTarget();
    track.readyState='live';
    const clone={stop:()=>events.push('stop')};track.clone=()=>clone;
    let controller;
    globalThis.MediaStreamTrackProcessor=class {
      constructor(options){
        assert.equal(options.track,clone);
        this.readable=new ReadableStream({start:c=>{controller=c;},cancel:()=>events.push('cancel')});
      }
    };
    const seen=windowFrameReady(track,ac.signal,mode==='timeout'?15:1000);
    controller.enqueue({displayWidth:160,displayHeight:28,close:()=>events.push('small')});
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(events,['small']);
    if(mode==='ended')track.dispatchEvent(new Event('ended'));
    if(mode==='abort')ac.abort();
    if(mode==='error')controller.error(Error('closed'));
    if(mode==='frame')controller.enqueue({displayWidth:2560,displayHeight:1440,close:()=>events.push('large')});
    assert.equal(await seen,mode==='frame');
    assert.equal(track.readyState,'live');
    assert.deepEqual(events,['small',...(mode==='frame'?['large']:[]),...(mode==='error'?[]:['cancel']),'stop']);
  }
});

test('only the pending window can wait, one worker, no early playback or input, cancellation consumes consent',async()=>{
  for(const phase of ['ready','raced-cancel','cancel','lost','closed','timeout','late-frame','late-ready','denied','expired-token']){
    const f=setup(),denied=[];
    f.native.windowWait=1;
    f.capture.deny=selection=>denied.push(selection);
    await f.start();
    assert.equal(f.calls[0][6],11000);
    const cb=f.callback(),s=f.capture.active;
    try{
      if(phase==='expired-token')f.selection.expires=Date.now()-1;
      await cb(0,0,0,'window-pending');
      if(phase==='expired-token'){
        assert.equal(f.capture.active,null);
        assert.deepEqual(f.events,[['craftlink:wgc-ended','a']]);
        continue;
      }
      assert.equal(f.capture.active,s);
      assert.deepEqual(f.events,[['craftlink:wgc-waiting','a']]);
      assert(s.until-s.opened<=12501);
      assert(!f.op('ready'));assert(!f.op('resize',{width:1280,height:720}));
      assert(!await f.start());assert.equal(f.sent.length,0);
      assert(!f.op('cancel',{token:'old'}));
      if(['ready','raced-cancel','late-ready'].includes(phase)){
        await f.deliver(51);assert.equal(f.sent.length,1);
        if(phase==='late-ready')s.until=0;
        assert.equal(f.op('ready'),phase!=='late-ready');
        assert(!f.op('cancel',{token:'old'}));
        if(phase==='raced-cancel')assert(f.op('cancel'));
        if(phase==='ready')assert(f.op('stop'));
        assert.equal(f.op('cancel'),false);
        f.imports[0].allReferencesReleased();
      }else{
        if(phase==='cancel')assert(f.op('cancel'));
        if(phase==='lost')f.expired();
        if(phase==='closed')assert(f.op('stop'));
        if(phase==='late-frame')s.until=0;
        if(phase==='timeout')await cb(0,0x80070057,200);
        if(phase==='denied')await cb(0,0x80070005,200);
        await f.deliver(51);assert.equal(f.sent.length,0);
      }
      assert.deepEqual(denied,['cancel','raced-cancel','denied'].includes(phase)?[f.selection]:[]);
      assert.equal(f.capture.active,null);
      assert.deepEqual(f.released,[51]);
      assert.deepEqual(f.calls.slice(1),['stop']);
    }finally{f.capture.stop();}
  }
});

test('renderer withdraws a first-frame confirmation if the track ended during the reply',async t=>{
  let receive,stops=0,closed=0;
  const mocks={
    window:{addEventListener(kind,fn){assert.equal(kind,'message');receive=fn;}},
    MediaStreamTrackGenerator:class {
      writable=new WritableStream();
      stop(){stops++;}
    },
    VideoFrame:class {
      displayWidth=1280;displayHeight=720;
      close(){closed++;}
    },
  };
  for(const [key,value] of Object.entries(mocks)){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    t.after(()=>{if(old)Object.defineProperty(globalThis,key,old);else delete globalThis[key];});
    globalThis[key]=value;
  }
  const {captureGame}=await import('../src/renderer/game-capture.mjs?late-reply');
  for(const token of ['ended','abort']){
    const controller=new AbortController(),sent=[];
    const post=data=>receive({source:window,data:{kind:'link-wgc',token,...data}});
    const api={async gameCapture(request){
      sent.push([request.op,request.token]);
      if(request.op==='start')post({frame:new VideoFrame()});
      if(request.op==='ready'){
        if(token==='abort')controller.abort();
        else post({ended:true});
      }
      return true;
    }};
    assert.equal(await captureGame(api,token,{width:1280,height:720},controller.signal),null);
    assert.deepEqual(sent,[['start',token],['ready',token],['cancel',token]]);
  }
  assert.equal(stops,2);assert.equal(closed,2);
});
