'use strict';
const fs=require('node:fs/promises');
const {PREVIOUS_MAX}=require('../files/attachment-meta.cjs');
const {ShelfStorage,MAX:LIMIT,BLOCK}=require('../files/storage.cjs');
const {fileIdentity}=require('../files/saved-download.cjs');
const {MAX,validMeta,invalid}=require('./file-blobs.cjs');
const {lost}=require('../files/file-wire.cjs');
const {createHash}=require('node:crypto');

const LIVE_BLOCK=4*BLOCK;
const liveMeta=m=>m?.size>MAX&&m.size<=LIMIT&&Number.isSafeInteger(m.size)&&validMeta({...m,size:0});
const scope=t=>({group:t.group,channel:t.channel,scopeEpoch:t.scopeEpoch,scopeOwner:t.scopeOwner,scopeDevice:t.scopeDevice});
const match=(t,a)=>t&&t.group===a.group&&t.channel===a.channel&&t.meta.id===a.file;
const same=(m,n)=>m.id===n.id&&m.sha===n.sha&&m.size===n.size&&m.name===n.name;
const validOffer=(record,row)=>row?.live&&same(record.meta,row)&&row.author===record.publisher&&row.time===record.published;

// The host persists permission to relay, not the sender's path or payload.
// Local consent to receive, local permission to share and host approval have
// independent lifetimes even when the host is also a recipient.
class GroupRecovery{
  constructor(files){
    this.files=files;this.groups=files.groups;this.io=files.io;
    this.retry=new Map();this.opening=new Set();this.pending=false;
    this.rechecked=new WeakMap();
  }
  get records(){return this.groups.store.transfers;}
  get(kind,id){return this.records.get(kind+'/'+id);}
  put(kind,value){return this.groups.store.putTransfer(kind,value);}
  forget(row){
    if(!row||this.records.get(row.key)!==row)return;
    this.groups.store.forgetTransfer(row);
    this.retry.delete(row.key);
    this.files.changed(row.group,row.channel);
  }
  grant(t){
    if(this.get('share',t.meta.id))throw invalid();
    if([...this.records.values()].filter(r=>r.kind==='share').length>=16)throw invalid();
    const local=!!t.shelf;
    return this.put('share',{...scope(t),meta:t.meta,ownerUpload:t.ownerUpload,time:t.time,author:t.author,caption:t.caption||'',
      sourceDevice:local?this.groups.s.me.device:t.link.card.device,
      ...(local?{path:t.shelf.location(t.meta.id),identity:t.identity}:{})});
  }
  removeDownload(row){
    if(!row)return Promise.resolve();
    this.forget(row);
    return this.io.journal?.()?.discardClaim(row.claim,this.io.downloadRoots?.()??[this.io.downloads()])??Promise.resolve();
  }
  async clearDownloads(){
    await Promise.all([...this.records.values()].filter(r=>r.kind==='download').map(row=>this.removeDownload(row)));
  }
  release(row){
    if(!row)return;
    if(row.kind==='share'){
      this.forget(row);
      const current=this.files.live.get(row.meta.id);
      if(current)this.files.track(this.files.drop(current)).catch(()=>{});
      else if(row.ownerUpload)this.files.announce(row.group,row.channel,row.meta.id);
    }
    const claim=this.get('download',row.meta.id);
    if(!claim||claim.group!==row.group||claim.channel!==row.channel)return;
    const task=this.files.tasks.get(row.meta.id);
    if(task?.status==='downloading')this.files.track(this.files.cancelTask(task)).catch(()=>{});
    else this.files.track(this.removeDownload(claim)).catch(()=>{});
  }
  check(row){
    if(this.records.get(row.key)!==row||!this.files.transferContext(row)||this.groups.s.strict||this.groups.s.paused)throw lost();
  }
  // Recover a source only after revalidating the selected file. Reopening a
  // replaced path, including a symlink with the same basename, is not consent.
  async reopenSource(row,link){
    const files=this.files,meta=row.meta,shelf=new ShelfStorage(this.io.downloads());
    let active;
    try{
      this.check(row);
      const st=await fs.lstat(row.path,{bigint:true});
      if(!st.isFile()||st.isSymbolicLink()||fileIdentity(st)!==row.identity||st.size!==BigInt(meta.size)){
        this.release(row);throw invalid();
      }
      const offered=await shelf.offer(row.path,LIMIT,()=>this.check(row));
      this.check(row);
      const handle=shelf.sources.get(offered.id);
      if(fileIdentity(await handle.stat({bigint:true}))!==row.identity||!same({...offered,id:meta.id},meta)){
        this.release(row);throw invalid();
      }
      this.check(row);
      if(link&&!this.groups.fileAllowed(link))throw lost();
      shelf.sources.delete(offered.id);shelf.sources.set(meta.id,handle);
      active={...row,shelf,link,controller:new AbortController()};
      files.keep(active,true);
      if(link){
        const ok=await files.wire.request(link,'live-return',{group:row.group,channel:row.channel,file:meta.id,meta});
        if(ok!==true){
          if(ok===false)this.forget(row);
          throw lost();
        }
      }
    }catch(error){
      if(active&&files.live.get(meta.id)===active)await files.drop(active,true);
      else await shelf.close();
      throw error;
    }
  }
  acceptReturn(link,args){
    const row=this.get('share',args.file);
    if(!match(row,args)||!row.ownerUpload||row.author!==link.card.id||row.sourceDevice!==link.card.device||
      !liveMeta(args.meta)||!same(row.meta,args.meta))return false;
    this.check(row);
    const current=this.files.live.get(args.file);
    if(current)return current.link===link;
    this.files.keep({...row,link,controller:new AbortController()},true);
    return true;
  }
  async probe(row,link){
    const present=await this.files.wire.request(link,'live-probe',{group:row.group,channel:row.channel,file:row.meta.id});
    if(present===false&&this.records.get(row.key)===row&&!this.files.live.has(row.meta.id))this.release(row);
  }
  async checkPaused(row,link){
    // A publisher may withdraw while this device is offline. Revalidate
    // metadata once on reconnect without requesting a single payload block.
    const offers=await this.files.list(row.group,row.channel);
    this.check(row);
    if(!offers.some(offer=>validOffer(row,offer)))this.release(row);
    else this.rechecked.set(row,link);
  }
  wake(){
    if(this.pending||!this.records.size||!this.groups.active)return;
    this.pending=true;
    queueMicrotask(()=>{this.pending=false;this.run();});
  }
  run(){
    const files=this.files;
    if(!this.groups.active||this.groups.s.paused||this.groups.s.strict||this.groups.s.hidden)return;
    for(const row of [...this.records.values()]){
      const {key,meta,group,channel}=row;
      if(this.opening.has(key)||files.tasks.has(meta.id)||this.retry.get(key)>Date.now())continue;
      if(!files.transferContext(row)){this.release(row);continue;}
      const own=this.groups.authority(group);
      const link=own?null:this.groups.link(row.scopeOwner,row.scopeDevice);
      if(!own&&(!link?.largeGroupFiles||meta.size>PREVIOUS_MAX&&!link.extendedFiles))continue;
      let job;
      if(row.kind==='share'){
        if(files.live.has(meta.id))continue;
        if(row.path){
          if(this.opening.size>=3)continue;
          job=this.reopenSource(row,link);
        }else{
          const source=this.groups.link(row.author,row.sourceDevice);
          if(!source?.largeGroupFiles||meta.size>PREVIOUS_MAX&&!source.extendedFiles)continue;
          job=this.probe(row,source);
        }
      }else if(row.kind==='download'&&row.paused){
        if(this.opening.size>=4||this.rechecked.get(row)===link)continue;
        job=this.checkPaused(row,link);
      }else if(row.kind==='download'){
        if(files.tasks.size>=4||this.opening.size>=4)continue;
        job=files.download(group,channel,meta.id,row);
      }else continue;
      this.retry.set(key,Date.now()+5000);
      this.opening.add(key);
      files.track(job.catch(()=>{}).finally(()=>{this.opening.delete(key);}));
    }
  }
  async begin(t,row,resume,check){
    const room='Group-'+t.group;
    if(resume){
      this.check(resume);
      if(!validOffer(resume,row))throw invalid();
      t.resume=resume;t.done=resume.claim.offset;
      t.verifying=true;
      const {id,hash}=await t.shelf.reopen(row,room,resume.claim,verified=>{
        check();t.verified=verified;t.lastProgress=performance.now();this.files.changed(t.group,t.channel);
      });
      t.verifying=false;t.hash=hash;t.file=id;
      check();
    }else{
      t.file=await t.shelf.begin(row,room,true);
      check();t.hash=createHash('sha256');
      t.resume=this.put('download',{...scope(t),author:t.author,meta:t.meta,time:t.time,publisher:row.author,published:row.time,
        claim:{...t.shelf.resumeInfo(t.file),sha:row.sha,size:row.size,prefixSha:t.hash.copy().digest('hex')}});
    }
    t.initial=t.done;t.started=performance.now();
  }
  async checkpoint(t,paused=false){
    const row=t.resume;
    if(!row||this.records.get(row.key)!==row)return;
    let claim=row.claim;
    if(!t.suspension&&t.hash&&t.done>claim.offset&&t.done<t.meta.size){
      const point=await t.shelf.checkpoint(t.file);
      if(this.records.get(row.key)!==row||point.offset!==t.done||point.offset%LIVE_BLOCK)return;
      claim={...claim,...point,prefixSha:t.hash.copy().digest('hex')};
    }
    if(claim!==row.claim||row.paused!==paused)t.resume=this.put('download',{...row,claim,paused});
  }
}
module.exports={GroupRecovery,liveMeta,LIVE_BLOCK,match,validOffer};
