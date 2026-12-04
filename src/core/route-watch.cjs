'use strict';

const path=require('node:path');
const {spawn}=require('node:child_process');

const signature=Buffer.from('CCROUTE1');
const helper=path.join(__dirname,'..','..','bin','link-route-watch.exe');
const launchHelper=()=>spawn(helper,[],{shell:false,windowsHide:true,stdio:['pipe','pipe','ignore']});

// A room-scoped subscriber to read-only Windows route notifications. The
// child can emit only a versioned ready marker and an anonymous change hint;
// its optional failure never disables normal interface polling.
class RouteWatch {
  constructor({platform=process.platform,launch=launchHelper,handshakeMs=5000,stopMs=1000}={}){
    Object.assign(this,{platform,launch,handshakeMs,stopMs});
    this.active=null;this.retiring=null;
  }
  start(onHint){
    this.stop();
    // A replacement room never accumulates previous children awaiting EOF.
    if(this.retiring)this.force(this.retiring);
    if(this.platform!=='win32'||typeof onHint!=='function')return false;
    let child;
    try {child=this.launch();} catch {return false;}
    if(!child?.stdin||!child.stdout){try{child?.kill();}catch{}return false;}
    const state={child,ready:false,line:Buffer.alloc(signature.length),size:0,done:false};
    this.active=state;
    const fail=()=>{if(this.active===state)this.retire(state,true);};
    const finish=()=>{
      state.done=true;clearTimeout(state.handshake);clearTimeout(state.stopTimer);
      if(this.active===state)this.active=null;
      if(this.retiring===state)this.retiring=null;
    };
    child.on('error',()=>{fail();finish();});
    child.once('exit',finish);child.once('close',finish);
    child.stdin.on('error',fail);child.stdout.on('error',fail);child.stdout.on('end',fail);
    child.stdout.on('data',chunk=>{
      if(this.active!==state)return;
      // The helper emits one two-byte hint per second. Never retain arbitrary
      // process output or unbounded line fragments, even from a broken helper.
      if(!Buffer.isBuffer(chunk)||chunk.length>256)return fail();
      let changed=false;
      for(const byte of chunk){
        if(byte!==10){
          if(state.size===state.line.length)return fail();
          state.line[state.size++]=byte;continue;
        }
        if(!state.ready){
          if(state.size!==signature.length||!state.line.equals(signature))return fail();
          state.ready=true;clearTimeout(state.handshake);
        }else{
          if(state.size!==1||state.line[0]!==67)return fail();
          changed=true;
        }
        state.size=0;
      }
      if(changed&&this.active===state){try{onHint();}catch{fail();}}
    });
    state.handshake=setTimeout(()=>{if(!state.ready)fail();},this.handshakeMs);state.handshake.unref();
    return true;
  }
  retire(state,force=false){
    if(this.active===state)this.active=null;
    clearTimeout(state.handshake);
    if(state.done)return;
    if(this.retiring&&this.retiring!==state)this.force(this.retiring);
    this.retiring=state;
    // A normal stop sends EOF so the subscriber cancels its registration.
    // A stuck/misbehaving child is killed only through its own process handle.
    try{state.child.stdin.end();}catch{}
    if(force)this.force(state);
    else {state.stopTimer=setTimeout(()=>this.force(state),this.stopMs);state.stopTimer.unref();}
  }
  force(state){
    clearTimeout(state.stopTimer);
    if(this.retiring===state)this.retiring=null;
    if(!state.done){try{state.child.kill();}catch{}}
  }
  stop(){if(this.active)this.retire(this.active);}
}

module.exports={RouteWatch};
