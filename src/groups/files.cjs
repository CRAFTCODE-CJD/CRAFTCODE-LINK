'use strict';
const fs=require('node:fs/promises');
const {setTimeout:delay}=require('node:timers/promises');
const {PREVIOUS_MAX}=require('../files/attachment-meta.cjs');
const {ShelfStorage,BLOCK,MAX:LIMIT}=require('../files/storage.cjs');
const {GroupBlobs,entries,validMeta,uuid,MAX,GROUP_MAX,COUNT,invalid}=require('./file-blobs.cjs');
const {FileWire,lost}=require('../files/file-wire.cjs');
const {tr}=require('../native-language.cjs');
const {MAX_CLIP,mediaType,digest,readPreviewBytes}=require('../files/chat-media.cjs');
const {GroupFileHandoff}=require('./file-handoff.cjs');
const {GroupBlockReader}=require('./block-reader.cjs');
const {fileIdentity}=require('../files/saved-download.cjs');
const {GroupRecovery,LIVE_BLOCK,liveMeta,match,validOffer}=require('./recovery.cjs');
const {staff,member,key}=require('./model.cjs');
const allowedPublisher=(view,channel,person)=>{
  const c=view?.channels.find(c=>c.id===channel&&c.type==='text');
  return !!c&&(c.largePublish!=='staff'||staff(member(view,person)));
};
function unpack(value,length){
  if(typeof value!=='string'||value.length!==4*Math.ceil(length/3))throw invalid();
  const b=Buffer.from(value,'base64');if(b.length!==length||b.toString('base64')!==value)throw invalid();return b;
}
function metadata(m){return {id:m.id,name:m.name,size:m.size,sha:m.sha};}
const rate=t=>t?.started?Math.round((t.done-(t.initial||0))*1000/Math.max(1,performance.now()-t.started)):0;

class GroupFiles{
  constructor(groups,io){
    this.groups=groups;this.io=io;this.tasks=new Map();this.saved=new Map();this.recent=new Map();this.generation=0;this.changedGroups=new Map();this.work=new Set();this.previews=0;
    this.reader=new GroupBlockReader();this.live=new Map();this.relay=new GroupBlockReader();
    this.recovery=new GroupRecovery(this);
    this.blobs=new GroupBlobs(io.directory,()=>groups.s.profile.device,(id,bucket,file)=>{
      const r=groups.records.get(id);
      if(bucket!=='data')return r?.move?.side==='candidate'&&r.move.token===bucket;
      // After the old server's durable fence, its private backup is still
      // required until the new owner acknowledges actual activation.
      if(r?.move?.side==='retired')return true;
      const g=r?.group||r?.move?.staged;
      return !!g&&entries(g).some(row=>row.file.id===file);
    });
    this.wire=new FileWire('group-file',link=>groups.fileAllowed(link),(l,op,args)=>this.remote(l,op,args),undefined,
      (link,op,a)=>{
        if(op==='read')this.readable(a.group,a.channel,link.card.id,a.file);
        if(op==='source')this.sourceTask(link,a);
        if(op==='live-source')this.liveSource(link,a);
        if(op==='list')this.auth(a.group,a.channel,link.card.id);
        return true;
      },()=>groups.s.fileBudget);
    this.handoff=new GroupFileHandoff(this);
  }
  start(){this.recovery.retry.clear();this.wake();}
  wake(){this.recovery.wake();}
  clearDownloads(){return this.recovery.clearDownloads();}
  clearChannel(group,channel){
    for(const row of this.recovery.records.values())if(row.group===group&&row.channel===channel)this.recovery.release(row);
    for(const t of this.tasks.values())if(t.group===group&&t.channel===channel)
      this.track(this.cancelTask(t)).catch(()=>{});
  }
  auth(group,channel,person){
    const g=this.groups.authority(group);
    if(!g||!this.groups.access(group,channel,person,'text'))throw invalid();
    return g;
  }
  ownerLink(id){
    const host=this.groups.host(id);
    const l=host&&this.groups.link(host.owner,host.device);
    if(!l||!this.groups.fileAllowed(l))throw lost();return l;
  }
  announce(group,channel,removed){
    this.changed(group,channel);
    const g=this.groups.authority(group);
    for(const m of g?.members||[]){
      if(!this.groups.access(group,channel,m.id,'text'))continue;
      for(const link of this.groups.s.linksTo(m.id))if(link.largeGroupFiles&&this.groups.fileAllowed(link))
        this.wire.request(link,'live-change',{group,channel,...(removed?{removed}:{})}).catch(()=>{});
    }
  }
  keep(t,restored=false){
    if(this.live.has(t.meta.id)||this.live.size>=16)throw invalid();
    if(!restored)this.recovery.grant(t);
    clearTimeout(t.timer);
    if(this.tasks.get(t.meta.id)===t)this.tasks.delete(t.meta.id);
    this.live.set(t.meta.id,t);
    if(t.ownerUpload)this.announce(t.group,t.channel);else this.changed(t.group,t.channel);
  }
  async drop(t,preserve=false){
    if(this.live.get(t.meta.id)!==t)return;
    if(!preserve)this.recovery.forget(this.recovery.get('share',t.meta.id));
    this.live.delete(t.meta.id);this.changed(t.group,t.channel);t.controller.abort(lost());
    if(t.ownerUpload&&this.groups.active)this.announce(t.group,t.channel,preserve?undefined:t.meta.id);
    const download=this.tasks.get(t.meta.id);
    if(download?.status==='downloading'&&download.group===t.group&&download.channel===t.channel)
      await this.cancelTask(download,preserve?'reconnecting':'failed');
    if(!preserve&&t.link&&this.groups.fileAllowed(t.link))this.wire.request(t.link,'live-stop',{group:t.group,channel:t.channel,file:t.meta.id}).catch(()=>{});
    await t.shelf?.close();
  }
  checkLive(t){
    if(!t||this.live.get(t.meta.id)!==t||!this.transferContext(t)||t.link&&!this.groups.fileAllowed(t.link))throw lost();
    if(t.ownerUpload)this.auth(t.group,t.channel,t.author);
  }
  liveSource(link,a){
    const t=this.live.get(a.file);
    if(!Number.isSafeInteger(a.pos)||a.pos<0||a.pos%LIVE_BLOCK||!match(t,a)||a.pos>=t.meta.size||t.ownerUpload||t.link!==link||!t.shelf)throw invalid();
    this.checkLive(t);return t;
  }
  // All group transfers share one budget on this device. Pace requests as
  // well as replies so that a viewer can protect their own incoming media.
  async mediaSlot(signal){
    const s=this.groups.s,v=s.voiceChannels;
    const kib=s.preferFiles===true?0:s.library?.streaming?256:s.roomInfo?.()||v?.rooms?.size||v?.local||v?.preparing?512:0;
    if(!kib){this.nextBlock=0;return;}
    const now=performance.now(),at=Math.max(now,this.nextBlock||0);
    // Reserve room in the RPC timeout for both legs of a relayed download.
    // A very busy source can be retried from the last checkpoint.
    if(at-now>3500)throw lost();
    this.nextBlock=at+LIVE_BLOCK*1000/(kib*1024);
    if(at>now)await delay(at-now,undefined,{signal});
  }
  async liveBlock(t,pos,person){
    const {group,channel,meta}=t;
    if(!Number.isSafeInteger(pos)||pos<0||pos>=meta.size||pos%LIVE_BLOCK)throw invalid();
    this.readable(group,channel,person,meta.id);
    await this.mediaSlot(t.controller.signal);
    this.checkLive(t);this.readable(group,channel,person,meta.id);
    const bytes=t.shelf?await t.shelf.readBytes(meta.id,pos,LIVE_BLOCK):
      await this.relay.request(t.link,t.controller.signal,async()=>{
        const budget=this.groups.s.fileBudget;
        if(budget?.limit)await budget.wait(Math.min(LIVE_BLOCK,meta.size-pos),t.controller.signal);
        this.readable(group,channel,person,meta.id);
        const value=await this.wire.request(t.link,'live-source',{group,channel,file:meta.id,pos},t.controller.signal);
        return unpack(value,Math.min(LIVE_BLOCK,meta.size-pos));
      });
    this.checkLive(t);this.readable(group,channel,person,meta.id);return bytes;
  }
  readable(group,channel,person,file){
    const t=this.live.get(file);
    if(t?.ownerUpload&&match(t,{group,channel,file})){
      this.auth(group,channel,person);this.checkLive(t);return t.meta;
    }
    const row=entries(this.auth(group,channel,person)).find(row=>row.channel===channel&&row.file.id===file);
    if(!row)throw invalid();return row.file;
  }
  validTask(t){
    if(this.tasks.get(t.meta.id)!==t || t.cancelled || t.generation!==this.generation || this.groups.s.paused||this.groups.s.strict)throw lost();
    if(t.live&&!this.transferContext(t))throw lost();
    if(t.link&&!this.groups.fileAllowed(t.link))throw lost();
    if(t.link&&!t.ownerUpload){
      const record=this.groups.records.get(t.group);
      if(!record?.view||record.move||record.view.transferring||record.owner!==t.link.card.id||record.device!==t.link.card.device||
        !record.view.channels.some(c=>c.id===t.channel&&c.type==='text'))throw lost();
    }
  }
  sourceTask(link,args){
    const task=this.tasks.get(args.file);
    if(!match(task,args)||!task.shelf||task.ownerUpload||link!==task.link||task.status==='downloading')throw invalid();
    this.validTask(task);return task;
  }
  async remoteBlock(task,op,pos,step=BLOCK){
    if(task.live)await this.mediaSlot(task.controller.signal);
    const budget=this.groups.s.fileBudget;
    if(budget?.limit)await budget.wait(Math.min(step,task.meta.size-pos),task.controller.signal);
    this.validTask(task);
    if(task.ownerUpload)this.auth(task.group,task.channel,task.author);
    return this.wire.request(task.link,op,{group:task.group,channel:task.channel,file:task.meta.id,pos},task.controller.signal)
      .then(value=>unpack(value,Math.min(step,task.meta.size-pos)));
  }
  track(job){
    this.work.add(job);const finished=()=>this.work.delete(job);job.then(finished,finished);return job;
  }
  add(t){
    if(this.tasks.size>=16||this.tasks.has(t.meta.id))throw invalid();
    const r=this.groups.records.get(t.group);
    t.done=0;t.time=Date.now();t.generation=this.generation;t.scopeEpoch=r?.epoch;t.scopeOwner=r?.owner;t.scopeDevice=r?.device;t.controller=new AbortController();this.tasks.set(t.meta.id,t);
    t.timer=setInterval(()=>{
      if(performance.now()-(t.lastProgress??t.created)>=600000)this.cancelTask(t,'failed').catch(()=>{});
    },60000);t.created=performance.now();t.timer.unref();
    this.changed(t.group,t.channel);return t;
  }
  changed(group,channel){
    let channels=this.changedGroups.get(group);
    if(!channels){channels=new Set();this.changedGroups.set(group,channels);}
    channels.add(channel);
    if(!this.notifyTimer){this.notifyTimer=setTimeout(()=>{
      this.notifyTimer=null;const updates=this.changedGroups;this.changedGroups=new Map();
      for(const [id,channels] of updates)for(const channel of channels)this.groups.filesChanged(id,channel);
    },180);this.notifyTimer.unref();}
  }
  async cancelTask(t,status='cancelled'){
    if(!t)return;
    if(t.live&&t.running){
      if(!t.interrupted||status==='cancelled')t.interrupted=status;
      t.cancelled=true;t.controller.abort(lost());
      // Interrupting the last block also interrupts the disk hash. Mark the
      // partial as suspended before the storage layer handles that rejection.
      if(t.finalizing&&t.resume&&['paused','reconnecting'].includes(t.interrupted))
        t.suspension??=t.shelf.suspend(t.file).catch(()=>{});
      await t.finished.promise;
      return;
    }
    if(!t.cancelled&&t.generation===this.generation){
      const key=[t.group,t.channel,t.meta.id].join('/');
      this.recent.delete(key);
      if(this.recent.size>=100)this.recent.delete(this.recent.keys().next().value);
      this.recent.set(key,{group:t.group,channel:t.channel,meta:metadata(t.meta),author:t.author,done:t.done,ownerUpload:t.ownerUpload,scopeEpoch:t.scopeEpoch,scopeOwner:t.scopeOwner,scopeDevice:t.scopeDevice,
        direction:t.status==='downloading'||t.ownerUpload&&t.author!==this.groups.s.me?.id?'in':'out',status,time:t.time});
    }
    if(t.ownerUpload&&t.status==='offered'&&liveMeta(t.meta)&&t.link)
      this.wire.request(t.link,'live-stop',{group:t.group,channel:t.channel,file:t.meta.id}).catch(()=>{});
    t.cancelled=true;t.controller.abort(lost());clearTimeout(t.timer);if(!t.running&&this.tasks.get(t.meta.id)===t)this.tasks.delete(t.meta.id);
    await t.shelf?.close();this.changed(t.group,t.channel);
  }
  transferContext(t){
    if(t.publisher&&this.groups.s.blocked?.(t.publisher))return null;
    const r=this.groups.records.get(t.group),me=this.groups.s.me?.id;
    if(!r||!me||r.move||!this.groups.active||r.epoch!==t.scopeEpoch||r.owner!==t.scopeOwner||r.device!==t.scopeDevice)return null;
    const local=this.groups.mine(r),view=local?r.group:r.view;
    if(!view||view.transferring||!local&&!this.groups.friend(r.owner))return null;
    const channel=view.channels.find(c=>c.id===t.channel&&c.type==='text');
    if(!channel||local&&!this.groups.access(t.group,t.channel,me,'text'))return null;
    if(t.ownerUpload&&t.author!==me&&(!local||!this.groups.access(t.group,t.channel,t.author,'text')))return null;
    if((t.kind==='share'||t.ownerUpload&&liveMeta(t.meta))&&!allowedPublisher(view,t.channel,t.author))return null;
    return {location:(r.name||view.name||'')+' · '+channel.name,local,online:local||!!this.groups.link(r.owner,r.device)};
  }
  transferSnapshot(){
    if(this.groups.s.paused||this.groups.s.strict)return [];
    const rows=[],active=new Set();
    const append=(t,status,actions,bytesPerSecond=0)=>{
      const context=this.transferContext(t);if(!context)return;
      rows.push({scope:'group',group:t.group,channel:t.channel,id:t.meta.id,name:t.meta.name,location:context.location,size:t.meta.size,
        ...(t.verifying?{verified:t.verified||0,verifyTotal:t.done}:{}),
        done:t.done,rate:bytesPerSecond,status,direction:t.direction||(t.status==='downloading'||t.ownerUpload&&t.author!==this.groups.s.me.id?'in':'out'),actions,time:t.time});
    };
    for(const t of this.tasks.values()){
      if(t.cancelled)continue;
      const key=[t.group,t.channel,t.meta.id].join('/');active.add(key);
      try{this.validTask(t);}catch{continue;}
      const actions=t.live&&t.resume?['pause','cancel']:['cancel'];
      if(t.ownerUpload&&t.status==='offered'&&t.author!==this.groups.s.me.id)actions.unshift('accept');
      const currentRate=Number.isFinite(t.lastProgress)&&performance.now()-t.lastProgress<4000?rate(t):0;
      append(t,t.verifying?'preparing':t.status==='downloading'?'receiving':t.status==='uploading'?(t.ownerUpload&&t.author!==this.groups.s.me.id?'receiving':'sending'):t.status,actions,currentRate);
    }
    for(const row of this.recovery.records.values()){
      if(row.kind!=='download'||this.tasks.has(row.meta.id))continue;
      active.add([row.group,row.channel,row.meta.id].join('/'));
      append({...row,direction:'in',done:row.claim.offset},row.paused?'paused':'reconnecting',['resume','cancel']);
    }
    for(const [key,t] of this.recent){
      if(active.has(key))continue;
      const context=this.transferContext(t);if(!context){this.recent.delete(key);continue;}
      const saved=t.status==='saved'&&this.saved.has(key);
      // Reveal still revalidates the file's metadata and membership in the existing command.
      if(t.status==='saved'&&!saved){this.recent.delete(key);continue;}
      const visible=saved && (!context.local||this.live.get(t.meta.id)?.group===t.group||entries(this.groups.authority(t.group)).some(row=>row.channel===t.channel&&row.file.id===t.meta.id));
      append(t,t.status,visible&&context.online?['reveal']:[]);
    }
    return rows;
  }
  permissionsChanged(group){
    for(const row of this.recovery.records.values())if(row.group===group&&!this.transferContext(row))this.recovery.release(row);
    for(const t of this.live.values())if(t.group===group){
      try{this.checkLive(t);}catch{void this.drop(t);}
    }
    for(const [key,row] of this.recent)if(row.group===group&&!this.transferContext(row))this.recent.delete(key);
    for(const task of this.tasks.values()){
      if(task.group!==group||task.cancelled)continue;
      try{
        this.validTask(task);
        if(task.ownerUpload){
          const g=this.auth(group,task.channel,task.author);
          if(liveMeta(task.meta)&&!allowedPublisher(g,task.channel,task.author))throw invalid();
        }
        else if(!task.link)this.readable(group,task.channel,task.author,task.meta.id);
      }catch{this.cancelTask(task).catch(()=>{});}
    }
  }
  reserve(g,m){
    const files=entries(g).map(r=>r.file);
    for(const t of this.tasks.values())if(t.ownerUpload&&t.group===g.id&&t.meta.size<=MAX)files.push(t.meta);
    if(Object.values(g.messages).some(rows=>rows.some(r=>r.nonce===m.id))||files.some(f=>f.id===m.id)||files.length>=COUNT||files.reduce((n,f)=>n+f.size,m.size)>GROUP_MAX)
      throw Error(tr('Достигнут предел хранилища файлов группы.'));
  }
  listed(g,channel,person,large=true){
    const rows=entries(g).filter(r=>r.channel===channel).map(r=>({...r.file,author:r.author,canWithdraw:person===r.author||
      g.owner===person||g.members.some(m=>m.id===person&&m.role==='admin')}));
    if(large)for(const t of this.recovery.records.values()){
      if(t.kind!=='share'||!t.ownerUpload||t.group!==g.id||t.channel!==channel||!this.transferContext(t))continue;
      const source=this.live.get(t.meta.id);
      if(source)this.checkLive(source);
      rows.push({...metadata(t.meta),live:true,sourceOnline:!!source,caption:t.caption,time:t.time,author:t.author,
        canWithdraw:person===t.author||person===g.owner||g.members.some(m=>m.id===person&&m.role==='admin')});
    }
    return rows;
  }
  async remoteList(group,channel){
    const link=this.ownerLink(group),rows=[],generation=this.generation;
    for(let page=0;page<COUNT+16;page++){
      const part=await this.wire.request(link,'list',{group,channel,offset:rows.length});
      const current=this.groups.records.get(group);
      if(this.generation!==generation||!this.groups.active||!this.groups.fileAllowed(link)||
        current?.owner!==link.card.id||current.device!==link.card.device||current.move||
        current.view?.transferring||!current.view?.channels.some(c=>c.id===channel&&c.type==='text'))throw lost();
      const chunk=Array.isArray(part)?part:part?.rows;
      if(!Array.isArray(chunk)||rows.length+chunk.length>COUNT+16)throw invalid();
      rows.push(...chunk);
      if(Array.isArray(part))return rows;
      if(!chunk.length||part.next!==rows.length)throw invalid();
    }
    throw invalid();
  }
  async list(group,channel){
    const me=this.groups.s.me.id,local=this.groups.authority(group);
    const rows=local?this.listed(this.auth(group,channel,me),channel,me):await this.remoteList(group,channel);
    if(!Array.isArray(rows)||rows.length>COUNT+16)throw invalid();
    const result=new Map();
    for(const m of rows){
      if(result.has(m?.id)||!key(m?.author)||m.live!==undefined&&m.live!==true||
        m.sourceOnline!==undefined&&typeof m.sourceOnline!=='boolean')throw invalid();
      if(!(m?.live===true?liveMeta(m)&&typeof m.caption==='string'&&m.caption.length<=1024&&Number.isSafeInteger(m.time)&&m.time>0&&m.time<=8640000000000000:validMeta(m))||typeof m.author!=='string')throw invalid();
      if(m.live&&this.groups.s.blocked?.(m.author))continue;
      const saved=this.saved.get([group,channel,m.id].join('/')),t=this.tasks.get(m.id),down=match(t,{group,channel,file:m.id})&&t.status==='downloading';
      const pending=this.recovery.get('download',m.id),source=this.recovery.get('share',m.id);
      const claim=match(pending,{group,channel,file:m.id})&&validOffer(pending,m)?pending:null;
      const online=!m.live||m.sourceOnline!==false;
      const status=down?t.verifying?'preparing':'downloading':claim?claim.paused?'paused':'reconnecting':saved?'saved':online?'available':'offline';
      result.set(m.id,{...metadata(m),...(m.live===true?{live:true,sourceOnline:online,caption:m.caption,time:m.time}:{}),author:m.author,status,done:down?t.done:claim?claim.claim.offset:saved?m.size:0,
        ...(down&&t.verifying?{verified:t.verified||0,verifyTotal:t.done}:{}),
        canDownload:online&&!claim&&!down&&!(m.live&&source?.path),canReveal:!!saved,canWithdraw:m.canWithdraw===true,
        canCancel:!!(down||claim),canPause:!!(down&&t.resume),canResume:!!(!down&&claim&&(online||claim.paused)),bytesPerSecond:down&&!t.verifying?rate(t):0});
    }
    for(const t of this.tasks.values())if(t.group===group&&t.channel===channel&&!result.has(t.meta.id))
      result.set(t.meta.id,{...t.meta,author:t.author,status:t.status,done:t.done,bytesPerSecond:rate(t),canCancel:true,canAccept:t.ownerUpload&&t.status==='offered'&&t.author!==me});
    for(const t of this.recovery.records.values())if(t.kind==='share'&&!t.ownerUpload&&t.group===group&&t.channel===channel&&!result.has(t.meta.id))
      result.set(t.meta.id,{...metadata(t.meta),author:t.author,status:'offered',canWithdraw:true});
    return [...result.values()];
  }
  async offer(group,channel,selection,caption=''){
    const generation=this.generation,me=this.groups.s.me.id;
    const own=this.groups.authority(group);let link;
    if(own)this.auth(group,channel,me);else link=this.ownerLink(group);
    const file=selection||{filename:await this.io.choose()};if(!file.filename&&!file.bytes)return;
    if(generation!==this.generation||this.groups.s.me.id!==me)throw lost();
    const shelf=new ShelfStorage(this.io.downloads());let t;
    try{
      const size=file.filename?(await fs.stat(file.filename)).size:0;
      if(size>MAX&&!allowedPublisher(own||this.groups.records.get(group)?.view,channel,me))
        throw Error(tr('Только владелец и администраторы могут публиковать большие файлы в этом канале.'));
      if(size>LIMIT)throw Error(tr('Максимальный размер файла — 256 ГиБ.'));
      if(size>MAX&&!own&&(!link.largeGroupFiles||size>PREVIOUS_MAX&&!link.extendedFiles))throw Error(tr('Владельцу группы нужно обновить LINK для больших файлов.'));
      const m=file.filename?await shelf.offerSelection(file.filename,LIMIT,this.io.checks,selection?.draft):shelf.memory(file.name,file.bytes);
      if(generation!==this.generation||this.groups.s.me.id!==me)throw invalid();
      if(m.size>MAX){
        if(!file.filename||typeof caption!=='string'||caption.length>1024)throw invalid();
        if(own)this.auth(group,channel,me);else if(link!==this.ownerLink(group)||!link.largeGroupFiles||m.size>PREVIOUS_MAX&&!link.extendedFiles)throw lost();
        const live={group,channel,meta:m,caption,author:me,ownerUpload:!!own,shelf,link,time:Date.now()};
        live.identity=fileIdentity(await shelf.sources.get(m.id).stat({bigint:true}));
        if(generation!==this.generation||this.groups.s.me.id!==me)throw lost();
        if(own)this.auth(group,channel,me);else if(link!==this.ownerLink(group))throw lost();
        const r=this.groups.records.get(group);
        if(!allowedPublisher(r.group||r.view,channel,me))throw invalid();
        Object.assign(live,{scopeEpoch:r.epoch,scopeOwner:r.owner,scopeDevice:r.device,controller:new AbortController()});
        this.keep(live);
        if(link)try{await this.wire.request(link,'live-offer',{group,channel,meta:m,caption});}
        catch(error){await this.drop(live);throw error;}
        return;
      }
      if(own)this.reserve(this.auth(group,channel,me),m);else if(link!==this.ownerLink(group))throw lost();
      t=this.add({group,channel,author:me,meta:m,caption,ownerUpload:!!own,shelf,link,status:own?'uploading':'offered'});
      if(own)await this.track(this.storeUpload(t));
      else await this.wire.request(link,'offer',{group,channel,meta:m,...(caption?{caption}:{})});
    }catch(error){await this.cancelTask(t,'failed');await shelf.close();throw error;}
  }
  async storeUpload(t){
    const {group,channel,author,meta:m}=t;let w,committed=false;
    t.status='uploading';t.started=performance.now();t.running=true;this.changed(group,channel);
    try{
      this.validTask(t);this.auth(group,channel,author);
      w=await this.blobs.begin(group,m);
      const read=pos=>t.shelf?t.shelf.readBytes(m.id,pos,BLOCK):this.remoteBlock(t,'source',pos);
      for await(const {pos,bytes} of this.reader.blocks(m.size,false,t.link,t.controller.signal,read)){
        this.validTask(t);this.auth(group,channel,author);
        await this.blobs.write(w,pos,bytes);t.done=w.pos;t.lastProgress=performance.now();this.changed(group,channel);
      }
      this.validTask(t);this.auth(group,channel,author);await this.blobs.finish(w);
      this.validTask(t);this.auth(group,channel,author);
      await this.groups.appendFile(group,channel,author,m.id,metadata(m),t.caption);committed=true;
    }finally{
      t.controller.abort(lost());
      if(w && !committed)await this.blobs.abort(w);
      if(t.link)this.wire.request(t.link,'released',{group,channel,file:m.id}).catch(()=>{});
      t.running=false;
      await this.cancelTask(t,committed?'published':'failed');
    }
  }
  async download(group,channel,file,resume){
    const me=this.groups.s.me.id,local=this.groups.authority(group),generation=this.generation;
    const r=(await this.list(group,channel)).find(m=>m.id===file);
    if(this.generation!==generation||!this.groups.active||this.groups.s.me?.id!==me)throw lost();
    if(resume){
      this.recovery.check(resume);
      if(!validOffer(resume,r)){
        await this.recovery.removeDownload(resume);throw invalid();
      }
      if(!r.sourceOnline)return;
    }else if(!r?.canDownload||this.recovery.get('download',file))throw invalid();
    const link=local?null:this.ownerLink(group),shelf=new ShelfStorage(this.io.downloads(),this.io.journal?.());
    const live=!!r.live;
    const t=this.add({group,channel,author:me,meta:metadata(r),link,shelf,status:'downloading',running:true,
      live,publisher:live?r.author:undefined,finished:Promise.withResolvers(),started:performance.now()});
    const check=()=>{
      this.validTask(t);
      if(local)this.readable(group,channel,me,file);
    };
    let completed=false,network=false;
    try{
      check();
      if(live&&shelf.journal)await this.recovery.begin(t,r,resume,check);
      else t.file=await shelf.begin(r,'Group-'+group);
      check();
      const read=async pos=>{
        if(link)return this.remoteBlock(t,'read',pos,live?LIVE_BLOCK:BLOCK);
        check();if(live)return this.liveBlock(this.live.get(file),pos,me);
        return r.size?this.blobs.read(group,r,pos):Buffer.alloc(0);
      };
      network=true;
      for await(const {pos,bytes} of this.reader.blocks(r.size,true,link,t.controller.signal,read,live?LIVE_BLOCK:BLOCK,t.done)){
        network=false;
        check();t.finalizing=pos+bytes.length===t.meta.size;
        const wrote=await shelf.putBytes(t.file,pos,bytes,check);
        t.finalizing=false;
        t.done=wrote.pos;t.lastProgress=performance.now();this.changed(group,channel);
        if(wrote.done){
          if(this.saved.size>=256)this.saved.delete(this.saved.keys().next().value);
          this.saved.set([group,channel,file].join('/'),wrote.path);completed=true;break;
        }
        if(t.resume){
          t.hash.update(bytes);
          if(t.done-t.resume.claim.offset>=4*1024**2)await this.recovery.checkpoint(t);
        }
        network=true;
      }
    }catch(error){
      if(!t.resume||!t.interrupted&&!network)throw error;
      // A disappearing source may leave the recipient's link to the host intact.
      // Keep only verified bytes, then ask for the current host listing again.
      t.interrupted??='reconnecting';
    }finally{
      try{
        await t.suspension;
        let retain=false;
        if(!completed&&t.resume&&['paused','reconnecting'].includes(t.interrupted)){
          try{
            await this.recovery.checkpoint(t,t.interrupted==='paused');
            retain=this.recovery.get('download',file)===t.resume&&['paused','reconnecting'].includes(t.interrupted);
          }catch{/* Preserve the previous synchronized prefix if the disk is unavailable. */
            retain=this.recovery.get('download',file)===t.resume&&t.interrupted==='reconnecting';
          }
        }
        if(retain){
          await shelf.close(t.resume.claim.token);
          this.recovery.retry.set(t.resume.key,Date.now()+1500);
        }else if(t.resume){
          this.recovery.forget(t.resume);
          if(!completed){await shelf.close();await this.recovery.removeDownload(t.resume);}
        }
      }finally{
        t.running=false;
        try{await this.cancelTask(t,completed?'saved':t.interrupted||'failed');}
        finally{t.finished.resolve();}
      }
    }
  }
  async remote(l,op,a){
    if(op.startsWith('move-'))return this.handoff.receive(l,op,a);
    const {group,channel,file,pos}=a,person=l.card.id;
    if(!uuid(group)||!uuid(channel)||!['list','offer','live-offer','live-change'].includes(op)&&!uuid(file))throw invalid();
    if(op==='live-change'||op==='live-probe'){
      const rec=this.groups.records.get(group);
      if(!rec?.view||rec.move||rec.owner!==person||rec.device!==l.card.device||
        !rec.view.channels.some(c=>c.id===channel&&c.type==='text'))throw invalid();
      if(op==='live-probe')return !!match(this.recovery.get('share',file),a);
      if(uuid(a.removed)){
        const row=this.recovery.get('download',a.removed);
        if(match(row,{group,channel,file:a.removed}))this.recovery.release(row);
      }
      this.changed(group,channel);this.wake();return true;
    }
    if(op==='live-source'){
      const source=this.liveSource(l,a);
      await this.mediaSlot(source.controller.signal);
      return (await this.liveSource(l,a).shelf.readBytes(file,pos,LIVE_BLOCK)).toString('base64');
    }
    if(op==='live-stop'){
      const t=this.live.get(file)||this.tasks.get(file);
      const row=this.recovery.get('share',file);
      if(!this.live.has(file)&&match(row,a)&&
        (row.ownerUpload?row.author===person&&row.sourceDevice===l.card.device:row.scopeOwner===person&&row.scopeDevice===l.card.device)){
        this.recovery.release(row);return true;
      }
      if(!match(t,a)||t.link!==l||!liveMeta(t.meta)||t.status==='downloading')throw invalid();
      if(this.live.has(file))await this.drop(t);else await this.cancelTask(t);
      return true;
    }
    if(op==='source'||op==='released'){
      const t=this.sourceTask(l,a);
      if(op==='released'){await this.cancelTask(t,t.status==='uploading'&&t.done===t.meta.size?'sent':'cancelled');return true;}
      t.status='uploading';t.started??=performance.now();const data=await t.shelf.readBytes(file,pos,BLOCK);
      this.validTask(t);t.done=Math.max(t.done,pos+data.length);t.lastProgress=performance.now();this.changed(group,channel);return data.toString('base64');
    }
    const g=this.auth(group,channel,person);
    if(op==='live-return'&&l.largeGroupFiles)return this.recovery.acceptReturn(l,a);
    if(op==='list'){
      const rows=this.listed(g,channel,person,!!l.largeGroupFiles).filter(row=>row.size<=PREVIOUS_MAX||l.extendedFiles),offset=a.offset??0;
      if(!Number.isInteger(offset)||offset<0||offset>rows.length)throw invalid();
      // Long Unicode names and captions must not turn a file-list reply into
      // an oversize control frame and disconnect the entire conversation.
      let size=0;
      for(let i=offset;i<rows.length;i++){
        size+=Buffer.byteLength(JSON.stringify(rows[i]))+1;
        if(size>43000)return {rows:rows.slice(offset,i),next:i};
      }
      return rows.slice(offset);
    }
    if(op==='offer'||op==='live-offer'){
      const live=op==='live-offer';
      if(live){
        if(!l.largeGroupFiles||!allowedPublisher(g,channel,person)||!liveMeta(a.meta)||entries(g).some(r=>r.file.id===a.meta.id))throw invalid();
      }else if(!validMeta(a.meta))throw invalid();
      if(this.recovery.get('share',a.meta.id))throw invalid();
      // Pending offers reserve no more than half of the 16 transfer slots.
      // Count the authenticated person across all groups and devices.
      const offers=[...this.tasks.values()].filter(t=>t.ownerUpload&&t.status==='offered');
      if(offers.length>=8||offers.filter(t=>t.author===person).length>=4)throw invalid();
      if(!live)this.reserve(g,a.meta);
      if(a.caption!==undefined && (typeof a.caption!=='string'||a.caption.length>1024||Buffer.byteLength(a.caption)>3600))throw invalid();
      this.add({group,channel,meta:metadata(a.meta),caption:a.caption||'',author:person,link:l,ownerUpload:true,status:'offered'});return true;
    }
    if(op==='cancel-offer'){
      const t=this.tasks.get(file);if(!match(t,a)||t.author!==person||t.link!==l)throw invalid();await this.cancelTask(t);return true;
    }
    const sharing=this.live.get(file);
    if(match(sharing,a)&&sharing.ownerUpload){
      if(op==='read')return (await this.liveBlock(sharing,pos,person)).toString('base64');
      if(op==='withdraw'){
        if(person!==sharing.author&&!g.members.some(m=>m.id===person&&m.role==='admin'))throw invalid();
        await this.drop(sharing);return true;
      }
    }
    if(op==='withdraw'){
      const row=this.recovery.get('share',file);
      if(match(row,a)&&row.ownerUpload){
        if(person!==row.author&&!g.members.some(m=>m.id===person&&m.role==='admin'))throw invalid();
        this.recovery.release(row);
      }else await this.groups.removeFile(group,channel,person,file);
      return true;
    }
    if(op==='read'){
      const row=entries(g).find(r=>r.channel===channel&&r.file.id===file);if(!row)throw invalid();
      let data;
      if(!row.file.size&&pos===0){await this.blobs.verify(group,row.file);data=Buffer.alloc(0);}
      else data=await this.blobs.read(group,row.file,pos);
      const latest=this.auth(group,channel,person);
      if(!entries(latest).some(r=>r.channel===channel&&r.file.id===file))throw invalid();
      return data.toString('base64');
    }
    throw invalid();
  }
  async preview(group,channel,file){
    if(this.previews>=2)throw invalid();
    const generation=this.generation,own=this.groups.authority(group);
    const key=[group,channel,file].join('/'),dest=this.saved.get(key);
    if(!own&&!dest)throw invalid();
    const lookup=async()=>(await this.list(group,channel)).find(m=>m.id===file&&m.canDownload);
    this.previews++;
    try{
      const meta=await lookup();if(!meta||!meta.size||meta.size>MAX_CLIP)throw invalid();
      let bytes;
      if(dest)bytes=await readPreviewBytes(dest,meta.size);
      else{
        bytes=Buffer.alloc(meta.size);
        for(let pos=0;pos<meta.size;pos+=BLOCK){
          if(generation!==this.generation)throw invalid();
          (await this.blobs.read(group,meta,pos)).copy(bytes,pos);
        }
      }
      if(generation!==this.generation||this.groups.s.strict||digest(bytes)!==meta.sha)throw invalid();
      const type=mediaType(meta.name,bytes);
      if(!type||(await lookup())?.sha!==meta.sha||generation!==this.generation)throw invalid();
      return {type,bytes};
    }catch{throw invalid();}finally{this.previews--;}
  }
  async command(op,a){
    const group=a.group,channel=a.channel,file=a.file,me=this.groups.s.me.id;
    if(!uuid(group)||!uuid(channel)||!['list','offer'].includes(op)&&!uuid(file))throw invalid();
    if(op==='list')return this.list(group,channel);
    if(op==='preview')return this.track(this.preview(group,channel,file));
    if(op==='offer'){await this.offer(group,channel);return true;}
    if(op==='download'){await this.track(this.download(group,channel,file));return true;}
    const own=this.groups.authority(group),t=this.tasks.get(file);
    const pending=this.recovery.get('download',file);
    if(op==='pause'){
      if(!match(t,a)||!t.live||!t.resume||t.cancelled)throw invalid();
      await this.cancelTask(t,'paused');return true;
    }
    if(op==='resume'){
      if(t||!match(pending,a))throw invalid();
      this.recovery.check(pending);
      const row=this.recovery.put('download',{...pending,paused:false});
      this.changed(group,channel);
      if(this.transferContext(row)?.online)await this.track(this.download(group,channel,file,row));
      return true;
    }
    if(op==='accept'||op==='decline'){
      const g=this.auth(group,channel,me);
      if(g.owner!==me||!match(t,a)||!t.ownerUpload||t.status!=='offered')throw invalid();
      if(liveMeta(t.meta)){
        this.validTask(t);if(!allowedPublisher(this.auth(group,channel,t.author),channel,t.author))throw invalid();
        if(op==='accept')this.keep(t);
        else await this.cancelTask(t);
      }else if(op==='accept')await this.track(this.storeUpload(t));
      else {await this.cancelTask(t);this.wire.request(t.link,'released',{group,channel,file}).catch(()=>{});}
    }else if(op==='cancel'){
      if(!t&&match(pending,a)){await this.recovery.removeDownload(pending);return true;}
      if(!match(t,a))throw invalid();
      await this.cancelTask(t);
      if(t.link&&t.status!=='downloading'&&!liveMeta(t.meta))this.wire.request(t.link,t.ownerUpload?'released':'cancel-offer',{group,channel,file}).catch(()=>{});
    }else if(op==='withdraw'){
      const sharing=this.live.get(file);
      const inactive=this.recovery.get('share',file);
      if(match(sharing,a)){this.checkLive(sharing);await this.drop(sharing);}
      else if(match(inactive,a)){
        this.recovery.release(inactive);
        const link=!own&&this.groups.link(inactive.scopeOwner,inactive.scopeDevice);
        if(link)this.wire.request(link,'live-stop',{group,channel,file}).catch(()=>{});
      }
      else if(own){this.auth(group,channel,me);await this.groups.removeFile(group,channel,me,file);}
      else await this.wire.request(this.ownerLink(group),'withdraw',{group,channel,file});
    }else if(op==='reveal'){
      const key=[group,channel,file].join('/'),dest=this.saved.get(key),generation=this.generation,device=this.groups.s.me.device,initial=this.groups.records.get(group);
      const scope=initial&&{epoch:initial.epoch,owner:initial.owner,device:initial.device};
      if(!dest||!(await this.list(group,channel)).some(r=>r.id===file)||!(await fs.stat(dest)).isFile())throw invalid();
      if(generation!==this.generation||me!==this.groups.s.me?.id||device!==this.groups.s.me?.device||this.groups.s.paused||this.groups.s.strict||this.saved.get(key)!==dest||!this.groups.active)throw invalid();
      const record=this.groups.records.get(group);
      if(!scope||!record||record.epoch!==scope.epoch||record.owner!==scope.owner||record.device!==scope.device)throw invalid();
      if(own)this.readable(group,channel,me,file);
      else if(!record?.view||record.move||record.view.transferring||!record.view.channels.some(c=>c.id===channel&&c.type==='text')||!this.groups.link(record.owner,record.device))throw invalid();
      this.io.reveal(dest);
    }else throw invalid();
    return true;
  }
  receive(link,m){return this.track(this.wire.receive(link,m));}
  disconnected(link){
    for(const t of this.live.values())if(t.link===link)this.track(this.drop(t,true)).catch(()=>{});
    for(const t of this.tasks.values())if(t.link===link)this.cancelTask(t,t.live?'reconnecting':'failed').catch(()=>{});
    this.wire.disconnected(link);
  }
  reconcile(id,g){
    return this.track(this.blobs.prune(id,file=>{
      const current=this.groups.records?this.groups.records.get(id)?.group:g;
      const t=this.tasks.get(file);
      return t?.group===id&&t.ownerUpload || current&&entries(current).some(r=>r.file.id===file);
    }));
  }
  allowHandoff(a){return this.handoff.allow(a);}
  prepareHandoff(a){return this.track(this.handoff.prepare(a));}
  verifyHandoff(a){return this.track(this.handoff.verify(a));}
  activateHandoff(a){return this.track(this.handoff.activate(a));}
  cancelHandoff(a){return this.track(this.handoff.cancel(a));}
  retireHandoff({id}){return this.track(this.blobs.prune(id,new Set()));}
  async close(preserve=true){
    this.generation++;this.wire.close();
    const stopping=[...this.tasks.values()].map(t=>this.cancelTask(t,preserve&&t.live?'reconnecting':'cancelled'));
    await Promise.allSettled([...this.live.values()].map(t=>this.drop(t,preserve)));
    await this.handoff.close();
    await Promise.allSettled(stopping);
    await Promise.allSettled([...this.work]);
    if(!preserve){
      await this.clearDownloads();
      for(const row of this.recovery.records.values())this.recovery.forget(row);
    }
    clearTimeout(this.notifyTimer);this.notifyTimer=null;this.changedGroups.clear();this.saved.clear();this.recent.clear();
  }
}
module.exports={GroupFiles,unpack};
