'use strict';
const {identical}=require('./window-sources.cjs');
// Only CreateForWindow may ask for the longer deadline. Keep time for
// importing the first frame and leave the original selection TTL intact.
const SURFACE_WINDOW_MS=11000, FIRST_FRAME_MS=12500;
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
    this.retiring=null;
  }
  retire(s){
    if(s.stopped)return;
    s.stopped=true;
    const native=s.native;
    this.retiring=native;
    try{
      native.stop();
      // Older local builds stop synchronously, with no idle method.
      if(!native.idle||native.idle())this.retiring=null;
    }catch{ /* Block subsequent captures until shutdown can be confirmed. */ }
  }
  // Only a new start or a pending fallback needs to wait. Never hold the
  // room, the input watchdog or the Stop button behind Windows teardown.
  async drained(ms=1000){
    const until=performance.now()+ms;
    while(this.retiring){
      try{
        if(this.retiring.idle()){this.retiring=null;break;}
      }catch{return false;}
      if(performance.now()>=until)return false;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    return true;
  }
  async start(options,selection,frame){
    const {token,width,height}=options;
    if(this.active||!this.textures?.importSharedTexture||!this.textures.sendSharedTexture||
       !selection?.together||!selection.owner||selection.token!==token||
       !formats.has(width)||formats.get(width)!==height||!this.authorized(selection,frame,true))return false;
    try{
      const native=this.load();
      if(this.retiring&&!await this.drained())return false;
      if(this.active||!this.authorized(selection,frame,true))return false;
      const owner=await this.inspect(selection.id);
      if(this.active||this.retiring||!identical(selection.owner,owner)||!this.authorized(selection,frame,true))return false;
      const session={native,selection,frame,sending:0,ready:false,sent:false,width,height,opened:performance.now()};
      const started=native.start(owner.window,owner.process,owner.thread,BigInt(owner.started),width,height,
        ...(native.windowWait===1?[SURFACE_WINDOW_MS]:[]),(id,w,h,nt,us)=>this.frame(session,id,w,h,nt,us));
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
      if(this.retiring&&!await this.drained()){this.stop(s,true);return;}
      if(this.active!==s)return;
      if(performance.now()>=s.until){this.stop(s,true);return;}
      const owner=await this.inspect(selection.id);
      if(this.active!==s)return;
      if(!identical(selection.owner,owner)||!this.authorized(selection,frame,true)){
        this.deny(selection);
        this.stop(s,true);return;
      }
      // Inspection can settle before the delayed JS timer gets its turn.
      // Do not open a second capture past the original startup deadline.
      if(performance.now()>=s.until){this.stop(s,true);return;}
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
    if(s.stopped){if(id)native.release(id);return;}
    let valid=false;
    try{valid=s===this.active&&(s.ready||performance.now()<s.until)&&this.authorized(selection,frame,!s.ready);}catch{}
    if(!id&&valid&&!s.sent&&!s.retried&&native.windowWait===1&&ntHandle==='window-pending'){
      // Intermediate notification only. Neither commit the selection nor
      // allow another worker or a second window while the first one waits.
      s.retried=true;
      const left=Math.min(s.opened+FIRST_FRAME_MS-performance.now(),
        Number.isFinite(selection.expires)?selection.expires-Date.now():FIRST_FRAME_MS);
      if(left<=0){this.stop(s,true);return;}
      clearTimeout(s.timer);
      s.until=performance.now()+left;
      s.timer=setTimeout(()=>this.stop(s,true),left);
      try{frame.send('craftlink:wgc-waiting',selection.token);}catch{this.stop(s,true);}
      return;
    }
    if(!id&&valid&&!s.sent&&!s.retried&&width===0x80070057){
      s.retried=true;
      this.retire(s);
      s.retry=setTimeout(()=>void this.reopen(s),300);
      return;
    }
    if(!id||!valid||s.sending>=2){
      if(id)native.release(id);
      // A Windows refusal or invalidated owner must also invalidate the
      // fallback request. Never retry a denial using a different backend.
      if(!id&&valid&&!s.ready&&[0x80070005,0x800704ec,0x800704c7,0x80004004].includes(width))
        this.deny(selection);
      if(!id||!valid)this.stop(s,true);
      return;
    }
    let imported,failed=false;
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
      failed=true;
    }finally{
      s.sending--;
      try{imported?.release();}catch{failed=true;}
      if(failed)this.stop(s,true);
    }
  }
  command({op,token,width,height}){
    const s=this.active;
    if(!s||s.selection.token!==token)return false;
    // The first frame can be committed while its IPC reply is still in flight.
    if(op==='cancel'){
      this.deny(s.selection);
      this.stop(s);
      return true;
    }
    if(op==='stop'){this.stop(s);return true;}
    if(!s.ready&&performance.now()>=s.until||!this.authorized(s.selection,s.frame,!s.ready)){this.stop(s,true);return false;}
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
    clearTimeout(s.timer);
    clearTimeout(s.retry);
    this.retire(s);
    if(notify){
      try{s.frame.send('craftlink:wgc-ended',s.selection.token);}catch{/* frame already detached */}
    }
  }
}
module.exports={GameCapture};
