'use strict';
const fs=process.versions.electron?require('original-fs'):require('node:fs');
const fsp=fs.promises,path=require('node:path');
const {randomUUID}=require('node:crypto');
const {protectedWrite,hex32}=require('../direct/identity.cjs');
const {importBuild}=require('./import.cjs');
const recovery=require('./recovery.cjs');
const {publish,authenticate,BlockStore,digest,verifyTree,receiveManifest}=require('./manifest.cjs');
const {install,plan,verifyInstallation,directory,space}=require('./install.cjs');
const video=require('./trailer.cjs');
const {LibraryNetwork,keyOf}=require('./network.cjs');
const bad=()=>{throw Error('LIBRARY_INVALID_BUILD');};
const busy=()=>{throw Error('LIBRARY_BUSY');};
const unique=(values,max)=>{if(!Array.isArray(values)||values.length>max)bad();return [...new Set(values)];};
const hashText=value=>digest(Buffer.from(value));
const artBytes=url=>{
  if(typeof url!=='string'||url.length>350000||!/^data:image\/jpeg;base64,[a-zA-Z0-9+/]+=*$/.test(url))bad();
  const data=Buffer.from(url.slice(url.indexOf(',')+1),'base64');
  if(data.length<4||data[0]!==255||data[1]!==216)bad();
  return data;
};
async function subdir(parent,name){
  await directory(parent);
  const target=path.join(parent,name);
  if(path.dirname(target)!==parent)bad();
  await fsp.mkdir(target,{recursive:true});
  return directory(target);
}
class Library{
  constructor(s){
    this.s=s;this.profile=s.me.id;this.closed=false;
    this.file=require('../direct/identity.cjs').libraryFile(s.store.file,s.me);
    this.network=new LibraryNetwork(this);this.jobs=new Map();this.drafts=new Map();this.editions=new Map();
    this.running=new Map();this.art=new Map();this.pending=new Set();this.shutdown=new AbortController();
    const saved=fs.existsSync(this.file)?JSON.parse(s.store.storage.decryptString(fs.readFileSync(this.file))):{};
    this.rows=new Map(saved.rows||[]);this.roots=saved.roots||[];
    this.scratch=new Map(saved.scratch||[]);
    this.limits=saved.limits||{kib:0,pausePlaying:false,pauseStreaming:false};
    for(const [key,row] of this.rows){
      video.validate(row.envelope,row.trailer);
      if(key!==keyOf(authenticate(row.envelope,row.envelope.header.publisher))||row.own!==(row.envelope.header.publisher===this.profile))bad();
    }
    this.recovered=this.track(recovery.recover(this));
  }
  save(){
    if(this.closed||this.s.me?.id!==this.profile)bad();
    protectedWrite(this.file,this.s.store.storage,{rows:[...this.rows],roots:this.roots,limits:this.limits,scratch:[...this.scratch]});
  }
  commit(key,row){
    const old=this.rows.get(key);this.rows.set(key,row);
    try{this.save();}catch(e){if(old)this.rows.set(key,old);else this.rows.delete(key);throw e;}
  }
  track(promise){
    this.pending.add(promise);
    const end=()=>this.pending.delete(promise);promise.then(end,end);return promise;
  }
  retireTask(key,old){
    if(!old?.task||old.own)return;
    const cleanup=require('./storage-ops.cjs').cleanupPartial(this,key,this.rows.get(key),old.task,old.envelope.header,this.jobs.get(key));
    this.track(cleanup).catch(()=>{});
  }
  received(key,envelope,groups,until,device,trailer){
    video.validate(envelope,trailer);
    const old=this.rows.get(key);
    if(!old&&this.rows.size>=500)return;
    if(old)authenticate(envelope,old.envelope.header.publisher,old.envelope.header);
    if(old?.device&&old.device!==device)return;
    this.jobs.get(key)?.controller.abort();
    this.commit(key,{...old,own:false,device,envelope,trailer,groups,until,revoked:false,sharing:false,task:null});
    this.retireTask(key,old);
    this.editions.delete(key);this.s.update?.();
  }
  forget(id){
    for(const [key,row] of this.rows){
      if(row.own&&row.friends.includes(id)){
        this.commit(key,{...row,friends:row.friends.filter(friend=>friend!==id)});
      }else if(!row.own&&row.envelope.header.publisher===id){
        this.withdrawn(key);
      }
    }
    this.network.cache.clear();
  }
  withdrawn(key){
    const row=this.rows.get(key);if(!row||row.revoked)return;
    this.jobs.get(key)?.controller.abort();
    this.commit(key,{...row,revoked:true,sharing:false,task:null});
    this.retireTask(key,row);
    this.editions.delete(key);this.network.cache.clear();this.s.update?.();
  }
  images(row,limit=1){
    const art=row.envelope.header.card.art.slice(0,limit);
    if(!art.length)return [];
    const key=row.envelope.signature;
    const record=this.art.get(key)||{images:[]};
    this.art.delete(key);
    this.art.set(key,record);
    while(this.art.size>40)this.art.delete(this.art.keys().next().value);
    if(record.busy||record.retry>Date.now()||record.images.length>=art.length||this.artLoads>=4)
      return record.images.slice(0,limit);
    record.busy=true;this.artLoads=(this.artLoads||0)+1;
    this.track((async()=>{
      const store=row.own?(await this.project(row.rootId,keyOf(row.envelope.header))).store:null;
      for(const sha of art.slice(record.images.length)){
        this.shutdown.signal.throwIfAborted();
        if(this.art.get(key)!==record)break;
        const data=store?await store.read(sha):await this.network.image(row,sha,this.shutdown.signal);
        record.images.push('data:image/jpeg;base64,'+data.toString('base64'));
      }
    })()).catch(()=>{record.retry=Date.now()+15000;}).finally(()=>{record.busy=false;this.artLoads--;});
    return record.images.slice(0,limit);
  }
  async addRoot(selected){
    const base=await directory(await fsp.realpath(selected));
    const existing=this.roots.find(r=>r.path===base);if(existing)return existing;
    const home=await subdir(base,'CRAFTCODE LINK Games');
    // Short private directory leaves more of the Win32 path budget for the game.
    // Exclusive creation rejects even an unlikely collision with an existing library.
    const folder=path.join(home,require('node:crypto').randomBytes(6).toString('hex'));
    await fsp.mkdir(folder);
    await directory(folder);
    const root={id:path.basename(folder),path:base};
    await fsp.writeFile(path.join(folder,'.owner'),hashText(this.profile+root.id),{flag:'wx'});
    this.roots.push(root);this.save();return root;
  }
  async root(id){
    const r=this.roots.find(r=>r.id===id);if(!r)bad();
    const dir=await directory(path.join(r.path,'CRAFTCODE LINK Games',r.id));
    if((await fsp.readFile(path.join(dir,'.owner'),'utf8'))!==hashText(this.profile+r.id))bad();
    return dir;
  }
  async project(rootId,key){
    const dir=await subdir(await this.root(rootId),hashText(key).slice(0,32));
    const store=new BlockStore(await subdir(dir,'blocks'));
    const versions=await subdir(dir,'versions');
    const project={dir,store,versions};
    const row=this.rows.get(key);
    if(row?.rootId===rootId)require('./storage-ops.cjs').compactStore(project,row);
    return project;
  }
  async draft(source,rootId,onProgress,cancel){
    if(this.drafts.size>=2)busy();
    const id=randomUUID(),dir=path.join(await this.root(rootId),'.draft-'+id);
    await fsp.mkdir(dir,{mode:0o700});
    const d={dir,rootId,id};this.drafts.set(id,d);
    try{
      const journal=await recovery.begin(this,rootId,dir,id);
      try{d.data=await importBuild(source,dir,{signal:cancel?AbortSignal.any([this.shutdown.signal,cancel]):this.shutdown.signal,onProgress,onCheckpoint:journal.record});}
      finally{await journal.close();}
      return {...d.data,draft:id,files:d.data.files.map(({path,size})=>({path,size}))};
    }catch(error){
      this.drafts.delete(id);
      await recovery.finish(this,id).catch(()=>{});
      await fsp.rmdir(dir).catch(()=>{});
      throw error;
    }
  }
  async discard(id){
    const d=this.drafts.get(id);if(!d?.data||d.busy)busy();
    this.drafts.delete(id);
    await recovery.finish(this,id);
  }
  async publish(raw,onProgress){
    const d=this.drafts.get(raw.draft),old=raw.key?this.rows.get(raw.key):null;
    if(!d?.data||d.busy||!d.data.executables.includes(raw.entry)||raw.key&&!old?.own)bad();
    const friends=unique(raw.friends,512),groups=unique(raw.groups,64);
    if(friends.some(id=>!hex32(id)||!this.s.groups.friend(id))||
      groups.some(id=>!this.s.groups.snapshot().items.some(g=>g.id===id))||
      !Number.isSafeInteger(raw.until)||raw.until!==0&&raw.until<=Date.now())bad();
    if(!old&&[...this.rows.values()].filter(r=>r.own).length>=100)busy();
    const gameId=old?.envelope.header.gameId||randomUUID(),channel=raw.channel;
    const key=keyOf({publisher:this.profile,gameId,channel});
    if(old&&key!==raw.key)bad();
    const rootId=old?.rootId||d.rootId;
    if(this.jobs.has(key))busy();
    d.busy=true;
    const created={blocks:new Map(),documents:new Map()};
    let project,committed=false;
    try{
      project=await this.project(rootId,key);
      const {dir,store}=project;
      const clip=raw.trailer==null?null:video.prepare(raw.trailer);
      const media=raw.trailer===undefined?old?.trailer?.media:clip?.media;
      await space(dir,d.data.bytes+(clip?.media.size||0));
      const art=unique(raw.card.art,10).map(artBytes);
      const card={...raw.card,art:art.map(digest)};
      const build=await store.snapshot(d.dir,d.data,raw.entry,{signal:this.shutdown.signal,onProgress,onCreated:(sha,size)=>created.blocks.set(sha,size)});
      const {envelope,document}=publish(this.s.profile.root,{gameId,channel,revision:(old?.envelope.header.revision||0)+1,card,build});
      const trailer=video.signed(this.s.profile.root,envelope,media);
      for(const img of [...art,...(clip?.parts||[])])if(await store.put(digest(img),img))created.blocks.set(digest(img),img.length);
      if(await this.writeDocument(dir,envelope.header.buildId,document))created.documents.set(envelope.header.buildId,build);
      if(this.jobs.has(key)||this.rows.get(key)!==(old||undefined))busy();
      this.commit(key,{...old,own:true,envelope,trailer,rootId,friends,groups,until:raw.until,revoked:false});
      committed=true;this.editions.delete(key);this.network.notify();
      // The new signed edition is already durable. A cleanup error must not
      // invite the author to accidentally publish another revision.
      await require('./storage-ops.cjs').afterPublish(this,key,old,this.rows.get(key)).catch(()=>{});
    }finally{
      if(!committed&&project)await require('./storage-ops.cjs').discardPublication(project,created,old).catch(()=>{});
      d.busy=false;
    }
    await this.discard(d.id).catch(()=>{});return key;
  }
  async writeDocument(dir,id,document){
    if(!hex32(id)||digest(document)!==id)bad();
    const temp=path.join(dir,randomUUID()+'.tmp');
    const target=path.join(dir,id+'.json');
    try{
      const info=await fsp.lstat(target);
      if(!info.isFile()||info.nlink!==1||info.size!==document.length||!(await fsp.readFile(target)).equals(document))bad();
      return false;
    }catch(error){if(error.code!=='ENOENT')throw error;}
    const handle=await fsp.open(temp,'wx');
    try{
      try{await handle.writeFile(document);await handle.sync();}finally{await handle.close();}
      await fsp.rename(temp,target);return true;
    }finally{await fsp.rm(temp,{force:true});}
  }
  async edition(row){
    const h=row.envelope.header,key=keyOf(h);
    const previous=this.editions.get(key);
    if(previous?.id===h.buildId&&previous.rootId===row.rootId)return previous;
    const {dir,store}=await this.project(row.rootId,key);
    const document=await fsp.readFile(path.join(dir,h.buildId+'.json'));
    if(document.length!==h.length||digest(document)!==h.buildId)bad();
    const build=JSON.parse(document),blocks=verifyTree(build);
    const edition={document,build,store,blocks,id:h.buildId,rootId:row.rootId};
    if(this.editions.size>=4)this.editions.delete(this.editions.keys().next().value);
    this.editions.set(key,edition);return edition;
  }
  async prepare(row,rootId,signal){
    const h=row.envelope.header,key=keyOf(h);
    const p=await this.project(rootId,key);
    if(row.own||row.rootId===rootId){
      try{return {...p,...await this.edition(row)};}catch(error){if(row.own)throw error;}
    }
    const {build}=await receiveManifest(row.envelope,h.publisher,null,(pos,n)=>this.network.page(row,pos,n,signal),signal);
    await this.writeDocument(p.dir,h.buildId,Buffer.from(JSON.stringify(build)));
    return {...p,build};
  }
  get throttled(){
    return !!(this.limits.pausePlaying&&this.running.size||this.limits.pauseStreaming&&this.streaming);
  }
  reconcileLoad(){
    if(!this.throttled)return;
    for(const [key,job] of this.jobs){
      const row=this.rows.get(key);
      if(!row?.task||job.status!=='download'||job.controller.signal.aborted)continue;
      row.task={...row.task,status:'waiting',done:job.done};
      job.controller.abort();this.save();
    }
  }
  updateCount(){
    let n=0;
    for(const row of this.rows.values())if(row.current&&!row.revoked&&(row.current.buildId!==row.envelope.header.buildId||row.current.version!==row.envelope.header.card.version)&&
      (row.own||this.s.groups.friend(row.envelope.header.publisher)))n++;
    return n;
  }
  transferSnapshot(){
    const items=[];
    for(const [key,row] of this.rows){
      const t=this.jobs.get(key)||row.task;
      if(!t)continue;
      const h=row.envelope.header;
      const status=({waiting:'reconnecting',download:'receiving',install:'receiving',move:'receiving'})[t.status]||t.status;
      items.push({scope:'library',id:hashText(key),location:h.card.version,name:h.card.title,size:t.total||h.bytes,
        direction:'in',done:t.done||0,rate:t.rate||0,time:t.time||0,status,
        actions:['paused','failed'].includes(t.status)?['resume','cancel']:['download','waiting'].includes(t.status)?['pause','cancel']:[]});
    }
    return items;
  }
  transferAction(id,action){
    const key=[...this.rows.keys()].find(k=>hashText(k)===id);if(!key)bad();
    return this.track(require('./commands.cjs').command(this,{profile:this.profile,key,op:action}));
  }
  tick(){
    if(this.closed)return;
    this.network.tick();this.reconcileLoad();
    for(const [key,row] of this.rows){
      if(row.until&&Date.now()>=row.until&&!row.revoked){this.withdrawn(key);continue;}
      if(!this.throttled&&!this.running.has(key)&&row.task?.status==='waiting'&&!this.jobs.has(key)&&this.jobs.size<2&&(row.own||this.network.link(row.envelope.header.publisher,row.device)))this.start(key);
    }
  }
  start(key){
    const row=this.rows.get(key),task=row.task;
    if(this.jobs.has(key)||this.running.has(key)||!task||row.revoked||task.buildId!==row.envelope.header.buildId)busy();
    if(this.throttled)return true;
    const controller=new AbortController(),signal=controller.signal;
    const job={controller,status:'download',done:0,total:row.envelope.header.bytes,rate:0};
    this.jobs.set(key,job);
    let began=performance.now();
    const onProgress=(status,done,total)=>{
      if(job.status!==status)began=performance.now();
      Object.assign(job,{status,done,total,rate:Math.round(done*1000/Math.max(1,performance.now()-began))});
    };
    const authorize=()=>{
      signal.throwIfAborted();
      if(this.closed||this.rows.get(key)!==row||row.task!==task||row.revoked||this.running.has(key))bad();
      if(!row.own&&!task.repair)this.network.source(row);
    };
    const run=async()=>{
      let stageId;
      const beginStage=(dir,id)=>{
        stageId=id;return recovery.begin(this,task.rootId,dir,id,key);
      };
      try{
        authorize();
        const p=task.repair?{...await this.project(task.rootId,key),build:row.current.build}:await this.prepare(row,task.rootId,signal);
        const installed=await install({...p,beginStage,fetchBlock:(...a)=>{if(task.repair&&row.current.buildId!==row.envelope.header.buildId)bad();return this.network.fetch(row,...a);},authorize,signal,onProgress});
        const h=row.envelope.header;
        const current=task.repair?{...row.current,id:installed.id}:{id:installed.id,build:p.build,buildId:h.buildId,version:h.card.version};
        const retired=task.repair?row.current:row.previous;
        this.commit(key,{...row,current,previous:task.repair?row.previous:row.current,archive:[...(row.archive||[]),...(retired?[retired]:[])],rootId:task.rootId,task:null});
        this.editions.delete(key);
        await require('./storage-ops.cjs').prune(this,key,this.rows.get(key),p,job).catch(()=>{});
      }catch(error){
        if(!signal.aborted&&!this.closed&&this.rows.get(key)===row&&row.task===task){
          const online=row.own||this.network.link(row.envelope.header.publisher,row.device);
          task.status=online&&!error.retry?'failed':'waiting';task.error=online?(error.code==='ENOSPC'?'LIBRARY_DISK_FULL':error.message):'';
          this.save();
        }
      }finally{
        if(!this.closed)this.s.update?.();
        if(stageId)await recovery.finish(this,stageId).catch(()=>{});
        this.jobs.delete(key);
      }
    };
    job.promise=this.track(run());job.promise.catch(()=>{});return true;
  }
  async close(){
    this.closed=true;this.cacheReview=null;this.shutdown.abort();this.network.close();
    for(const job of this.jobs.values())job.controller.abort();
    await Promise.allSettled([...this.pending]);
    await Promise.allSettled([...this.drafts.keys()].map(id=>this.discard(id)));
    this.editions.clear();this.art.clear();
  }
}
module.exports={Library};
