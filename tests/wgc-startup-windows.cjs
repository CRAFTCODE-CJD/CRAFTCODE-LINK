'use strict';
// From native/play, build the test surface with
// go build -o ../../out/qa-rp/fixture-background.exe ./internal/fixture
// Run from the repository root with bin/link-wgc.node built for the local runtime.
// Capture only our own QA surfaces. No audio, keyboard, desktop or temporary
// screenshots. The mock consumer releases real WGC leases without importing
// them into Electron. This checks startup, not presentation or video codecs.
const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const {GameCapture}=require('../src/game-capture.cjs');
const {inspectSources,identical}=require('../src/window-sources.cjs');
const {game}=require('./play-windows.cjs');

// Leave a synchronous breadcrumb even when Windows terminates the native
// process. Never include a window, process, path or source identifier.
const trace=process.env.LINK_QA_WGC_PHASES==='1'?
  (...parts)=>require('node:fs').writeSync(1,'PHASE '+parts.join(' ')+'\n'):()=>{};

async function attempt(g,app,restore,wgc,raw,cancel=false){
  const w=g.target,token='fixture',id='window:'+w.window+':0';
  const selection={id,owner:w,token,together:true};
  const info={app,restore,frames:0,attempts:0,errors:[]};
  let ended=false,failed=false,ready=false;
  const start=performance.now(),ms=()=>Math.round(performance.now()-start);
  function received(width,height){
    if(ended)info.late=true;
    if(!info.frames)info.first=ms();
    const small=process.env.LINK_QA_PLAY_RESIZE==='1';
    if(width!==(small?1280:2560)||height!==(small?720:1440))info.size=[width,height];
    info.frames++;
  }
  const native={
    windowWait:wgc.windowWait,
    start(...args){
      const onFrame=args.pop();
      info.attempts++;
      trace('starting',info.attempts);
      return wgc.start(...args,(lease,width,height,...rest)=>{
        if(!lease&&rest[0]==='window-pending'){
          trace('waiting');
          return onFrame(lease,width,height,...rest);
        }
        if(!lease||!info.frames)trace(lease?'first-frame':'native-error');
        if(!lease)info.errors.push([width.toString(16),height]);
        onFrame(lease,width,height,...rest);
      });
    },
    idle:wgc.idle,release:wgc.release,stop:wgc.stop,
  };
  const frame={send:(event,key)=>{
    if(event==='craftlink:wgc-waiting'&&key===token&&!info.waiting&&!info.frames){
      info.waiting=true;
      if(cancel){
        info.cancelled=capture.command({op:'cancel',token});
        info.cancelTime=ms();
      }
      return;
    }
    failed=true;
  }};
  const capture=new GameCapture({
    load:()=>native,
    authorized:(s,f,pending)=>!ended&&s===selection&&f===frame&&pending===!ready,
    inspect:async key=>(await inspectSources([key],new Set())).get(key),
    deny:()=>{info.denied=true;},
    commit:()=>{ready=true;},
    textures:{
      importSharedTexture:({textureInfo,allReferencesReleased})=>({size:textureInfo.codedSize,release:allReferencesReleased}),
      sendSharedTexture:({importedSharedTexture:{size}})=>{
        received(size.width,size.height);
        if(!ready&&!capture.command({op:'ready',token}))info.invalid=true;
      }
    },
  });
  try{
    if(restore){
      g.child.stdin.write('minimize\n');await g.expect(/^minimized$/);
    }
    if(raw){
      assert.equal(native.start(w.window,w.process,w.thread,BigInt(w.started),2560,1440,(lease,width,height)=>{
        if(!lease){failed=true;return;}
        if(native.release(lease)!==0)info.invalid=true;
        received(width,height);
      }),1);
    }else{
      assert(await capture.start({token,width:2560,height:1440},selection,frame));
    }
    if(restore){
      await wait(480);
      info.beforeRestore=info.frames;
      g.child.stdin.write('restore\n');await g.expect(/^restored$/);
    }
    while(!failed&&!info.cancelled&&info.frames<3&&ms()<(info.waiting?12800:3300))await wait(10);
    if(info.cancelled)return info;
    if(failed||info.frames<3){
      g.child.stdin.write('surface\n');
      info.failed=await g.expect(/^surface /);
    }
    if(!raw&&!ready)info.invalid=true;
  }finally{
    trace('stopping',info.frames);
    ended=true;
    if(raw)native.stop();
    else capture.stop();
    for(let j=0;j<350&&!native.idle();j++)await wait(10);
    assert(native.idle());
    if(info.cancelled){
      info.retiredMs=ms()-info.cancelTime;
      assert(!capture.active&&!ready&&info.denied&&!info.frames&&!info.late&&!info.errors.length);
    }
    trace('retired');
  }
  return info;
}

function usable(info){
  return info.frames>=3&&!info.failed&&!info.late&&!info.beforeRestore&&!info.invalid&&!info.size&&!info.denied;
}
function refusedItem(info){
  return !info.denied&&!info.frames&&info.errors.length&&info.errors.every(([hr])=>hr==='80070057');
}
async function verifyFixture(g){
  const {window,process:pid}=g.target,id='window:'+window+':0';
  const owner=(await inspectSources([id],new Set())).get(id);
  assert(g.child.exitCode===null&&pid===g.child.pid&&identical(g.target,owner));
}
async function composition(g){
  g.child.stdin.write('composition\n');
  return g.expect(/^composition (?:inside|partial|none) \d+ (?:true|false) false$/);
}

// Two test surfaces at identical coordinates, both placed at HWND_BOTTOM.
// The second is behind the first, the first may already be occluded. Never
// inspect the desktop or other apps. Cross the early attempt with order.
async function controls(wgc){
  const results=[];
  for(let i=0;i<16;i++){
    const app=!!(i&4),small=!!(i&8),early=i&1,first=(i>>1)&1;
    process.env.LINK_QA_PLAY_APPWINDOW=app?'1':'0';
    process.env.LINK_QA_PLAY_RESIZE=small?'1':'0';
    trace('pair',i,'creating');
    const windows=[await game()];
    try{
      windows.push(await game());
      trace('pair',i,'opened');
      const observed=performance.now();
      const probe=async index=>{
        trace('pair',i,'checking',index);
        const g=windows[index];
        await verifyFixture(g);
        const sinceOpen=Math.round(performance.now()-observed);
        const info=await attempt(g,app,false,wgc,true);
        const ok=usable(info),surface=await composition(g);
        assert(ok||refusedItem(info),'unexpected failure or invalid frame');
        return {behind:index===1,primed:index===early,sinceOpen,surface,ok,first:info.first,errors:info.errors};
      };
      const initial=await probe(early);
      await wait(Math.max(0,observed+5000-performance.now()));
      const passes=[await probe(first),await probe(1-first)];
      results.push(...passes);
      console.log('CONTROL',JSON.stringify({height:small?720:1440,app,initial,passes}));
    }finally{
      trace('pair',i,'closing');
      await Promise.all(windows.map(g=>g.close()));
      trace('pair',i,'closed');
    }
  }
  for(const behind of [true,false])for(const primed of [true,false]){
    const group=results.filter(p=>p.behind===behind&&p.primed===primed);
    console.log('CROSS',JSON.stringify({behind,primed,ok:group.filter(p=>p.ok).length,total:group.length}));
  }
  assert.equal(results.filter(p=>p.ok).length,32);
}

// Hold the same test window for the entire run. Compare each new HWND
// against the older one on the same display and in the same process (Node).
// Ordering is balanced so a slow Windows startup cannot mask every failure.
async function staggered(wgc){
  process.env.LINK_QA_PLAY_APPWINDOW='1';
  process.env.LINK_QA_PLAY_RESIZE='1';
  const base=await game(),start=performance.now(),results=[];
  const measure=async(g,created)=>{
    await verifyFixture(g);
    const t=Math.round(performance.now()-start),age=Math.round(performance.now()-created);
    const info=await attempt(g,true,false,wgc,true);
    const ok=usable(info);
    assert(ok||refusedItem(info),'unexpected failure or invalid frame');
    return {t,age,ms:info.first,ok};
  };
  try{
    for(let i=0;i<16;i++){
      const fresh=await game(),created=performance.now();
      try{
        const row={};
        const existing=async()=>{row.existing=await measure(base,start);};
        if(i%2)await existing();
        row.fresh=await measure(fresh,created);
        if(!(i%2))await existing();
        results.push(row);console.log('STAGGERED',JSON.stringify(row));
      }finally{await fresh.close();}
    }
  }finally{await base.close();}
  for(const name of ['existing','fresh']){
    console.log('SOURCE',name,'ok',results.filter(p=>p[name].ok).length,'total',results.length);
  }
  assert(results.every(p=>p.existing.ok&&p.fresh.ok));
}

// Measure time to first success with repeated, serial, revalidated
// requests only on invalid-argument failures. A denial stops the run.
async function readiness(wgc){
  process.env.LINK_QA_PLAY_APPWINDOW='1';
  const results=[];
  for(let i=0;i<8;i++){
    const half=i%2===0;
    process.env.LINK_QA_PLAY_RESIZE=half?'1':'0';
    const g=await game(),start=performance.now();
    const row={height:half?720:1440,tries:0,first:null};
    try{
      while(performance.now()-start<12400&&row.tries<24){
        await verifyFixture(g);
        const t=Math.round(performance.now()-start);
        row.tries++;
        const info=await attempt(g,true,false,wgc,true);
        if(usable(info)){row.first=t+info.first;break;}
        assert(refusedItem(info),'unexpected failure or invalid frame');
        await wait(180);
      }
      results.push(row);console.log('READY',JSON.stringify(row));
    }finally{await g.close();}
  }
  assert(results.every(p=>p.first!==null));
}

// LINK_QA_WGC_PAIR=size compares 720p and 1440p in both orders on the very
// same HWND. "same" keeps the first size. "age" adds a five-second pause
// after full retirement of the first worker without changing the window.
// "deadline" schedules the second worker near 1.5 s, with no second minimize.
// A raw native first frame excludes renderer import and is a lower bound.
// Neither path activates a window or prints process and window identifiers.
async function paired(wgc,mode,raw){
  assert(['size','same','age','deadline'].includes(mode));
  if(mode==='deadline')assert(raw,'use LINK_QA_RAW_WGC=1 for the deadline measurement');
  const seen=new Set(),results=[];
  for(let i=0;i<16;i++){
    const app=i%2===1,restore=i%4>=2,small=(i%8>=4)!==(i>=8);
    process.env.LINK_QA_PLAY_APPWINDOW=app?'1':'0';
    process.env.LINK_QA_PLAY_RESIZE=small?'1':'0';
    const g=await game(),observed=performance.now();
    try{
      const {window}=g.target;
      const row={app,restore,reused:seen.has(window),highBit:window>=0x80000000,passes:[]};
      seen.add(window);
      for(let j=0;j<2;j++){
        const half=mode==='size'&&j?!small:small;
        if(j&&mode==='age')await wait(5000);
        if(j&&mode==='deadline')await wait(Math.max(0,observed+1450-performance.now()));
        if(j&&mode==='size'){
          g.child.stdin.write(half?'half\n':'qhd\n');await g.expect(/^resized$/);
        }
        process.env.LINK_QA_PLAY_RESIZE=half?'1':'0';
        await verifyFixture(g);
        const sinceOpen=Math.round(performance.now()-observed);
        const info=await attempt(g,app,restore&&(!j||mode!=='deadline'),wgc,raw);
        const surface=await composition(g),ok=usable(info);
        row.passes.push({height:half?720:1440,sinceOpen,surface,ok,first:info.first,frames:info.frames,errors:info.errors,actual:info.size});
        // Never repeat a denial, lost identity, or a failure of some other kind.
        if(!ok&&!refusedItem(info))break;
      }
      results.push(row);console.log('PAIR',JSON.stringify(row));
    }finally{await g.close();}
  }
  const passes=results.flatMap(row=>row.passes);
  for(const height of [720,1440]){
    const subset=passes.filter(p=>p.height===height);
    console.log('HEIGHT',height,'ok',subset.filter(p=>p.ok).length,'total',subset.length);
  }
  if(mode==='deadline'){
    const within=limit=>results.filter(row=>row.passes.some(p=>p.ok&&p.sinceOpen+p.first<limit)).length;
    console.log('READY',JSON.stringify({by2400:within(2400),by3500:within(3500),total:results.length}));
    assert.equal(within(2400),results.length);
  }else assert.equal(passes.filter(p=>p.ok).length,32);
}

async function run(){
  process.env.LINK_QA_PLAY_BACKGROUND='1';
  process.env.LINK_QA_PLAY_QHD='1';
  process.env.LINK_QA_PLAY_MOTION='1';
  const wgc=require('../bin/link-wgc.node');
  assert.equal(typeof wgc.idle,'function');
  const results=[],kept=[],reuse=process.env.LINK_QA_REUSE_WINDOWS==='1';
  const raw=process.env.LINK_QA_RAW_WGC==='1';
  if(process.env.LINK_QA_WGC_PAIR==='cancel'){
    assert.equal(wgc.windowWait,1);
    for(let i=0;i<8;i++){
      process.env.LINK_QA_PLAY_RESIZE=i%2?'1':'0';
      const g=await game();
      try{
        const info=await attempt(g,false,false,wgc,false,true);
        assert(info.cancelled||usable(info));
        results.push(info);
      }finally{await g.close();}
    }
    const drains=results.filter(p=>p.cancelled).map(p=>p.retiredMs);
    console.log('CANCEL',JSON.stringify({drains,alreadyReady:results.length-drains.length}));
    assert(drains.length>0,'no delayed window, cancellation untested');
    return;
  }
  if(process.env.LINK_QA_WGC_PAIR==='managed'){
    assert.equal(wgc.windowWait,1);
    for(let i=0;i<8;i++){
      const half=i%2===0,restore=i%4>=2;
      process.env.LINK_QA_PLAY_APPWINDOW=i<4?'1':'0';
      process.env.LINK_QA_PLAY_RESIZE=half?'1':'0';
      const g=await game();
      try{
        await verifyFixture(g);
        const info=await attempt(g,i<4,restore,wgc,false);
        results.push(info);
        console.log('MANAGED',JSON.stringify({height:half?720:1440,...info,ok:usable(info)}));
      }finally{await g.close();}
    }
    assert(results.every(p=>usable(p)&&p.attempts===1));
    return;
  }
  if(process.env.LINK_QA_WGC_PAIR==='ready'){
    assert(raw);return readiness(wgc);
  }
  if(process.env.LINK_QA_WGC_PAIR==='staggered'){
    assert(raw);return staggered(wgc);
  }
  if(process.env.LINK_QA_WGC_PAIR==='control'){
    assert(raw,'use LINK_QA_RAW_WGC=1 for the paired control');
    return controls(wgc);
  }
  if(process.env.LINK_QA_WGC_PAIR)return paired(wgc,process.env.LINK_QA_WGC_PAIR,raw);
  try{
    for(let i=0;i<16;i++){
      const app=i%2===1,restore=i%4>=2;
      process.env.LINK_QA_PLAY_APPWINDOW=app?'1':'0';
      const g=reuse&&kept[i%4]||await game();
      if(reuse&&!kept.includes(g))kept.push(g);
      try{results.push(await attempt(g,app,restore,wgc,raw));}
      finally{if(!reuse)await g.close();}
    }
  }finally{await Promise.all(kept.map(g=>g.close()));}
  const bad=s=>s.late||s.size||s.beforeRestore||s.failed||s.frames<3||s.denied||s.invalid;
  for(const name of ['popup','app','popup-restore','app-restore']){
    const group=results.filter(s=>s.app===name.startsWith('app')&&s.restore===name.endsWith('restore'));
    console.log(name,JSON.stringify({first:group.map(s=>s.first),starts:group.map(s=>s.attempts),
      issues:group.filter(bad).map(s=>s.failed?[s.failed,s.errors]:s)}));
  }
  assert.equal(results.filter(bad).length,0);
}
module.exports={attempt};
if(require.main===module)run().catch(error=>{console.error(error);process.exitCode=1;});
