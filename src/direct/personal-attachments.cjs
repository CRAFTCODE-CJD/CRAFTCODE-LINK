'use strict';
const {randomUUID}=require('node:crypto');
const fs=require('node:fs/promises');
const {exactKeys,TokenBucket}=require('../core/protocol.cjs');
const {ShelfStorage,BLOCK}=require('../files/storage.cjs');
const {MAX_FILE,LEGACY_FILE_LIMIT,supportsSize,validMeta}=require('../files/attachment-meta.cjs');
const {CameraConsent}=require('../files/camera-consent.cjs');
const {MAX_CLIP}=require('../files/chat-media.cjs');
const {FILE_CHUNK,FILE_WINDOW}=require('./links.cjs');
const {SNAPSHOT_PART}=require('./chat-store.cjs');
const {createHash}=require('node:crypto');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {tr}=require('../native-language.cjs');

const v4=s=>typeof s==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);
const invalid=()=>Error(tr('Некорректная команда.'));
const absent=()=>Error(tr('Вложение недоступно. Попросите друга поделиться им снова.'));
const offline=()=>Error(tr('Подключите устройство друга с поддержкой вложений.'));
const actions={offer:[],clip:['kind','bytes'],download:['messageId'],pause:['messageId'],resume:['messageId'],cancel:['messageId'],preview:['messageId'],
  reveal:['messageId'],withdraw:['messageId'],played:['messageId'],camera:['requestId'],'camera-end':['requestId']};

class PersonalAttachments {
  constructor(chats,io){
    this.chats=chats;this.io=io;this.camera=new CameraConsent();
    this.transfers=new Set();this.closing=new Set();this.starts=new WeakMap();this.pullAt=new WeakMap();this.sendAt=new WeakMap();this.recent=new Map();this.resumeAfter=new Map();
  }
  get available(){return !!this.io && this.chats.usable();}
  ready(link){return this.available && link?.filesCapable && this.chats.eligible(link);}
  peers(person){return this.chats.service.linksTo(person).filter(l=>this.ready(l));}
  fresh(t){
    const f=this.chats.friend(t.person);
    return this.transfers.has(t) && this.chats.owner===t.owner && f && t.epoch===this.chats.epoch(f) &&
      (!this.chats.service.strict || t.mode==='preview') && !this.chats.service.paused && (!t.link || this.ready(t.link));
  }
  task(person,mode,id,link){
    const f=this.chats.require(person);
    if([...this.transfers].filter(t=>t.mode===mode).length>=(mode==='select'?1:4))throw Error(tr('Дождитесь завершения операции.'));
    const t={person,mode,id,link,owner:this.chats.owner,epoch:this.chats.epoch(f),pos:0,started:performance.now(),abort:new AbortController(),
      store:new ShelfStorage(this.io.downloads(),this.io.journal?.())};
    this.transfers.add(t);return t;
  }
  trackClosing(job){this.closing.add(job);const done=()=>this.closing.delete(job);job.then(done,done);return job;}
  cancelRetry(token){
    clearTimeout(this.resumeAfter.get(token)?.timer);
    this.resumeAfter.delete(token);
  }
  scheduleRetry(t){
    // Expire the cooldown independently of the five-second discovery tick.
    const token=t.resume.token;
    this.cancelRetry(token);
    const retry={person:t.person,timer:setTimeout(async()=>{
      if(this.resumeAfter.get(token)!==retry)return;
      this.resumeAfter.delete(token);
      await Promise.allSettled([...this.closing]);
      if(this.chats.owner===t.owner&&this.chats.usable())
        await this.resumeWaiting().catch(()=>this.chats.storageIssue());
    },5000)};
    retry.timer.unref();
    this.resumeAfter.set(token,retry);
  }
  discardClaim(claim){
    const journal=this.io?.journal?.();this.cancelRetry(claim.token);
    return journal?.discardClaim?.(claim,this.io.downloadRoots?.()??[this.io.downloads()]);
  }
  end(t,notify=false,retain=false){
    if(!this.transfers.delete(t))return t.closing;
    const keep=retain&&t.resume;
    if(t.resume&&!keep&&this.chats.owner===t.owner){
      try{this.chats.storage.forgetResume(t.resume.seq,t.resume.token);}catch{this.chats.storageIssue();}
    }
    if(['download','send'].includes(t.mode)){
      const saved=this.recent.get(t.person+'/'+t.id);
      if(saved&&saved.epoch===t.epoch&&t.owner===this.chats.owner){saved.terminal=keep?'reconnecting':t.terminal||'cancelled';saved.pos=keep?t.resume.offset:t.pos;}
    }
    clearTimeout(t.timer);clearTimeout(t.next);t.abort.abort();
    t.pending?.clear();t.blocks?.clear();
    t.closing=this.trackClosing(Promise.allSettled([t.store.close(keep?(t.file||t.resume.token):undefined),t.opening]).then(async()=>{
      if(t.resume&&!keep)await this.discardClaim(t.resume);
    }));
    if(notify && this.chats.usable())this.chats.changed(t.person);
    return t.closing;
  }
  clear(person,preserve=false){
    if(person===undefined || person===this.cameraPerson){this.camera.reset();this.cameraPerson=null;}
    const claims=preserve?[]:this.chats.storage?.resumeRecords?.(person)||[];
    for(const claim of claims)this.chats.storage.forgetResume(claim.seq,claim.token);
    for(const t of this.transfers)if(person===undefined || person===t.person)this.end(t,false,preserve&&t.mode==='download');
    // Collect paused receipts before a chat clear/close deletes their rows.
    // Wait for any old writer's handle to close before deleting its part.
    const closing=[...this.closing];
    if(claims.length)this.trackClosing(Promise.allSettled(closing).then(()=>Promise.allSettled(claims.map(claim=>this.discardClaim(claim)))));
    for(const [key,item] of this.recent)if(person===undefined||item.person===person)this.recent.delete(key);
    for(const [token,retry] of this.resumeAfter)if(person===undefined||retry.person===person)this.cancelRetry(token);
    return Promise.allSettled([...this.closing]);
  }
  interrupt(t){
    if(!this.transfers.has(t))return t.closing;
    const f=this.chats.friend(t.person),service=this.chats.service;
    const keep=!!(t.resume&&this.chats.owner===t.owner&&f&&this.chats.epoch(f)===t.epoch&&!service.strict&&!service.paused&&!service.hidden);
    if(keep)this.scheduleRetry(t);
    else t.terminal='failed';
    return this.end(t,true,keep);
  }
  disconnected(link){
    for(const t of this.transfers)if(t.link===link){if(t.mode==='download')this.interrupt(t);else{t.terminal='failed';this.end(t);}}
    if(link.card?.id && this.chats.usable())this.chats.changed(link.card.id);
  }
  row(person,id){
    const f=this.chats.require(person),row=this.chats.storage.message(person,this.chats.epoch(f),id);
    if(!row?.attachment)throw absent();
    return row;
  }
  describe(row){
    this.remember(row);
    const kind=this.chats.storage.attachmentKind(row.seq),transfer=this.find(row.direction==='in'?'download':'send',row.person,row.id);
    const peers=this.peers(row.person);
    const needsUpgrade=row.direction==='out' && row.status==='pending' && row.attachment.size>LEGACY_FILE_LIMIT &&
      peers.length>0 && !peers.some(link=>supportsSize(link,row.attachment.size));
    const claim=row.direction==='in'&&!transfer&&!['saved','withdrawn'].includes(kind)?this.chats.storage.resumeFor(row):null;
    const state=kind==='saved'?'saved':kind==='withdrawn'?'withdrawn':needsUpgrade?'update-required':transfer?(transfer.preparing?'preparing':row.direction==='in'?'receiving':'sending'):claim?(claim.paused?'paused':'reconnecting'):
      row.direction==='in' && !peers.some(l=>l.card.device===row.origin)?'offline':
      kind==='failed'||kind==='disk-full'?kind:'offered';
    return {...row.attachment,state,played:row.played===true,...(kind==='path'&&row.attachment.size>LEGACY_FILE_LIMIT?{originalRequired:true}:{}),
      ...(transfer?{canPause:!!transfer.resume&&!transfer.preparing,pos:transfer.pos,bytesPerSecond:transfer.preparing?0:Math.round((transfer.pos-(transfer.startPos||0))*1000/Math.max(1,performance.now()-transfer.started)),
        ...(transfer.preparing?{verified:transfer.verified,verifyTotal:transfer.verifyTotal}:{})}:
        claim?{pos:claim.offset,bytesPerSecond:0,resumeAvailable:peers.some(l=>l.card.device===row.origin&&l.fileResume===true)}:{})};
  }
  remember(row){
    const f=this.chats.friend(row?.person);
    if(!row?.attachment||!f)return;
    const key=row.person+'/'+row.id,epoch=this.chats.epoch(f),old=this.recent.get(key);
    if(old?.epoch===epoch)return;
    if(this.recent.size>=120)this.recent.delete(this.recent.keys().next().value);
    this.recent.set(key,{person:row.person,id:row.id,epoch});
  }
  transferSnapshot(){
    if(!this.available||this.chats.service.paused||this.chats.service.strict)return [];
    const rows=[];
    this.restoreWaiting();
    // Include active transfers even if a large history page evicted their reference.
    for(const t of this.transfers)if(['download','send'].includes(t.mode)&&this.fresh(t)){
      try{this.remember(this.row(t.person,t.id));}catch{}
    }
    for(const [key,ref] of [...this.recent]){
      try{
        const f=this.chats.friend(ref.person);
        if(!f||this.chats.epoch(f)!==ref.epoch){this.recent.delete(key);continue;}
        const row=this.row(ref.person,ref.id),a=this.describe(row),own=row.direction==='out';
        if(a.state==='withdrawn'){this.recent.delete(key);continue;}
        const active=['receiving','sending','preparing'].includes(a.state),saved=a.state==='saved';
        const transfer=active&&this.find(own?'send':'download',ref.person,ref.id);
        const connected=this.peers(ref.person).some(l=>l.card.device===row.origin);
        const status=active||saved||a.state==='paused'||a.state==='reconnecting'||a.state==='update-required'||a.state==='disk-full'?a.state:ref.terminal||(!own||row.status!=='pending'?a.state:'queued');
        const actions=saved?['reveal']:['receiving','preparing'].includes(a.state)?[...(a.canPause?['pause']:[]),'cancel']:a.state==='paused'?['resume','cancel']:a.state==='reconnecting'?['cancel',...(a.resumeAvailable?['download']:[])]:!own&&connected?['download']:[];
        rows.push({scope:'dm',contact:ref.person,id:ref.id,location:f.alias||f.name,name:a.name,size:a.size,
          direction:own?'out':'in',status,done:saved||status==='sent'?a.size:active||status==='paused'||status==='reconnecting'?a.pos:ref.pos||0,
          rate:active&&Number.isFinite(transfer?.progressAt)&&performance.now()-transfer.progressAt<4000?a.bytesPerSecond:0,actions,time:row.time,
          ...(a.state==='preparing'?{verified:a.verified,verifyTotal:a.verifyTotal}:{})});
      }catch{this.recent.delete(key);}
    }
    return rows;
  }
  find(mode,person,id,link){return [...this.transfers].find(t=>t.mode===mode && t.person===person && t.id===id && (!link || t.link===link));}
  restoreWaiting(){
    if(!this.available)return;
    for(const claim of this.chats.storage.resumeClaims(this.chats.service.profile).values()){
      try{this.remember(this.row(claim.person,claim.id));}catch{/* A stale dialogue is not permission. */}
    }
  }
  async resumeWaiting(){
    const service=this.chats.service,owner=this.chats.owner;
    if(!this.available||service.strict||service.paused||service.hidden||this.resuming||this.closing.size)return;
    this.resuming=true;
    try{
      for(const claim of this.chats.storage.resumeClaims(service.profile).values()){
        if(this.chats.owner!==owner||service.strict||service.paused||service.hidden)break;
        if(claim.paused||this.find('download',claim.person,claim.id)||this.resumeAfter.has(claim.token))continue;
        if([...this.transfers].filter(t=>t.mode==='download').length>=4)break;
        if(!this.peers(claim.person).some(l=>l.card.device===claim.origin&&l.fileResume===true))continue;
        try{await this.download(claim.person,this.row(claim.person,claim.id));}
        catch{/* Failed validation ends the checkpoint; a transient loss can retry later. */}
      }
    }finally{this.resuming=false;}
  }
  async offer(person,kind,bytes,selection,caption=''){
    if(!this.available||this.chats.service.paused||this.chats.service.strict)throw offline();
    const t=this.task(person,'select'),storage=this.chats.storage,startedOffline=!this.peers(person).length;let staged;
    try{
      let selected,meta;
      if(selection?.bytes){
        meta=t.store.memory(selection.name,selection.bytes);
        selected={kind:'memory',bytes:selection.bytes};
      }else if(kind===undefined){
        const filename=selection?.filename ?? await this.io.choose();
        if(!filename||!this.fresh(t))return false;
        const st=await fs.stat(filename);
        if(st.size>MAX_FILE)throw Error(tr('Максимальный размер файла — 256 ГиБ.'));
        if(st.size>LEGACY_FILE_LIMIT){
          const peers=this.peers(person);
          if(peers.length&&!peers.some(link=>supportsSize(link,st.size))){
            throw Error(peers.some(link=>link.largeFiles)
              ?tr('Чтобы получить файл больше 64 ГиБ, другу нужно обновить LINK.')
              :tr('Чтобы получить файл больше 256 МиБ, другу нужно обновить LINK.'));
          }
        }
        t.opening=t.store.offerSelection(filename,MAX_FILE,this.io.checks,selection?.draft);
        meta=await t.opening;selected={kind:'path',bytes:Buffer.from(filename)};
        if(!this.fresh(t))throw offline();
        if(meta.size<=LEGACY_FILE_LIMIT && (startedOffline||!this.peers(person).length)){
          staged=storage.startSnapshot(meta.id,meta.size);
          const hash=createHash('sha256');
          for(let pos=0;pos<meta.size;pos+=SNAPSHOT_PART){
            const part=await t.store.readBytes(meta.id,pos,SNAPSHOT_PART);
            if(!this.fresh(t))throw offline();
            hash.update(part);storage.stagePart(staged,pos,part);
          }
          if(hash.digest('hex')!==meta.sha)throw absent();
          selected={kind:'snapshot'};
        }
      }else{
        meta=t.store.clip(kind,bytes);selected={kind:'clip',bytes};
      }
      const {id,size,sha}=meta,attachment={name:meta.name.trim(),size,sha,...(kind?{clip:kind}:{})};
      if(!this.fresh(t))throw offline();
      if(!validMeta(attachment))throw invalid();
      this.chats.storage.enqueue(person,t.epoch,id,caption||attachment.name,attachment,selected);
      try{this.remember(this.chats.storage.message(person,t.epoch,id));}catch{/* The transfer list cannot interrupt an already committed offer. */}
      this.chats.queued.add(person);this.chats.changed(person);this.chats.flush(person);return true;
    }finally{
      try{if(staged&&this.chats.owner===t.owner)storage.dropStaged(staged);}finally{await this.end(t);}
    }
  }
  async mount(t,row){
    const local=this.chats.storage.attachmentData(row.seq);
    if(!local || !['path','clip','memory','saved','snapshot'].includes(local.kind))throw absent();
    if(local.kind==='saved'){t.store.completed.set(row.id,local.bytes.toString('utf8'));return row.id;}
    if(local.kind==='snapshot'){
      if(t.mode==='send'){t.snapshot=row.seq;return row.id;}
      if(row.attachment.size>MAX_CLIP)throw absent();
      const parts=[];for(let pos=0;pos<row.attachment.size;pos+=SNAPSHOT_PART)parts.push(this.chats.storage.snapshotPart(row.seq,pos));
      return t.store.memory(row.attachment.name,Buffer.concat(parts)).id;
    }
    let meta;
    if(local.kind==='memory')meta=t.store.memory(row.attachment.name,local.bytes);
    else if(local.kind==='clip')meta=t.store.clip(row.attachment.clip,local.bytes);
    else{
      // Pin the contents again before disclosing bytes from a saved path.
      // Slow disks can take longer than the idle timeout on multi-GiB files.
      const onHash=t.mode==='send'&&row.attachment.size>LEGACY_FILE_LIMIT?pos=>{
        if(performance.now()-(t.lastCheck??t.started)<10000)return;
        if(!this.packet(t,'checking',{pos}))throw offline();
        t.lastCheck=performance.now();this.deadline(t);
      }:undefined;
      t.opening=t.store.offer(local.bytes.toString('utf8'),row.attachment.size,onHash);meta=await t.opening;
    }
    if(!this.fresh(t)||meta.sha!==row.attachment.sha||meta.size!==row.attachment.size)throw absent();
    return meta.id;
  }
  packet(t,op,extra={}){
    return this.fresh(t) && t.link.send({kind:'friend-file',to:t.person,id:t.id,token:t.token,op,...extra});
  }
  async block(t,pos,length){
    if(!t.snapshot)return t.store.readBytes(t.file,pos,length);
    const base=pos-pos%SNAPSHOT_PART;
    if(t.base!==base){t.part=this.chats.storage.snapshotPart(t.snapshot,base);t.base=base;}
    return t.part.subarray(pos-base,pos-base+length);
  }
  progress(t,pos){
    if(pos>t.pos)t.progressAt=performance.now();
    t.pos=pos;
    if(!t.update||performance.now()-t.update>300){t.update=performance.now();this.chats.changed(t.person);}
  }
  failDownload(t,error){
    t.terminal='failed';
    try{if(this.fresh(t)){
      this.packet(t,'stop');
      const row=this.row(t.person,t.id);
      this.chats.storage.setAttachment(row.seq,error?.code==='ENOSPC'||error?.code==='EDQUOT'?'disk-full':'failed');
    }}catch{this.chats.storageIssue();}
    return this.end(t,true);
  }
  deadline(t){clearTimeout(t.timer);t.timer=setTimeout(()=>{
    if(t.mode==='download'){
      if(t.resume){this.packet(t,'stop');this.interrupt(t);}else this.failDownload(t);
    }else{t.terminal='failed';this.end(t);}
  },90000);t.timer.unref();}
  // An explicit grant covers no more than eight chunks, or 1.5 MiB. Keep
  // another grant out of flight until the previous one is written to disk.
  mediaPace(){
    const s=this.chats.service;
    // The shared per-contact budget and drain events already pace bulk writes.
    if(s.preferFiles===true)return 0;
    if(s.library?.streaming)return 750;
    return s.roomInfo?.()||s.voiceChannels?.local||s.voiceChannels?.rooms?.size?375:15;
  }
  async requestWindow(t){
    if(!this.fresh(t)||t.pending.size||t.blocks.size)return false;
    const budget=this.chats.service.fileBudget;
    const count=Math.min(this.mediaPace()>15?1:FILE_WINDOW,budget?.limit?Math.ceil(budget.limit/8):FILE_WINDOW,Math.max(1,Math.ceil((t.size-t.pos)/FILE_CHUNK)));
    if(budget?.limit){
      await budget.wait(Math.min(count*FILE_CHUNK,t.size-t.pos),t.abort.signal);
      if(!this.fresh(t)||t.pending.size||t.blocks.size)return false;
    }
    for(let n=0;n<count;n++)t.pending.add(t.pos+n*FILE_CHUNK);
    t.requestedAt=performance.now();t.granted=count;
    if(!this.packet(t,t.resumeFirst?'resume-window':'get-window',{pos:t.pos,count}))return false;
    t.resumeFirst=false;
    this.deadline(t);return true;
  }
  async sendChunk(t,pos,data){
    const link=t.link;
    while(this.fresh(t)){
      // SecretStream exposes write backpressure even when it does not expose
      // Node's writableLength/writableNeedDrain properties.
      if(link.writeBlocked||link.socket.writableLength>128*1024){
        if(link.writeBlocked||link.socket.writableNeedDrain)await once(link.socket,'drain',{signal:t.abort.signal});
        else await delay(5,undefined,{signal:t.abort.signal});
        continue;
      }
      const now=performance.now(),next=this.sendAt.get(link)||0;
      if(now<next){await delay(next-now,undefined,{signal:t.abort.signal});continue;}
      if(link.reserveFile&&!link.reserveFile(data.length)){
        await delay(5,undefined,{signal:t.abort.signal});continue;
      }
      // Claim the pace slot and send in the same synchronous turn. Several
      // senders may wake after a drain/stall, but cannot all seize its credit.
      // At most one timer and one read block per active sender can wait.
      this.sendAt.set(link,now+this.mediaPace());
      const sent=this.packet(t,'chunk',{pos,data});
      this.sendAt.set(link,performance.now()+this.mediaPace());
      return sent;
    }
    return false;
  }
  decodeBlock(t,m,block){
    const expected=Math.min(block,t.size-m.pos);
    if(m.data.length!==4*Math.ceil(expected/3))throw invalid();
    const bytes=Buffer.from(m.data,'base64');
    if(bytes.length!==expected||bytes.toString('base64')!==m.data)throw invalid();
    return bytes;
  }
  putBlock(t,pos,bytes){
    return t.store.putBytes(t.file,pos,bytes,(filename,identity)=>{
      if(!this.fresh(t))throw absent();
      this.chats.storage.saveDownload(this.row(t.person,t.id),filename,identity);
    });
  }
  async download(person,row){
    const owner=this.chats.owner;
    let claim=this.chats.storage.resumeFor(row);
    if(claim&&this.closing.size){
      await Promise.allSettled([...this.closing]);if(this.chats.owner!==owner)throw absent();
      row=this.row(person,row.id);claim=this.chats.storage.resumeFor(row);
      if(!claim)throw absent(); // A pending resume was canceled while waiting.
    }
    if(claim?.paused||row.direction!=='in'||['withdrawn','saved'].includes(this.chats.storage.attachmentKind(row.seq))||this.find('download',person,row.id))throw absent();
    const link=this.peers(person).find(l=>l.card.device===row.origin&&(!claim||l.fileResume===true));
    if(!link)throw offline();
    const t=this.task(person,'download',row.id,link);t.token=randomUUID();t.chunk=link.fileChunks===true;t.size=row.attachment.size;
    t.window=t.chunk&&link.fileWindows===true;
    if(t.window){t.pending=new Set();t.blocks=new Map();}
    this.remember(row);
    try{
      const room='DM-'+person.slice(0,12);
      if(claim){
        // While checking the retained prefix, show the checkpoint and a
        // separate verification meter. Disk rereads are not downloaded bytes.
        t.resume=claim;t.pos=t.startPos=claim.offset;t.preparing=true;t.verified=0;t.verifyTotal=claim.offset;
        let lastVerifyUpdate=performance.now();this.chats.changed(person);
        t.opening=t.store.reopen(row.attachment,room,claim,verified=>{
          if(!this.fresh(t))throw absent();t.verified=verified;
          const now=performance.now();if(now-lastVerifyUpdate>=250||verified===claim.offset){lastVerifyUpdate=now;this.chats.changed(person);}
        });
        const opened=await t.opening;t.file=opened.id;t.prefixHash=opened.hash;
        t.preparing=false;t.resumeFirst=claim.offset>0;
      }else{
        const retain=t.window&&link.fileResume===true&&typeof t.store.journal?.matches==='function'&&this.chats.storage.resumeCapacity();
        t.opening=t.store.begin(row.attachment,room,retain);t.file=await t.opening;
        if(retain&&this.fresh(t)){
          const record={v:1,...t.store.resumeInfo(t.file),person,id:row.id,origin:row.origin,size:row.attachment.size,sha:row.attachment.sha,
            prefixSha:createHash('sha256').digest('hex')};
          this.chats.storage.saveResume(row,record);t.resume={...record,seq:row.seq};t.prefixHash=createHash('sha256');
        }
      }
      t.started=performance.now();
      const budget=this.chats.service.fileBudget;
      if(!t.window&&budget?.limit)await budget.wait(Math.min(t.chunk?FILE_CHUNK:BLOCK,t.size),t.abort.signal);
      if(!(t.window?await this.requestWindow(t):this.packet(t,t.chunk?'get-chunk':'get',{pos:0}))){
        if(t.resume&&!this.fresh(t)){await this.interrupt(t);return false;}
        throw offline();
      }
      this.deadline(t);this.chats.changed(person);return true;
    }catch(e){const active=this.transfers.has(t);t.terminal='failed';
      try{if(active&&claim&&this.fresh(t))this.chats.storage.setAttachment(row.seq,'failed');}catch{this.chats.storageIssue();}
      await this.end(t,true);if(active)throw e;return false;}
  }
  async serve(link,m){
    const person=link.card.id;
    const resume=m.op==='resume-window',window=resume||m.op==='get-window',chunk=window||m.op==='get-chunk';
    let t=this.find('send',person,m.id,link);
    // A duplicate or premature grant cannot unlock the active reader's
    // busy guard, change the negotiated framing, or advance its position.
    if(t&&(resume||t.token!==m.token||t.busy||t.pos!==m.pos||t.chunk!==chunk||t.window!==window))return;
    if(!t){
      if(resume?m.pos===0:m.pos!==0)return;
      let rate=this.starts.get(link);
      if(!rate){rate=new TokenBucket(2,8);this.starts.set(link,rate);}
      if(!rate.take()){link.send({kind:'friend-file',to:person,id:m.id,token:m.token,op:'gone'});return;}
    }
    try{
      const row=this.row(person,m.id);
      if(row.direction!=='out')return;
      if(this.chats.storage.attachmentKind(row.seq)==='withdrawn'){
        link.send({kind:'friend-file',to:person,id:m.id,token:m.token,op:'revoked'});return;
      }
      const count=window?m.count:1;
      // Do not open or read a file for an impossible range, including the
      // otherwise valid aligned offset at/after the end of a nonempty file.
      if(window&&(row.attachment.size===0?m.pos!==0||count!==1:
        m.pos>=row.attachment.size||count>Math.ceil((row.attachment.size-m.pos)/FILE_CHUNK)))return;
      if(!t){
        t=this.task(person,'send',m.id,link);t.token=m.token;t.chunk=chunk;t.window=window;t.busy=true;this.deadline(t);
        t.pos=t.startPos=m.pos;
        this.remember(row);
        t.file=await this.mount(t,row);
      }else t.busy=true;
      const block=t.chunk?FILE_CHUNK:BLOCK;
      for(let n=0;n<count&&this.fresh(t);n++){
        const pos=m.pos+n*block;
        const budget=this.chats.service.fileBudget;
        if(budget?.limit){
          await budget.wait(Math.max(0,Math.min(block,row.attachment.size-pos)),t.abort.signal);
          if(!this.fresh(t))return;
        }
        const data=row.attachment.size?(await this.block(t,pos,block)).toString('base64'):'';
        if(!(t.chunk?await this.sendChunk(t,pos,data):this.packet(t,'block',{pos,data})))return;
        this.progress(t,Math.min(pos+block,row.attachment.size));
        if(t.pos===row.attachment.size){t.terminal='sent';await this.end(t,true);return;}
        this.deadline(t);
      }
    }catch{
      if(this.ready(link)&&(!t||this.fresh(t)))link.send({kind:'friend-file',to:person,id:m.id,token:m.token,op:'gone'});
      if(t){t.terminal='failed';await this.end(t);}
    }finally{if(t)t.busy=false;}
  }
  async receiveWindow(t,m,base){
    // Only the exact offsets requested by this receiver can occupy memory.
    // Duplicate, stale or ungranted messages never renew the idle deadline.
    if(m.op!=='chunk'||!exactKeys(m,[...base,'pos','data'])||!t.pending.has(m.pos)||typeof m.data!=='string')return;
    let bytes;
    try{bytes=this.decodeBlock(t,m,FILE_CHUNK);}catch(error){await this.failDownload(t,error);return;}
    t.pending.delete(m.pos);t.blocks.set(m.pos,bytes);
    t.receiving=true;
    // Once all granted data are here, local disk writing/verification owns
    // the phase, not the network idle timeout.
    if(t.pending.size)this.deadline(t);else clearTimeout(t.timer);
    if(t.busy)return;
    t.busy=true;
    try{
      while(this.fresh(t)&&t.blocks.has(t.pos)){
        const pos=t.pos,part=t.blocks.get(pos);
        const result=await this.putBlock(t,pos,part);
        if(!this.fresh(t))return;
        if(t.resume)t.prefixHash.update(part);
        t.blocks.delete(pos);this.progress(t,result.pos);
        if(result.done){t.terminal='saved';await this.end(t,true);return;}
      }
      if(this.fresh(t)&&!t.pending.size&&!t.blocks.size){
        if(t.resume){
          const point=await t.store.checkpoint(t.file);if(!this.fresh(t))return;
          const {seq,epochTag,...old}=t.resume,record={...old,...point,prefixSha:t.prefixHash.copy().digest('hex')};
          this.chats.storage.saveResume(this.row(t.person,t.id),record);t.resume={...record,seq};
        }
        const pace=this.mediaPace();
        if(pace>15&&t.requestedAt){
          const wait=t.requestedAt+pace*t.granted-performance.now();
          if(wait>0)await delay(wait,undefined,{signal:t.abort.signal});
          if(!this.fresh(t))return;
        }
        if(!await this.requestWindow(t)){if(t.resume){await this.interrupt(t);return;}throw offline();}
      }
    }catch(error){await this.failDownload(t,error);}finally{t.busy=false;}
  }
  async receive(link,m){
    if(!this.ready(link)||m.to!==this.chats.owner.id||!v4(m.id)||!v4(m.token))return;
    const base=['kind','to','id','token','op'];
    if((m.op==='get'||m.op==='get-chunk'&&link.fileChunks) && exactKeys(m,[...base,'pos']) && Number.isSafeInteger(m.pos) && m.pos>=0 && m.pos<=MAX_FILE && m.pos%(m.op==='get'?BLOCK:FILE_CHUNK)===0)return this.serve(link,m);
    if((m.op==='get-window'||m.op==='resume-window'&&link.fileResume)&&link.fileWindows&&link.fileChunks&&exactKeys(m,[...base,'pos','count'])&&
      Number.isSafeInteger(m.pos)&&m.pos>=0&&m.pos<=MAX_FILE&&m.pos%FILE_CHUNK===0&&
      Number.isInteger(m.count)&&m.count>=1&&m.count<=FILE_WINDOW)return this.serve(link,m);
    const person=link.card.id;
    if(m.op==='stop' && exactKeys(m,base)){
      const t=this.find('send',person,m.id,link);if(t?.token===m.token)await this.end(t);return;
    }
    if(m.op==='revoked' && exactKeys(m,base)){
      const row=this.row(person,m.id);
      if(row.direction==='in' && row.origin===link.card.device && !['saved','withdrawn'].includes(this.chats.storage.attachmentKind(row.seq))){
        const claim=this.chats.storage.resumeFor(row);
        this.chats.storage.setAttachment(row.seq,'withdrawn');
        const t=this.find('download',person,m.id);if(t)await this.end(t);else if(claim){
          const closing=[...this.closing];await this.trackClosing(Promise.allSettled(closing).then(()=>this.discardClaim(claim)));
        }
        this.chats.changed(person);
      }return;
    }
    const t=this.find('download',person,m.id);
    if(!t||t.link!==link||t.token!==m.token)return;
    if(m.op==='checking'&&link.largeFiles&&t.size>LEGACY_FILE_LIMIT&&(t.window?!t.receiving:!t.pos)&&!t.busy&&exactKeys(m,[...base,'pos'])&&
      Number.isSafeInteger(m.pos)&&m.pos>=(t.checked||0)+512*1024&&m.pos<=t.size){
      t.checked=m.pos;this.deadline(t);return;
    }
    if(m.op==='gone' && exactKeys(m,base)){await this.failDownload(t);return;}
    if(t.window)return this.receiveWindow(t,m,base);
    if(m.op!==(t.chunk?'chunk':'block')||!exactKeys(m,[...base,'pos','data'])||m.pos!==t.pos||t.busy||typeof m.data!=='string')return;
    t.busy=true;
    try{
      const bytes=this.decodeBlock(t,m,t.chunk?FILE_CHUNK:BLOCK);
      if(t.pos+bytes.length===t.size)clearTimeout(t.timer); // Local disk verification owns this phase.
      const result=await this.putBlock(t,t.pos,bytes);
      if(!this.fresh(t))return;
      this.progress(t,result.pos);
      if(result.done){
        t.terminal='saved';
        await this.end(t,true);
      }else{
        this.deadline(t);
        const now=performance.now(),next=Math.max(now,this.pullAt.get(link)||0);
        this.pullAt.set(link,next+(t.chunk?this.mediaPace():Math.max(35,this.mediaPace()/8)));
        const budget=this.chats.service.fileBudget;
        if(budget?.limit)await budget.wait(Math.min(t.chunk?FILE_CHUNK:BLOCK,t.size-t.pos),t.abort.signal);
        if(!this.fresh(t))return;
        t.next=setTimeout(()=>{if(!this.packet(t,t.chunk?'get-chunk':'get',{pos:t.pos})){t.terminal='failed';this.end(t,true);}},Math.max(0,next-performance.now()));
      }
    }catch(error){await this.failDownload(t,error);}finally{t.busy=false;}
  }
  async command(raw){
    const {action,id:person,messageId,requestId}=raw;
    if(!Object.hasOwn(actions,action) || !exactKeys(raw,['op','profileId','id','action',...actions[action]]))throw invalid();
    this.chats.require(person);
    if(!this.available)throw absent();
    if(action==='camera-end'){this.camera.cancel(requestId);return;}
    if(this.chats.service.paused || this.chats.service.strict && !['preview','reveal','withdraw','cancel','played'].includes(action))throw offline();
    if(action==='camera'){
      if(this.camera.promptOpen)return false;
      const owner=this.chats.owner;this.cameraPerson=person;
      return this.camera.ask(requestId,async()=>await this.io.askCamera() && owner===this.chats.owner && !!this.chats.friend(person)&&!this.chats.service.paused&&!this.chats.service.strict);
    }
    if(action==='offer')return this.offer(person);
    if(action==='clip'){
      if(!['voice','circle'].includes(raw.kind))throw invalid();
      return this.offer(person,raw.kind,raw.bytes);
    }
    if(!v4(messageId))throw invalid();
    const row=this.row(person,messageId);
    if(action==='played'){
      if(raw.profileId!==this.chats.owner.id||row.direction!=='in'||!['voice','circle'].includes(row.attachment.clip)||
        this.chats.storage.attachmentKind(row.seq)!=='saved')throw invalid();
      this.chats.storage.markAttachmentPlayed(row.seq);this.chats.changed(person);return true;
    }
    if(action==='pause'||action==='resume'){
      const claim=this.chats.storage.resumeFor(row),t=this.find('download',person,messageId);
      const paused=action==='pause';
      if(!claim||paused===!!claim.paused||(paused?t?.resume?.token!==claim.token:!!t))throw invalid();
      this.chats.storage.saveResume(row,{...claim,paused});
      if(paused){
        this.packet(t,'stop');
        await this.end(t,true,true);
      }else{
        this.cancelRetry(claim.token);
        this.chats.changed(person);
        await this.resumeWaiting();
      }
      return true;
    }
    if(action==='download')return this.download(person,row);
    if(action==='withdraw'){
      if(row.direction!=='out')throw invalid();
      this.chats.storage.setAttachment(row.seq,'withdrawn');
      for(const t of this.transfers)if(t.id===messageId && t.person===person)this.end(t);
      for(const l of this.peers(person))l.send({kind:'friend-file',op:'revoked',to:person,id:messageId,token:randomUUID()});
      this.chats.changed(person);this.chats.flush(person);return true;
    }
    if(action==='cancel'){
      const t=this.find('download',person,messageId);
      const claim=this.chats.storage.resumeFor(row);
      // Invalidate consent durably before acknowledging cancellation, even
      // when no sender is connected or a previous writer is closing.
      if(claim)this.chats.storage.forgetResume(claim.seq,claim.token);
      if(t){this.packet(t,'stop');await this.end(t,true);}
      else if(claim){
        const closing=[...this.closing];
        await this.trackClosing(Promise.allSettled(closing).then(()=>this.discardClaim(claim)));
        const recent=this.recent.get(person+'/'+messageId);if(recent){recent.terminal='cancelled';recent.pos=0;}
        this.chats.changed(person);
      }return true;
    }
    const local=this.chats.storage.attachmentData(row.seq);
    if(!local || local.kind==='withdrawn')throw absent();
    if(action==='reveal'){
      if(local.kind!=='saved')throw invalid();
      return this.io.reveal(local.bytes.toString('utf8'));
    }
    const t=this.task(person,'preview',messageId);
    try{
      const file=await this.mount(t,row),preview=await t.store.preview(file,row.attachment);
      if(!this.fresh(t))throw absent();
      return preview;
    }finally{await this.end(t);}
  }
}
module.exports={PersonalAttachments,validMeta};
