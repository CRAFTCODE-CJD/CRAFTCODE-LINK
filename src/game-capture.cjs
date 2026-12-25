'use strict';
const {identical}=require('./window-sources.cjs');
const formats=new Map([[1280,720],[1920,1080],[2560,1440]]);
const sizes=new Map([...formats,[960,540],[1600,900]]);
const colorSpace={primaries:'bt709',transfer:'bt709',matrix:'bt709',range:'limited'};

// Only the main process may turn a pending, verified game selection into
// a capture. Chromium can take over the same selection until the first frame
// is accepted. No second capture, audio grant or input grant during startup.
class GameCapture {
  constructor({textures,inspect,authorized,commit,deny=()=>{},load=()=>require('../bin/link-wgc.node')}){
    this.textures=textures;
    this.inspect=inspect;
    this.authorized=authorized;
    this.commit=commit;
    this.deny=deny;
    this.load=load;
    this.active=null;
    this.cancelled=new Set();
    this.denials=new Map();
  }
  recordDenial(token,code,reason='os_refusal',stage=null){
    if(typeof token!=='string'||!token)return;
    this.denials.set(token,{code:Number.isInteger(code)?code:null,reason,stage:Number.isInteger(stage)&&stage>0?stage:null});
    if(this.denials.size>32){const first=this.denials.keys().next().value;this.denials.delete(first);}
  }
  denial(token){
    if(typeof token!=='string'||!this.denials.has(token))return null;
    const value=this.denials.get(token);
    this.denials.delete(token);
    return {denied:true,code:value.code,reason:value.reason,...(value.stage?{stage:value.stage}:{})};
  }
  async start(options,selection,frame){
    const {token,width,height}=options;
    if(this.active||!this.textures?.importSharedTexture||!this.textures.sendSharedTexture||
       !selection?.together||!selection.owner||selection.token!==token||
       !formats.has(width)||formats.get(width)!==height||!this.authorized(selection,frame,true))return false;
    if(this.cancelled.delete(token))return false;
    try{
      const native=this.load();
      const owner=await this.inspect(selection.id);
      // A renderer stop/timeout can arrive while the owner inspection is in
      // flight; never publish a stale WGC session after that cancellation.
      if(this.cancelled.delete(token))return false;
      if(this.active||!identical(selection.owner,owner)||!this.authorized(selection,frame,true))return false;
      const session={native,selection,frame,sending:0,ready:false,sent:false,width,height};
      const started=native.start(owner.window,owner.process,owner.thread,BigInt(owner.started),width,height,
        (id,w,h,nt,us)=>this.frame(session,id,w,h,nt,us));
      if(!started)return false;
      this.active=session;
      session.until=performance.now()+3500;
      session.timer=setTimeout(()=>this.stop(session,true),3500);
      return true;
    }catch{return false;}
  }
  // A game can replace its presentation surface while keeping the same HWND.
  // Allow one fresh worker within the existing startup deadline. Revalidate
  // both the pending consent and the full owner identity after the wait.
  async reopen(s){
    const {selection,frame,native}=s;
    if(this.active!==s)return;
    try{
      const owner=await this.inspect(selection.id);
      if(this.active!==s)return;
      if(!identical(selection.owner,owner)||!this.authorized(selection,frame,true)){
        this.recordDenial(selection.token,null,'owner_changed');
        this.deny(selection);
        this.stop(s,true);return;
      }
      const next={...s,retry:null,stopped:false};
      const started=native.start(owner.window,owner.process,owner.thread,BigInt(owner.started),s.width,s.height,
        (id,w,h,nt,us)=>this.frame(next,id,w,h,nt,us));
      if(!started){this.stop(s,true);return;}
      this.active=next;
      clearTimeout(s.timer);
      next.timer=setTimeout(()=>this.stop(next,true),Math.max(1,s.until-performance.now()));
    }catch{this.stop(s,true);}
  }
  async frame(s,id,width,height,ntHandle,us){
    const {native,frame,selection}=s;
    const valid=s===this.active&&this.authorized(selection,frame,!s.ready);
    if(s.stopped){if(id)native.release(id);return;}
    if(!id&&valid&&!s.sent&&!s.retried&&width===0x80070057){
      s.retried=s.stopped=true;
      native.stop();
      s.retry=setTimeout(()=>void this.reopen(s),300);
      return;
    }
    if(!id||!valid||s.sending>=2){
      if(id)native.release(id);
      // A Windows refusal or invalidated owner must also invalidate the
      // fallback request. Never retry a denial using a different backend.
      if(!id&&valid&&!s.ready&&[0x80070005,0x800704ec,0x800704c7,0x80004004].includes(width)){
        this.recordDenial(selection.token,width,'os_refusal',height);
        this.deny(selection);
      }
      if(!id||!valid)this.stop(s,true);
      return;
    }
    let imported;
    s.sending++;
    try{
      // Preserve the compositor clock across irregular main-thread wakeups.
      // Anchor it locally rather than exposing the system uptime to a viewer.
      let timestamp=Math.round(performance.now()*1000);
      if(Number.isSafeInteger(us)){
        s.offset??=timestamp-us;
        timestamp=us+s.offset;
      }
      if(timestamp<=s.lastTimestamp){native.release(id);return;}
      s.lastTimestamp=timestamp;
      imported=this.textures.importSharedTexture({
        textureInfo:{pixelFormat:'nv12',codedSize:{width,height},colorSpace,handle:{ntHandle},timestamp},
        allReferencesReleased:()=>native.release(id),
      });
      s.sent=true;
      await this.textures.sendSharedTexture({frame,importedSharedTexture:imported},selection.token);
    }catch{
      if(!imported)native.release(id);
      this.stop(s,true);
    }finally{
      s.sending--;
      imported?.release();
    }
  }
  cancel(token){
    if(typeof token!=='string'||!/^[A-Za-z0-9_.:-]{1,64}$/.test(token))return false;
    if(this.active&&this.active.selection.token===token){this.stop(this.active,false);return true;}
    this.cancelled.add(token);
    if(this.cancelled.size>32){const first=this.cancelled.values().next().value;this.cancelled.delete(first);}
    return false;
  }
  command({op,token,width,height}){
    const s=this.active;
    if(!s){
      if(op==='stop')this.cancel(token);
      return false;
    }
    if(s.selection.token!==token)return false;
    if(op==='stop'){this.stop(s);return true;}
    if(!this.authorized(s.selection,s.frame,!s.ready)){this.stop(s,true);return false;}
    if(op==='ready'&&!s.ready&&s.sent){
      clearTimeout(s.timer);
      s.ready=true;
      this.commit(s.selection);
      return true;
    }
    if(op==='resize'&&s.ready&&sizes.has(width)&&sizes.get(width)===height)
      return !!s.native.resize(width,height);
    return false;
  }
  stop(s=this.active,notify=false){
    if(!s||s!==this.active)return;
    this.active=null;
    s.stopped=true;
    clearTimeout(s.timer);
    clearTimeout(s.retry);
    // Always stop the native WGC worker, even after a retry/stop marker: a
    // stale native capture would block the next Chromium window capture with
    // NotReadableError "Could not start video source".
    try{s.native.stop();}catch{/* ignore native shutdown errors */}
    if(notify){
      try{s.frame.send('craftlink:wgc-ended',s.selection.token);}catch{/* frame already detached */}
    }
  }
}
module.exports={GameCapture};
