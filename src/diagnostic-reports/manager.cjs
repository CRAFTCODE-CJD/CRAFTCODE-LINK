'use strict';
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const reports=require('./reports.cjs');
const contract=require('./contract.cjs');
const version=s=>contract.version(s)?s:'0.0.0';
const clamp=(v,limit)=>Number.isInteger(v)&&v>=0?Math.min(limit,v):0;
const windowState=new Map([['window-focused','focused'],['window-blurred','blurred'],['window-hidden','hidden'],['window-visible','visible']]);
const networkState=new Map([['network-route-changed','route'],['network-reconnecting','reconnecting'],['network-rejoined','rejoined'],['closed','closed']]);

// One manager per local profile. No passive ring buffer, renderer-supplied
// paths or networking. All operations other than status are single-flight.
class DiagnosticsManager{
  constructor({profile,appVersion,openDirectory,initial=()=>[],activeRoom=()=>null,requestMedia=null,limit=reports.MAX,queueLimit=4096}){
    this.profile=profile;this.version=version(appVersion);this.openDirectory=openDirectory;this.initial=initial;
    this.activeRoom=activeRoom;this.requestMedia=requestMedia;
    this.limit=Math.max(4096,Math.min(limit,reports.MAX));this.queueLimit=Math.max(2,Math.min(queueLimit,4096));
    this.closed=false;this.switches=0;this.initialized=false;this.freeBytes=null;
    this.reset();
  }
  reset(){
    this.phase='idle';this.record=null;this.pendingMedia=null;this.error=null;this.exported=false;this.canClear=false;
    this.summary=reports.eventSummary();this.dropped=0;
  }
  status(error){
    const active=this.phase==='recording';
    const {elapsedMs,activity,...info}=this.summary.data;
    return {phase:this.phase,...info,activity:structuredClone(activity),elapsedMs:active?Math.floor(performance.now()-this.begin):elapsedMs,
      dropped:this.dropped,exported:this.exported,canClear:this.canClear&&!active&&this.phase!=='stopping',
      canExport:!!this.record&&['partial','ready'].includes(this.phase),freeBytes:this.freeBytes,error:error||this.error};
  }
  async free(){
    try{
      const {bavail,bsize}=await fs.statfs(this.profile);
      this.freeBytes=Math.floor(bavail*bsize/1048576)*1048576;
    }catch{this.freeBytes=null;}
  }
  async load(){
    this.reset();
    await this.free();
    await reports.prune(this.profile);
    const files=await reports.list(this.profile);
    this.canClear=files.length>0;
    const record=files.find(file=>!file.sha);
    if(record){
      const {info}=await reports.read(this.profile,record);
      const {complete,...stats}=info;
      this.record=record;this.summary.data=stats;this.dropped=stats.dropped;
      this.phase=complete?'ready':'partial';
      this.exported=files.some(file=>file.sha&&file.id===record.id);
    }
    this.initialized=true;
  }
  command(raw){
    if(!contract.commandValid(raw))return Promise.resolve(this.status('invalid'));
    const {op}=raw;
    if(this.closed)return Promise.resolve(this.status('unavailable'));
    if(op==='status'&&this.initialized)return Promise.resolve(this.status());
    if(this.phase==='stopping'&&op!=='status'&&op!=='stop')return Promise.resolve(this.status('busy'));
    if(this.operation){
      if(op==='status')return Promise.resolve(this.status());
      if(this.op===op&&['start','stop','export','clear'].includes(op))return this.operation;
      return Promise.resolve(this.status('busy'));
    }
    if(this.switches&&op!=='status')return Promise.resolve(this.status('busy'));
    this.op=op;
    this.operation=this.run(raw).catch(()=>{
      if(!this.initialized)this.phase='failed';
      return this.status(['open','clear','export'].includes(op)?op:'storage');
    }).finally(()=>{this.operation=null;this.op=null;});
    return this.operation;
  }
  async run({op,kind}){
    if(op==='open'){
      const folder=await reports.directory(this.profile,true);
      if(await this.openDirectory(folder))return this.status('open');
      return this.status();
    }
    if(!this.initialized&&op!=='clear'&&op!=='start')await this.load();
    if(op==='status')return this.status();
    if(op==='start'){
      if(this.phase!=='recording')await this.start();
    }else if(op==='marker'){
      if(this.phase!=='recording')return this.status('unavailable');
      if(!this.add('diagnostics.marker',{markerKind:kind}))return this.status(this.error||'busy');
    }else if(op==='stop'){
      await this.finish('user');
    }else if(this.phase==='recording'||this.phase==='stopping'){
      return this.status('busy');
    }else if(op==='clear'){
      await reports.prune(this.profile,true);
      this.reset();this.initialized=true;
    }else if(op==='export'){
      if(!this.status().canExport)return this.status('unavailable');
      await reports.save(this.profile,this.record);this.exported=true;this.error=null;
    }
    return this.status();
  }
  async start(){
    const folder=await reports.directory(this.profile,true);
    await reports.prune(this.profile,false,9);
    await this.free();
    if(this.closed||this.switches)return;
    const id=randomUUID(),started=Date.now(),name='LINK_DIAG_'+started+'_'+id+'.jsonl';
    const handle=await fs.open(path.join(folder,name),'wx',0o600);
    this.reset();this.initialized=true;this.record={id,started,name};this.canClear=true;
    this.handle=handle;this.phase='recording';this.begin=performance.now();this.instance=randomUUID();this.lastPanelMark=-Infinity;
    this.queue=[];this.writer=null;this.failure=false;this.grants=new Map();this.lastStatus=new Map();
    this.cpu=process.cpuUsage();this.cpuAt=this.begin;this.freeAt=this.begin;
    this.deliveryCounts=null;this.deliveryAt=this.begin;
    this.add('diagnostics.started',{version:this.version,
      platform:['win32','darwin','linux'].includes(process.platform)?process.platform:'other',
      arch:['x64','arm64','ia32'].includes(process.arch)?process.arch:'other',
      osBuild:clamp(Number(os.release().split('.')[2]),999999),electron:version(process.versions.electron),
      node:version(process.versions.node),maxBytes:this.limit});
    await this.writer;
    if(this.failure)return this.finish('limit');
    try{for(const value of this.initial())this.observe(value);}catch{this.dropped++;}
    if(this.phase!=='recording')return;
    this.pollMedia();
    this.timer=setInterval(()=>this.measure(),2000);this.timer.unref();
  }
  // A local, recording-scoped capability. Never expose report identifiers,
  // free text, recording controls or the export API to the game panel.
  panelMarker(){
    const instance=this.instance;
    const available=()=>!this.closed&&!this.switches&&!this.operation&&this.phase==='recording'&&this.instance===instance;
    if(!available())return null;
    return {id:instance,add:()=>{
      const now=performance.now();
      if(!available()||now-this.lastPanelMark<1200)return false;
      if(!this.add('diagnostics.marker',{markerKind:'OTHER'}))return false;
      this.lastPanelMark=now;
      return true;
    }};
  }
  // No packet, button, device or player identifiers cross this boundary.
  delivery(kind){
    if(this.phase!=='recording'||(kind!=='retries'&&kind!=='expired'&&kind!=='outOfOrder'))return;
    const counts=this.deliveryCounts??={retries:0,expired:0,outOfOrder:0};
    counts[kind]=Math.min(1000000,counts[kind]+1);
  }
  flushDelivery(){
    const counts=this.deliveryCounts;
    this.deliveryCounts=null;
    if(counts)this.add('play.delivery',counts);
  }
  add(event,fields,terminal=false){
    const flushing=event==='play.delivery'&&this.phase==='stopping';
    if(this.phase!=='recording'&&!terminal&&!flushing)return false;
    const row={schemaVersion:1,eventId:randomUUID(),processInstanceId:this.instance,sessionId:this.record.id,
      tsUtc:new Date().toISOString(),monotonicMs:Math.floor(performance.now()-this.begin),seq:this.summary.data.eventCount+1,
      severity:'info',event,category:contract.category(event),fields};
    if(!contract.validEvent(row)){this.dropped++;return false;}
    const line=JSON.stringify(row)+'\n',bytes=Buffer.byteLength(line);
    if(!terminal&&this.summary.data.bytes+bytes>this.limit-1024){
      this.dropped++;
      if(!flushing){this.error='limit';void this.finish('limit');}
      return false;
    }
    // Leave space for a focus change, input revocation or user marker when
    // disk IO stalls. Rejected periodic rows still count as dropped.
    const periodic=event==='play.delivery'||event==='play.response'||event==='resources.main'||event==='media.sample';
    // The last place is exclusively for the terminal row, including its
    // exact dropped counter, even when the backlog is at capacity.
    const reserve=periodic?Math.max(1,Math.min(32,Math.floor(this.queueLimit/4))):1;
    if(bytes>2048||!terminal&&this.queue.length>=this.queueLimit-reserve){this.dropped++;return false;}
    this.summary.note(row,bytes);this.queue.push(line);
    if(!this.writer)this.writer=this.drain();
    return true;
  }
  async drain(){
    try{
      while(this.queue.length)await this.handle.writeFile(this.queue.splice(0,64).join(''));
    }catch{
      this.failure=true;this.queue.length=0;this.error='storage';
      if(this.phase==='recording')void this.finish('limit');
    }finally{this.writer=null;}
  }
  finish(reason){
    if(this.phase==='stopping')return this.finishing;
    if(this.phase!=='recording')return;
    this.phase='stopping';this.pendingMedia=null;clearInterval(this.timer);
    this.grants.clear();this.lastStatus.clear();
    this.finishing=this.finalize(reason);
    return this.finishing;
  }
  async finalize(reason){
    try{
      if(!this.failure)this.flushDelivery();
      if(!this.failure)this.add('diagnostics.stopped',{complete:!['limit','renderer'].includes(reason),droppedEventCount:this.dropped,reason},true);
      await this.writer;
      await this.handle.sync();
    }catch{this.failure=true;}
    finally{
      try{await this.handle.close();}catch{this.failure=true;}
      this.handle=null;
    }
    if(this.failure){
      try{
        const {info}=await reports.read(this.profile,this.record);
        const {complete,...stats}=info;
        this.summary.data=stats;this.dropped=stats.dropped;this.phase='partial';
      }catch{this.phase='failed';this.record=null;}
      this.error='storage';
    }else this.phase=['limit','renderer'].includes(reason)?'partial':'ready';
  }
  async boundary(run,reason='profile'){
    this.switches++;
    try{
      if(this.operation)await this.operation;
      await this.finish(reason);
      return await run?.();
    }finally{this.switches--;}
  }
  close(){this.closed=true;return this.boundary(null,'exit');}
  // One opaque ticket outstanding, valid only for this recording and room.
  // Never send raw RTC stats, addresses or participant identifiers via IPC.
  pollMedia(){
    if(!this.requestMedia||this.phase!=='recording')return;
    const previous=this.pendingMedia;
    this.pendingMedia=null;
    try{
      const generation=this.activeRoom();
      if(generation==null)return;
      if(previous?.generation===generation)this.dropped++;
      this.pendingMedia={generation,ticket:randomUUID()};
      this.requestMedia(this.pendingMedia.ticket);
    }catch{this.pendingMedia=null;this.dropped++;}
  }
  media(raw){
    const pending=this.pendingMedia;
    if(this.phase!=='recording'||!pending||pending.ticket!==raw?.ticket)return false;
    this.pendingMedia=null;
    if(pending.generation!==this.activeRoom())return false;
    if(!contract.validMedia(raw)){this.dropped++;return false;}
    return this.add('media.sample',raw.sample);
  }
  measure(){
    if(this.phase!=='recording')return;
    this.pollMedia();
    try{
      const cpu=process.cpuUsage(),at=performance.now();
      this.add('resources.main',{rssMiB:Math.round(process.memoryUsage.rss()/1048576),
        cpuMs:Math.round((cpu.user+cpu.system-this.cpu.user-this.cpu.system)/1000),intervalMs:Math.round(at-this.cpuAt)});
      this.cpu=cpu;this.cpuAt=at;
      if(at-this.deliveryAt>=30000){this.deliveryAt=at;this.flushDelivery();}
      if(at-this.freeAt>=10000){this.freeAt=at;void this.free();}
    }catch{this.dropped++;}
  }
  transition(event,fields){
    const key=JSON.stringify(fields);
    if(this.lastStatus.get(event)!==key&&this.add(event,fields))this.lastStatus.set(event,key);
  }
  observe(value){
    if(this.phase!=='recording')return;
    try{
      const type=value?.type;
      if(windowState.has(type))this.transition('ui.window',{state:windowState.get(type)});
      else if(type==='window-recovery'){
        const crash=value.state==='renderer'||value.state==='gpu';
        this.add('ui.recovery',{state:value.state,reason:crash?(contract.processReason(value.reason)?value.reason:'unknown'):null});
      }
      else if(networkState.has(type))this.add('network.change',{state:networkState.get(type)});
      else if(type==='release-updated')this.transition('update.state',{phase:value.state.phase});
      else if(type==='room-state')this.transition('room.state',{connected:value.connected===true,sharing:value.sharing===true});
      else if(type==='play-device')this.add('play.device',{mappedPad:value.mappedPad,text:value.text});
      else if(type==='play-status'&&value.snapshot)this.play(value.snapshot);
    }catch{this.dropped++;}
  }
  play({peers,sharing,overlay,reason,game}){
    if(!Array.isArray(peers)||peers.length>64)return;
    if(game){
      // Never pass a game snapshot, its host identifier or transition ticket
      // to the recorder. Only the local role and aggregate count are relevant.
      const role=peers.some(p=>p.gameRole==='host')?'host':peers.some(p=>p.gameRole==='guest')?'guest':
        peers.some(p=>p.gameRole==='viewer')?'viewer':'unknown';
      this.transition('play.host',{phase:game.phase,role,proposals:peers.filter(p=>p.proposed===true).length});
    }
    this.transition('play.status',{sharing:sharing===true,peers:peers.length,requests:peers.filter(p=>p.request).length,
      overlay:!overlay?'off':['ready','unavailable','waiting'].includes(overlay)?overlay:'other'});
    // Every snapshot repeats the last heartbeat of every active seat.
    // Budget about two rows per two seconds across the room. Keep the
    // first reply after activation, even for an immediately resumed seat.
    const responding=peers.filter(p=>p.phase==='active'&&Number.isInteger(p.responseMs)).length;
    const period=2000*Math.ceil(responding/2),at=performance.now();
    const next=new Map();
    for(const peer of peers){
      const {slot,phase,mode,cause,responseMs}=peer;
      if(!contract.seat(slot)||!contract.mode(mode)||!contract.phase(phase))continue;
      const previous=this.grants.get(slot);
      const changed=previous?.phase!==phase||previous?.mode!==mode;
      if(changed){
        this.add('play.grant.transition',{slot,mode,from:previous?.phase||'none',to:phase,
          reason:!cause?'none':contract.reason(cause)?cause:'unknown'});
      }
      let measuredAt=changed?null:previous.measuredAt;
      if(phase==='active'&&Number.isInteger(responseMs)&&(measuredAt==null||at-measuredAt>=period)&&
         this.add('play.response',{slot,heartbeatMs:clamp(responseMs,60000)}))measuredAt=at;
      next.set(slot,{phase,mode,measuredAt});
    }
    for(const [slot,old] of this.grants){
      if(!next.has(slot))this.add('play.grant.transition',{slot,mode:old.mode,from:old.phase,to:'none',reason:contract.reason(reason)?reason:'unknown'});
    }
    this.grants=next;
  }
}
module.exports={DiagnosticsManager};
