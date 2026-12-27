// Signalling stays on the room channel. State and ordered transitions use
// independent lanes on the already authenticated, per-guest peer connection.
const reliable='link-play-control-v1',snapshots='link-play-state-v1';
const retryKind='play-reconnect-v1';
const repairDelays=[320,1200,2600],repairWindow=30000;
const validId=value=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
export function playLabel(label){
  return typeof label==='string'&&[reliable,snapshots].some(base=>
    label===base||label.startsWith(base+'/')&&validId(label.slice(base.length+1)));
}
export class PlayWire {
  constructor({host,pc,peer,notify,current,control,changed=()=>{}}){
    Object.assign(this,{host,pc,peer,notify,current,control,changed});
    this.lanes=new Map();this.channel='';this.closed=false;
    this.budget=96;this.at=performance.now();
    this.suffix='';this.previous='';this.issue='';this.retry=null;
    this.disposed=false;this.nextTry=0;
    this.repair=null;
  }
  create(){
    if(!this.host||this.closed||this.lanes.size)return;
    try{
      this.attach(this.pc.createDataChannel(reliable+this.suffix,{ordered:true}));
      this.attach(this.pc.createDataChannel(snapshots+this.suffix,{ordered:false,maxRetransmits:0}));
    }catch{this.close();}
  }
  attach(lane){
    const fast=lane.label===snapshots+this.suffix,label=fast?snapshots:reliable;
    if(this.closed||lane.label!==label+this.suffix||this.lanes.has(label)||lane.ordered===fast||
       lane.maxPacketLifeTime!=null||(fast?lane.maxRetransmits!==0:lane.maxRetransmits!=null)){
      lane.close();return;
    }
    this.lanes.set(label,lane);
    lane.onopen=()=>this.sync();
    lane.onclose=lane.onerror=()=>this.close();
    lane.onmessage=({data})=>{
      if(!this.channel||!this.live())return;
      const now=performance.now();
      this.budget=Math.min(96,this.budget+(now-this.at)*0.14);this.at=now;
      if(--this.budget<0||typeof data!=='string'||data.length>256){this.close('access');return;}
      this.event('receive',{data,fast});
    };
    this.sync();
  }
  event(op,extra={}){
    return this.notify({op,peer:this.peer,channel:this.channel,...extra});
  }
  connected(){
    return !this.disposed&&this.current()&&this.pc.connectionState==='connected'&&
      !['failed','disconnected','closed'].includes(this.pc.iceConnectionState);
  }
  live(){
    return !this.closed&&this.connected()&&
      this.lanes.size===2&&[...this.lanes.values()].every(l=>l.readyState==='open');
  }
  sync(){
    if(!this.live()){
      if(this.channel){this.event('drop');this.channel='';}
      if(this.closed&&this.issue&&this.repair?.until)this.scheduleRepair();
    }else if(!this.channel){
      // An approval can be withdrawn while the SCTP channels are opening.
      if(this.retry?.automatic&&!this.canRepair()){this.close('access');return;}
      this.clearRepair();
      const channel=this.channel=this.binding=crypto.randomUUID();
      const bound=this.event('bind',this.retry?{previous:this.previous,role:this.host?'host':'guest'}:{});
      if(this.control)Promise.resolve(bound).catch(()=>false).then(ok=>{
        if(ok===true&&this.binding===channel)this.previous=channel;
        if(this.channel!==channel)return;
        if(ok!==true)this.close('access');
        else if(this.retry)this.finishRetry('');
      });
    }
  }
  // Only an authenticated main-process snapshot of this precise binding
  // can opt in. Missing rows during a transport drop are not fresh consent.
  recovery(channel,eligible){
    if(!this.control||this.disposed||!channel)return;
    if(!eligible){
      if(channel===this.repair?.channel)this.clearRepair();
      return;
    }
    if(channel===this.channel&&this.live()&&!this.repair)
      this.repair={channel,until:0,attempts:0,timer:null};
  }
  clearRepair(){
    clearTimeout(this.repair?.timer);
    this.repair=null;
  }
  canRepair(){
    const job=this.repair;
    return !!job&&!this.disposed&&this.previous===job.channel&&this.current()&&
      job.until>performance.now()&&['lost','timeout','waiting','busy'].includes(this.issue);
  }
  // The host alone initiates automatic repair. Renew only the two SCTP
  // lanes after both ends recheck canRetry. Never replay a turn or input.
  scheduleRepair(){
    const job=this.repair;
    if(!job||!this.closed||this.retry||job.timer!==null)return;
    if(!job.until)job.until=performance.now()+repairWindow;
    if(!this.canRepair()||job.attempts>=repairDelays.length){this.clearRepair();return;}
    if(!this.host||!this.connected())return; // ICE state changes call sync().
    const delay=Math.max(repairDelays[job.attempts],this.nextTry-performance.now());
    job.timer=setTimeout(()=>{
      if(job!==this.repair)return;
      job.timer=null;
      if(!this.closed||this.retry||!this.canRepair()||!this.connected())return;
      job.attempts++;
      this.nextTry=performance.now()+1000;
      void this.negotiate('offer',crypto.randomUUID(),undefined,true);
    },delay);
    job.timer?.unref?.();
  }
  // Only repair a lost pair on this same live room connection. A new pair
  // starts with bind and fresh seat negotiation. Never replay any input,
  // invitation or grant. A peer with no retry support sees only a probe.
  finishRetry(issue){
    clearTimeout(this.retry?.timer);this.retry=null;
    this.issue=issue;
    if(!this.disposed&&this.current())this.changed();
    if(issue)this.scheduleRepair();
  }
  beginRetry(step,nonce,automatic){
    const job={step,nonce,automatic};
    clearTimeout(this.retry?.timer);this.retry=job;
    const timeout=automatic?Math.min(6500,this.repair.until-performance.now()):6500;
    job.timer=setTimeout(()=>{
      if(this.retry===job)this.close('timeout');
    },timeout);
    this.issue='waiting';this.changed();
    return job;
  }
  async negotiate(step,nonce,replyTo=nonce,automatic=false){
    const job=this.beginRetry(step,nonce,automatic);
    let allowed=false;
    try{
      allowed=await this.event('canRetry',{role:this.host?'host':'guest',channel:this.previous});
    }catch{} // The room or the renderer may have been disposed.
    if(this.retry!==job)return;
    if(allowed!==true||!this.connected()||automatic&&!this.canRepair()){
      if(this.connected())this.control({kind:retryKind,step:'decline',nonce:replyTo});
      this.close(allowed===true?'lost':'access');return;
    }
    if(step==='attach'||step==='create'){
      // Old SCTP events can arrive after a timeout. Accept only the two
      // labels generated by this particular exchange.
      this.suffix='/'+nonce;this.closed=false;
      this.budget=96;this.at=performance.now();
      if(step==='create'){this.create();return;}
    }
    const signal=step==='attach'?'ready':automatic?'repair':step;
    if(!this.control({kind:retryKind,step:signal,nonce}))this.close();
  }
  reconnect(){
    if(!this.closed||this.retry||!this.issue||!this.control||this.disposed)return;
    if(!this.connected()){this.finishRetry('lost');return;}
    if(performance.now()<this.nextTry){this.finishRetry('busy');return;}
    this.nextTry=performance.now()+1000;
    void this.negotiate(this.host?'offer':'ask',crypto.randomUUID());
  }
  retrySignal(packet){
    if(!this.control||!this.connected()||packet?.kind!==retryKind||Object.keys(packet).length!==3||
       !Object.hasOwn(packet,'step')||!validId(packet.nonce))return;
    const {nonce,step}=packet;
    if(step==='decline'){
      if(this.retry?.nonce===nonce&&!this.channel)this.close('access');
      return;
    }
    if(!this.closed||!this.issue)return;
    if(this.host&&step==='ready'&&this.retry?.step==='offer'&&this.retry.nonce===nonce){
      if(this.retry.automatic&&!this.canRepair()){this.close('access');return;}
      void this.negotiate('create',nonce,nonce,this.retry.automatic);return;
    }
    if(this.host&&step==='ask'&&!this.retry&&performance.now()>=this.nextTry){
      this.nextTry=performance.now()+1000;
      void this.negotiate('offer',crypto.randomUUID(),nonce);
    }else if(!this.host&&(step==='offer'||step==='repair')&&(!this.retry&&performance.now()>=this.nextTry||this.retry?.step==='ask')){
      if(step==='repair'&&(!this.canRepair()||this.repair.attempts>=repairDelays.length))return;
      if(step==='repair')this.repair.attempts++;
      // If both sides click together the host's challenge wins.
      this.nextTry=performance.now()+1000;
      void this.negotiate('attach',nonce,nonce,step==='repair');
    }
  }
  send({channel,data,fast}){
    if(!this.channel||channel!==this.channel||!this.live()||typeof data!=='string'||data.length>256)return false;
    const lane=this.lanes.get(fast?snapshots:reliable);
    if(lane.bufferedAmount>4096){
      if(fast)return true; // Skip superseded motion. Native watchdog still applies.
      this.close();return false;
    }
    try{lane.send(data);return true;}catch{this.close();return false;}
  }
  dispose(){
    this.clearRepair();
    this.disposed=true;this.close();
  }
  close(issue='lost'){
    if(issue==='access')this.clearRepair();
    if(this.closed&&!this.retry)return;
    this.closed=true;
    try{this.sync();}catch{} // The room bridge can already be disposed.
    this.channel='';
    for(const lane of this.lanes.values()){
      lane.onclose=lane.onmessage=lane.onerror=lane.onopen=null;
      try{lane.close();}catch{} // Release the other lane independently.
    }
    this.lanes.clear();
    if(this.control)this.finishRetry(issue);
  }
}
