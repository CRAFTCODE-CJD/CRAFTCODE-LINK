'use strict';
const {spawn}=require('node:child_process');
const path=require('node:path');
const {input,grantable,heldState,keyInput}=require('./protocol.cjs');
const {validOwner}=require('../window-sources.cjs');
const reasons=new Set(['view-only','unsupported','privilege','window','focus','closed','input','timeout','xbox-missing','xbox-untrusted','xbox-unavailable']);

const adapter=path.join(__dirname,'..','..','bin','link-play.exe');
const opts={windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']};
// A terminated helper cannot execute its deferred release. A single
// release-only pass can address the same verified game, never another window.
function releaseAfterCrash(launch,target,request){
  return new Promise(resolve=>{
    const cleanup=launch(adapter,[],opts);
    let reply='',failed=false;
    for(const io of [cleanup,cleanup.stdin,cleanup.stdout])io.once('error',()=>{failed=true;});
    const timer=setTimeout(()=>{
      resolve(false);
      if(cleanup.exitCode===null)cleanup.kill();
    },900);
    timer.unref();
    cleanup.stdout.setEncoding('latin1');
    cleanup.stdout.on('data',chunk=>{
      if(reply.length+chunk.length>32)failed=true;
      else reply+=chunk;
    });
    cleanup.once('close',code=>{
      clearTimeout(timer);
      resolve(!failed&&code===0&&reply.trim()==='neutral');
    });
    cleanup.stdin.end(JSON.stringify(target)+'\n'+JSON.stringify(request)+'\n');
  }).catch(()=>false);
}

function openDevice({target,mode,slot,signal,lost,trackClose,windowFrame=false,xbox=false,text=false,addressBar=false,textStatus,...other},launch=spawn){
  return new Promise((resolve,reject)=>{
    if(signal.aborted||!validOwner(target)||!grantable(mode,slot)||(mode==='xbox')!==xbox||xbox&&typeof trackClose!=='function'||Object.keys(other).length||
       typeof windowFrame!=='boolean'||windowFrame&&mode!=='pointer'&&mode!=='both'||typeof text!=='boolean'||
       typeof addressBar!=='boolean'||addressBar&&!text||
       text&&(mode!=='both'||typeof textStatus!=='function'||typeof trackClose!=='function'))return reject(Error('invalid'));
    // Keep an immutable copy for the release pass even if the caller changes
    // its selection or mutates the original object during native startup.
    target={window:target.window,process:target.process,thread:target.thread,started:target.started};
    const child=launch(adapter,[],opts);
    let closed=false,live=false,buffer='',held=0,previous=0,confirmed=0;
    let exited=false,force,deadline,draining,status='',terminal='',malformed=false;
    const tracked=typeof trackClose==='function';
    let textBlocked=false;
    const barrier=Promise.withResolvers();
    const pending=[];
    const startTimer=setTimeout(()=>fail('timeout'),xbox?17000:11500);
    function close(){
      if(closed)return;
      closed=true;clearTimeout(draining);
      signal.removeEventListener('abort',close);clearTimeout(startTimer);
      if(!live)reject(Error('closed'));
      // EOF gives the helper a chance to release held actions. Do not retain
      // any new writes after revocation, including during native startup.
      if(!exited){
        // VIIPER can spend ~1.6 s draining the neutral report, removing
        // the device, closing its job and waiting for XInput to drop the
        // slot. Allow that cleanup after input has already been revoked.
        force=setTimeout(()=>{if(child.exitCode===null)child.kill();},xbox?2200:500);
        deadline=setTimeout(()=>barrier.resolve(false),xbox?2800:1100);
        force.unref();deadline.unref();
      }
      child.stdin.destroy();
    }
    function fail(reason){
      if(closed)return;
      close();lost(reasons.has(reason)?reason:'device');
    }
    // Windows may close stdin before stdout delivers the final focus reason.
    // Stop all writes immediately. Only the helper can classify this as a
    // resumable focus loss. A missing reason is a terminal device failure.
    function drain(){
      if(closed||draining)return;
      draining=setTimeout(()=>fail('device'),60);draining.unref();
    }
    function write(state){
      if(!live||closed||!input(state,mode))return false;
      state=heldState(state,text);
      if(draining)return null;
      if(child.stdin.writableLength>512)return false;
      if(!xbox&&state[0]!==previous){
        if(pending.length>=32)return false;
        previous=state[0];pending.push(previous);
      }
      return child.stdin.write(JSON.stringify(state)+'\n');
    }
    // Discrete commands never enter the held-button queue or crash replay.
    function key(state){
      if(!live||closed||!keyInput(state,mode,text))return false;
      if(draining)return null;
      if(child.stdin.writableLength>512)return false;
      return child.stdin.write(JSON.stringify(state)+'\n');
    }
    signal.addEventListener('abort',close,{once:true});
    child.stdin.once('error',e=>live&&e?.code==='EPIPE'?drain():fail('device'));
    for(const emitter of [child,child.stdout])emitter.once('error',()=>fail('device'));
    child.once('close',code=>{
      exited=true;
      clearTimeout(force);clearTimeout(deadline);
      const clean=code===0&&!malformed&&!buffer&&
        (live?status==='neutral':['window','unsupported','privilege','view-only','invalid','closed','focus',...(xbox?['xbox-missing','xbox-untrusted','xbox-unavailable']:[])].includes(terminal));
      const mask=pending.reduce((value,next)=>value|next,held);
      // An old binary cannot prove a release. Never send a duplicate key-up
      // merely because an older protocol omitted the explicit confirmation.
      const needsRelease=live&&(code!==0||status==='unreleased');
      if(!xbox&&needsRelease&&mask)
        barrier.resolve(releaseAfterCrash(launch,target,{mode:'release',slot:1,held:mask}));
      else barrier.resolve(clean);
      fail('device');
    });
    child.stdout.setEncoding('latin1');
    child.stdout.on('data',chunk=>{
      buffer+=chunk;
      if(buffer.length>480){malformed=true;buffer='';return fail('device');}
      while(buffer.includes('\n')){
        const at=buffer.indexOf('\n'),line=buffer.slice(0,at).trim();
        buffer=buffer.slice(at+1);
        if(live&&!status&&text&&(line==='text-unavailable'||line==='text-ready')){
          const blocked=line==='text-unavailable';
          if(!closed&&blocked!==textBlocked){textBlocked=blocked;textStatus(blocked);}
          continue;
        }
        if(!xbox&&live&&!status&&line.startsWith('held ')){
          if(windowFrame){
            // A press on a caption must never be replayed as a client
            // release. Leaving the client during a drag can also release
            // a button without any change to the requested button mask.
            // A protected web control may reject a new key. Previously
            // confirmed keys cannot disappear on pointer motion.
            const ack=/^held (0|[1-9]\d{0,3}) (0|[1-9]\d{0,3})$/.exec(line);
            const requested=Number(ack?.[1]),applied=Number(ack?.[2]);
            const motion=requested===confirmed;
            if(!ack||(motion?applied===held||(applied&~held)!==0:requested!==pending[0])||
               (applied&~requested)!==0||motion&&((applied^held)&~3)!==0){
              malformed=true;return fail('input');
            }
            if(!motion)confirmed=pending.shift();
            held=applied;continue;
          }
          if(!pending.length||line!=='held '+pending[0]){malformed=true;return fail('input');}
          held=pending.shift();continue;
        }
        if(live&&!status&&(line==='neutral'||line==='unreleased')){status=line;drain();continue;}
        const receipt=xbox&&/^ready xbox ([0-3])$/.exec(line);
        if(live||terminal||(xbox?!receipt:line!=='ready')){
          if(terminal||!reasons.has(line)&&line!=='invalid')malformed=true;
          terminal=line;fail(line);continue;
        }
        live=true;clearTimeout(startTimer);
        if(!closed)resolve({close,write,key,...(xbox?{xboxIndex:Number(receipt[1])}:{})});
      }
    });
    try{
      // Register before the first write or await. Abort during startup may
      // reject openDevice while the helper still owns the selected window.
      if(tracked)trackClose(barrier.promise);
      if(signal.aborted)return close();
      child.stdin.write(JSON.stringify(target)+'\n'+JSON.stringify({mode:xbox?'pad':mode,slot,...(xbox&&{virtualXbox:true}),...(tracked?{confirm:true}:{}),...(windowFrame&&{windowFrame:true}),
        ...(text&&{text:true}),...(addressBar&&{addressBar:true})})+'\n');
    }catch{fail('device');}
  });
}
function availableSeats(target,signal,launch=spawn){
  return new Promise(resolve=>{
    if(signal?.aborted||!validOwner(target))return resolve(null);
    const child=launch(adapter,[],opts);
    let status='',done=false;
    const abort=()=>finish(null);
    const finish=value=>{
      if(done)return;
      done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
      if(child.exitCode===null)child.kill();
      resolve(value);
    };
    const timer=setTimeout(abort,1700);
    for(const io of [child,child.stdin,child.stdout])io.once('error',()=>finish(null));
    child.stdout.setEncoding('latin1');
    child.stdout.on('data',data=>{status+=data;if(status.length>32)finish(null);});
    child.once('close',code=>{
      if(code!==0)return finish(null);
      const line=status.trim();
      finish(['turn','turn-chrome','unsupported','privilege','view-only'].includes(line)?line:null);
    });
    signal?.addEventListener('abort',abort,{once:true});
    child.stdin.end(JSON.stringify(target)+'\n'+JSON.stringify({mode:'seats',slot:1})+'\n');
  }).catch(()=>null);
}
module.exports={openDevice,availableSeats};

// Separate read-only watcher. No device or input permission is granted by
// opening the panel. EOF releases its thread hotkey even if LINK crashes.
function watchGame(target,notify,launch=spawn){
  if(!validOwner(target))return null;
  const child=launch(adapter,[],opts);
  let closed=false,buffer='';
  function close(){
    if(closed)return;
    closed=true;child.stdin.end();
    const timer=setTimeout(()=>{if(child.exitCode===null)child.kill();},450);
    child.once('close',()=>clearTimeout(timer));timer.unref();
  }
  function failed(){
    if(!closed){close();notify('unavailable');}
  }
  for(const emitter of [child,child.stdin,child.stdout])emitter.once('error',failed);
  child.once('close',failed);
  child.stdout.setEncoding('latin1');
  child.stdout.on('data',data=>{
    if(closed)return;
    buffer+=data;
    if(buffer.length>512)return failed();
    while(!closed&&buffer.includes('\n')){
      const at=buffer.indexOf('\n'),line=buffer.slice(0,at).replace(/\r$/,'');buffer=buffer.slice(at+1);
      const m=/^active (-?\d{1,6}) (-?\d{1,6}) (\d{1,5}) (\d{1,5})(?: (-?\d{1,6}) (-?\d{1,6}) (\d{1,5}) (\d{1,5}))?$/.exec(line);
      if(line==='view-only'){close();notify('view-only');return;}
      if(m)notify('active',m.slice(1,5).map(Number),m[5]===undefined?null:m.slice(5).map(Number));
      else if(['toggle','busy','inactive'].includes(line))notify(line);
      else return failed();
    }
  });
  child.stdin.write(JSON.stringify(target)+'\n'+JSON.stringify({mode:'overlay',slot:1})+'\n');
  return {close,park(){if(!closed)child.stdin.write('p');}};
}
module.exports.watchGame=watchGame;
