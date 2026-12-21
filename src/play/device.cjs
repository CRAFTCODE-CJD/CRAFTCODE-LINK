'use strict';
const {spawn}=require('node:child_process');
const path=require('node:path');
const {input,assignment}=require('./protocol.cjs');
const {validOwner}=require('../window-sources.cjs');
const reasons=new Set(['unsupported','window','focus','pad','closed','input','timeout']);

const adapter=path.join(__dirname,'..','..','bin','link-play.exe');
const opts={windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']};
// A terminated helper cannot execute its deferred key-up calls. A single
// release-only pass can address the same verified game, never another window.
function releaseAfterCrash(launch,target,held){
  let cleanup;
  try{
    cleanup=launch(adapter,[],opts);
    for(const io of [cleanup,cleanup.stdin,cleanup.stdout])io.once('error',()=>{});
    const timer=setTimeout(()=>{if(cleanup.exitCode===null)cleanup.kill();},900);
    timer.unref();cleanup.once('close',()=>clearTimeout(timer));
    cleanup.stdin.end(JSON.stringify(target)+'\n'+JSON.stringify({mode:'release',slot:1,held})+'\n');
  }catch{ /* The game might also have exited. Never retry against another executable. */ }
}

function openDevice({target,mode,slot,signal,lost},launch=spawn){
  return new Promise((resolve,reject)=>{
    if(signal.aborted||!validOwner(target)||!assignment(mode,slot))return reject(Error('invalid'));
    const child=launch(adapter,[],opts);
    let closed=false,live=false,buffer='',held=0,previous=0;
    const pending=[];
    const startTimer=setTimeout(()=>fail('timeout'),11500);
    function close(){
      if(closed)return;
      closed=true;
      signal.removeEventListener('abort',close);clearTimeout(startTimer);
      if(!live)reject(Error('closed'));
      // EOF gives the helper a chance to release held actions. Do not retain
      // any new writes after revocation, including during native startup.
      child.stdin.destroy();
      const force=setTimeout(()=>{if(child.exitCode===null)child.kill();},500);
      child.once('close',()=>clearTimeout(force));force.unref();
    }
    function fail(reason){
      if(closed)return;
      close();lost(reasons.has(reason)?reason:'device');
    }
    function write(state){
      if(!live||closed||!input(state,mode)||child.stdin.writableLength>512)return false;
      if(mode!=='pad'&&state[0]!==previous){
        if(pending.length>=32)return false;
        previous=state[0];pending.push(previous);
      }
      return child.stdin.write(JSON.stringify(state)+'\n');
    }
    signal.addEventListener('abort',close,{once:true});
    for(const emitter of [child,child.stdin,child.stdout])emitter.once('error',()=>fail('device'));
    child.once('close',code=>{
      fail('device');
      if(!live||mode==='pad'||code===0)return;
      const mask=pending.reduce((value,next)=>value|next,held);
      if(mask)releaseAfterCrash(launch,target,mask);
    });
    child.stdout.setEncoding('ascii');
    child.stdout.on('data',chunk=>{
      buffer+=chunk;
      if(buffer.length>480)return fail('device');
      while(!closed&&buffer.includes('\n')){
        const at=buffer.indexOf('\n'),line=buffer.slice(0,at).trim();
        buffer=buffer.slice(at+1);
        if(live&&line.startsWith('held ')){
          if(!pending.length||line!=='held '+pending[0])return fail('input');
          held=pending.shift();continue;
        }
        if(live||line!=='ready')return fail(line);
        live=true;clearTimeout(startTimer);resolve({close,write});
      }
    });
    child.stdin.write(JSON.stringify(target)+'\n'+JSON.stringify({mode,slot})+'\n');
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
    child.stdout.setEncoding('ascii');
    child.stdout.on('data',data=>{status+=data;if(status.length>32)finish(null);});
    child.once('close',code=>{
      const match=code===0&&/^seats (\d|1[0-5])$/.exec(status.trim());
      finish(match?Number(match[1]):code===0&&status.trim()==='turn'?'turn':code===0&&status.trim()==='unsupported'?'unsupported':null);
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
  child.stdout.setEncoding('ascii');
  child.stdout.on('data',data=>{
    if(closed)return;
    buffer+=data;
    if(buffer.length>512)return failed();
    while(!closed&&buffer.includes('\n')){
      const at=buffer.indexOf('\n'),line=buffer.slice(0,at).trim();buffer=buffer.slice(at+1);
      const m=/^active (-?\d{1,6}) (-?\d{1,6}) (\d{1,5}) (\d{1,5})$/.exec(line);
      if(m)notify('active',m.slice(1).map(Number));
      else if(['toggle','busy','inactive'].includes(line))notify(line);
      else return failed();
    }
  });
  child.stdin.write(JSON.stringify(target)+'\n'+JSON.stringify({mode:'overlay',slot:1})+'\n');
  return {close,park(){if(!closed)child.stdin.write('p');}};
}
module.exports.watchGame=watchGame;
