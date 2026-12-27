'use strict';
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {ShelfStorage,BLOCK}=require('../files/storage.cjs');
const {FileWire,lost,uuid}=require('../files/file-wire.cjs');
const {MAX_FILE,supportsSize,validMeta}=require('../files/attachment-meta.cjs');
const {validateChat,exactKeys,TokenBucket}=require('../core/protocol.cjs');
const {tr}=require('../native-language.cjs');
const {removeSavedDownload}=require('../files/saved-download.cjs');

const {FILE_CHUNK}=require('../direct/links.cjs');
function decoded(data,expected){
  if(typeof data!=='string'||data.length!==4*Math.ceil(expected/3))throw invalid();
  const bytes=Buffer.from(data,'base64');
  if(bytes.length!==expected||bytes.toString('base64')!==data)throw invalid();
  return bytes;
}
const unavailable=()=>Error(tr('Вложение недоступно. Попросите друга поделиться им снова.'));
const invalid=()=>Error(tr('Некорректная команда.'));
const actions={offer:[],clip:['kind','bytes'],withdraw:['messageId'],cancel:['messageId'],download:['messageId'],reveal:['messageId'],preview:['messageId'],played:['messageId']};
const validText=value=>typeof value==='string'&&value.length<=1024&&(!value||validateChat(value)===value);
const member=(r,device)=>r?.roster.find(p=>p.device===device);

class GameFiles{
  constructor(service,io){
    this.s=service;this.io=io;this.work=new Set();this.room=null;this.items=new Map();this.downloads=new Map();this.receipts=new Map();this.starts=new WeakMap();
    this.wire=new FileWire('game-file',link=>!!this.scope(link),(link,op,a)=>this.remote(link,op,a),link=>this.scope(link),
      (link,op,a)=>{if(op==='read'||op==='source')this.checkItem(this.items.get(a.id),op==='read'?link.card.device:a.reader);return true;},()=>service.fileBudget);
  }
  track(job){
    this.work.add(job);
    const done=()=>this.work.delete(job);job.then(done,done);return job;
  }
  get transferring(){
    if(this.selecting || this.downloads.size)return true;
    const now=Date.now();
    for(const item of this.items.values())for(const reader of item.readers.values())
      if(reader.busy || reader.until>now && reader.pos<item.attachment.size)return true;
    return false;
  }
  scope(link){
    const r=this.room,c=link?.card,p=member(r,c?.device);
    if(!r||!p||p.id!==c.id||!link.lanFiles||link.socket.destroyed||this.s.paused||this.s.strict||this.s.blocked(c.id)||
      !r.host&&p.slot!==1||!this.s.game.links(c.id).includes(link))return;
    const ticket=r.host?p.ticket:r.ticket;
    return uuid(ticket)?r.id+'/'+ticket:undefined;
  }
  supported(){return !!this.room && (this.room.host||!!this.scope(this.s.game.link(this.room.owner)));}
  require(profile,id,localWithdrawal=false){
    if(profile!==this.s.me?.id||id!==this.room?.id||!this.room||this.s.game.active!==this.room||
      !member(this.room,this.s.me.device)||this.room.waiting||this.s.strict||this.s.paused)throw unavailable();
    if(!localWithdrawal&&!this.supported())throw Error(tr('Для вложений в LAN обновите LINK у организатора.'));
    return this.room;
  }
  reconcile(){
    const active=this.s.game.active;
    const r=this.io&&!this.s.paused&&!this.s.strict&&active&&!active.waiting&&member(active,this.s.me?.device)?active:null;
    if(r!==this.room){
      this.wire.close();
      for(const t of this.downloads.values()){t.cancelled=true;t.abort?.abort();}
      if(this.shelf)this.track(this.shelf.close());
      this.downloads.clear();this.items.clear();this.receipts.clear();this.selecting=null;this.room=r;
      this.shelf=r?new ShelfStorage(this.io.downloads(),this.io.journal?.()):null;
    }
    if(!r)return;
    for(const item of this.items.values()){
      const author=member(r,item.device);
      if(!author||this.s.blocked(author.id)){
        item.offline=true;this.cancel(item.id);this.track(this.shelf.remove(item.id));
      }
      for(const [device,ticket] of item.audience){
        const p=member(r,device);
        if(!p||this.s.blocked(p.id)||p.ticket!==ticket){item.audience.delete(device);item.readers.delete(device);}
      }
      if(item.withdrawTicket)this.forwardWithdrawal(item);
    }
  }
  disconnected(link){
    this.wire.disconnected(link);
    for(const [id,t] of this.downloads)if(t.link===link)this.cancel(id,true);
    this.s.update();
  }
  state(entry){
    if(!entry.attachment)return entry;
    const item=this.items.get(entry.id),t=this.downloads.get(entry.id);
    const own=entry.device===this.s.me.device;
    const reachable=own||!!(item&&!item.offline&&this.scope(this.linkTo(item.device)));
    const state=item?.saved?'saved':!item||item.withdrawn?'withdrawn':t?'receiving':!reachable?'offline':item.failed?'failed':'offered';
    return {...entry,attachment:{...entry.attachment,state,played:item?.played===true,...(t?{pos:t.pos,bytesPerSecond:Math.round(t.pos*1000/Math.max(1,performance.now()-t.start))}:{})}};
  }
  transferSnapshot(){
    const r=this.room;
    if(!r||this.s.game.active!==r||this.s.paused||this.s.strict)return [];
    const rows=[];
    const visible=new Set(r.messages.map(m=>m.id)),supported=this.supported(),me=this.s.me.device,now=Date.now();
    for(const item of this.items.values()){
      const author=member(r,item.device),t=this.downloads.get(item.id),own=item.device===me;
      if(item.withdrawn&&!item.saved||!author||this.s.blocked(author.id))continue;
      const readers=own?[...item.readers.values()].filter(cursor=>cursor.until>now&&!cursor.finished):[];
      // Clearing local text does not revoke a share. Keep the author's stop
      // action available even after the last reader finished or disconnected.
      if(!own&&!visible.has(item.id)&&!t)continue;
      const a=this.state({id:item.id,attachment:item.attachment,device:item.device}).attachment;
      let eligible=false;try{this.checkItem(item,me);eligible=true;}catch{}
      const actions=own?['withdraw']:!supported?[]:a.state==='saved'?['reveal']:t?['cancel']:eligible&&['offered','failed'].includes(a.state)?['download']:[];
      // When several guests pull the same file at once, the progress is for the slowest current reader.
      const send=readers.sort((a,b)=>a.pos-b.pos)[0];
      const sent=own&&[...item.readers.values()].some(cursor=>cursor.finished);
      const state=send?'sending':sent?'sent':!t&&!item.saved&&item.cancelled?'cancelled':!t&&!item.saved&&item.failed?'failed':a.state;
      rows.push({scope:'lan',room:r.id,id:item.id,name:a.name,location:r.title||r.name||'',direction:own?'out':'in',
        status:state,done:a.state==='saved'||!send&&sent?a.size:t?.pos||send?.pos||0,size:a.size,
        rate:t&&performance.now()-t.lastProgress<4000?a.bytesPerSecond:send&&performance.now()-send.lastProgress<4000?Math.round(send.pos*1000/Math.max(1,performance.now()-send.started)):0,actions,time:item.time});
    }
    return rows;
  }
  linkTo(device){
    const r=this.room,p=r&&(r.host?member(r,device):r.owner);
    return p&&this.s.game.link(p);
  }
  round(link,op,args,signal){return this.wire.request(link,op,args,signal);}
  receive(link,msg){return this.track(this.wire.receive(link,msg));}
  add(author,id,attachment,text,time){
    const r=this.room;
    if(!author||this.s.blocked(author.id)||!uuid(id)||!validMeta(attachment)||!validText(text)||this.items.has(id)||
      r.messages.some(e=>e.id===id)||!Number.isSafeInteger(time))throw invalid();
    if(this.items.size>=80){
      // A host can be relaying someone else's file. Never recycle a local
      // source, an in-flight write or a reader waiting for its next block.
      const now=Date.now();
      const idle=[...this.items.values()].filter(item=>!this.downloads.has(item.id)&&!item.withdrawTicket&&
        ![...item.readers.values()].some(cursor=>cursor.busy||cursor.until>now));
      const expired=idle.find(item=>item.withdrawn||item.offline)||
        idle.find(item=>item.device!==this.s.me.device);
      if(!expired)throw Error(tr('Дождитесь завершения операции.'));
      this.items.delete(expired.id);
      this.track(this.shelf.remove(expired.id));
    }
    const item={id,device:author.device,attachment,time,audience:new Map(r.roster.map(p=>[p.device,p.ticket])),readers:new Map()};
    this.items.set(id,item);
    this.s.game.append({id,name:author.name,device:author.device,text,time,attachment});return item;
  }
  notify(op,args,except){
    for(const p of this.room.roster.slice(1)){
      if(p.device===except)continue;
      const link=this.s.game.link(p);
      if(this.scope(link)&&(!args.attachment||supportsSize(link,args.attachment.size)))this.track(this.round(link,op,args).catch(()=>{}));
    }
  }
  publish(author,a){
    const time=Date.now();
    this.add(author,a.id,a.attachment,a.text,time);
    this.notify('entry',{id:a.id,attachment:a.attachment,text:a.text,time,device:author.device},author.device);
    return time;
  }
  async offer(profile,room,selection,caption='',kind,bytes){
    const r=this.require(profile,room),shelf=this.shelf;
    if(this.selecting===r)throw Error(tr('Дождитесь завершения операции.'));
    if(shelf.sourcesFull)throw Error(tr('Достигнут лимит файлов в LAN. Откройте «Передачи файлов» и отзовите доступ к ненужным файлам.'));
    if(!validText(caption))throw invalid();
    this.selecting=r;let id;
    try{
      let meta;
      if(kind!==undefined)meta=shelf.clip(kind,bytes);
      else if(selection?.bytes)meta=shelf.memory(selection.name,selection.bytes);
      else{
        const path=selection?.filename??await this.io.choose();
        if(!path)return false;
        if(r!==this.require(profile,room))throw lost();
        // Avoid hashing an entire build when an older host cannot forward it.
        if(!r.host){
          const owner=this.linkTo(r.owner.device);
          if(!supportsSize(owner,MAX_FILE)){
            const {size}=await fs.stat(path);
            if(r!==this.require(profile,room))throw lost();
            if(size<=MAX_FILE&&!supportsSize(this.linkTo(r.owner.device),size))
              throw Error(tr('Для вложений в LAN обновите LINK у организатора.'));
          }
        }
        meta=await shelf.offerSelection(path,MAX_FILE,this.io.checks,selection?.draft);
      }
      let attachment;({id,...attachment}=meta);if(kind)attachment.clip=kind;
      if(r!==this.require(profile,room)||!validMeta(attachment))throw unavailable();
      if(!r.host&&!supportsSize(this.linkTo(r.owner.device),attachment.size))
        throw Error(tr('Для вложений в LAN обновите LINK у организатора.'));
      const author=member(r,this.s.me.device),a={id,attachment,text:caption};
      if(r.host)this.publish(author,a);
      else{
        const item=this.add(author,id,attachment,caption,Date.now());
        try{await this.round(this.linkTo(r.owner.device),'offer',a);}
        catch(error){this.withdraw(item);throw error;}
        if(this.room!==r||this.s.paused||this.s.strict)throw lost();
      }
      return true;
    }catch(error){if(id)await shelf.remove(id);throw error;}
    finally{if(this.selecting===r)this.selecting=null;}
  }
  checkItem(item,reader){
    const r=this.room,p=member(r,reader),author=member(r,item?.device);
    if(!p||!author||this.items.get(item?.id)!==item||!item||item.withdrawn||item.offline||!item.audience.has(reader)||
      item.audience.get(reader)!==p.ticket||this.s.blocked(p.id)||this.s.blocked(author.id)||this.s.paused||this.s.strict)throw unavailable();
  }
  async read(item,reader,token,pos,chunk=false,signal){
    this.checkItem(item,reader);
    if(!uuid(token)||!Number.isSafeInteger(pos)||pos<0||pos%BLOCK||pos>=Math.max(1,item.attachment.size))throw invalid();
    let cursor=item.readers.get(reader);
    if(!cursor||cursor.token!==token||cursor.until<Date.now()){
      if(pos||cursor?.busy)throw invalid();
      cursor={token,pos:0,started:performance.now()};item.readers.set(reader,cursor);
    }
    if(pos!==cursor.pos||cursor.busy)throw invalid();
    cursor.busy=true;cursor.until=Date.now()+60000;
    try{
      const length=Math.min(chunk?FILE_CHUNK:BLOCK,item.attachment.size-pos);
      let data;
      if(item.device===this.s.me.device){
        data=!length?'':chunk?(await this.shelf.readBytes(item.id,pos,length)).toString('base64'):await this.shelf.read(item.id,pos);
      }else{
        if(!this.room.host)throw invalid();
        // An older publisher can serve a new reader through a newer host.
        // Never speculate past this one authorized request or cache its bytes.
        const link=this.linkTo(item.device),bulk=chunk&&link?.lanChunks;
        const parts=[];
        for(let offset=0;offset<length||offset===0;offset+=bulk?FILE_CHUNK:BLOCK){
          if(this.s.fileBudget?.limit)await this.s.fileBudget.wait(Math.min(bulk?FILE_CHUNK:BLOCK,length-offset),signal);
          this.checkItem(item,reader);
          if(item.readers.get(reader)!==cursor||link!==this.linkTo(item.device))throw unavailable();
          const value=await this.round(link,'source',{id:item.id,reader,token,pos:pos+offset,...(bulk?{chunk:1}:{})},signal);
          parts.push(decoded(value,Math.min(bulk?FILE_CHUNK:BLOCK,length-offset)));
        }
        data=Buffer.concat(parts,length).toString('base64');
      }
      this.checkItem(item,reader);
      if(item.readers.get(reader)!==cursor||typeof data!=='string'||data.length!==4*Math.ceil(length/3))throw invalid();
      cursor.pos+=length;cursor.lastProgress=performance.now();cursor.finished=cursor.pos===item.attachment.size;return data;
    }catch(error){if(item.readers.get(reader)===cursor)item.readers.delete(reader);throw error;}
    finally{cursor.busy=false;}
  }
  withdraw(item){
    if(this.items.get(item.id)!==item||item.withdrawn)return;
    item.withdrawn=true;item.readers.clear();this.cancel(item.id);this.track(this.shelf.remove(item.id));this.s.update();
  }
  forwardWithdrawal(item){
    // The local source is already closed. Only retry notification to the
    // original host after a roster refresh within this same admission.
    const r=this.room;
    if(!r||r.host||!r.ticket||item.withdrawTicket!==r.ticket||item.device!==this.s.me.device||
      !item.withdrawn||this.items.get(item.id)!==item)return;
    const link=this.linkTo(r.owner.device);
    if(!this.scope(link)||item.notifying===link)return;
    item.notifying=link;
    this.track(this.round(link,'withdraw',{id:item.id}).then(()=>{
      delete item.withdrawTicket;
    }).catch(()=>{}).finally(()=>{
      if(item.notifying===link)delete item.notifying;
    }));
  }
  async remote(link,op,a){
    const r=this.room,p=member(r,link.card.device);
    if(op==='offer' && r.host && exactKeys(a,['id','attachment','text'])){
      let rate=this.starts.get(link);if(!rate){rate=new TokenBucket(1,5);this.starts.set(link,rate);}
      if(!rate.take())throw invalid();
      return this.publish(p,a);
    }
    if(op==='entry'&&!r.host&&exactKeys(a,['id','attachment','text','time','device'])&&a.device!==this.s.me.device){
      this.add(member(r,a.device),a.id,a.attachment,a.text,a.time);return true;
    }
    const item=this.items.get(a.id);if(!item)throw unavailable();
    if(op==='read'||op==='source'){
      const source=op==='source',chunk=Object.hasOwn(a,'chunk');
      if(chunk&&(!link.lanChunks||a.chunk!==1))throw invalid();
      if(!exactKeys(a,['id','pos','token',...(source?['reader']:[]),...(chunk?['chunk']:[])]))throw invalid();
      if(source){
        if(r.host||item.device!==this.s.me.device)throw invalid();
        return this.read(item,a.reader,a.token,a.pos,chunk);
      }
      if(!r.host)throw invalid();
      return this.read(item,p.device,a.token,a.pos,chunk);
    }
    if(op==='withdraw'&&exactKeys(a,['id'])){
      if(r.host&&item.device!==p.device)throw invalid();
      this.withdraw(item);if(r.host)this.notify('withdraw',{id:item.id},p.device);return true;
    }
    throw invalid();
  }
  cancel(id,failed=false){
    const t=this.downloads.get(id);if(!t)return;
    t.cancelled=true;t.abort?.abort();this.downloads.delete(id);
    if(failed)t.item.failed=true;
    t.item.cancelled=!failed;
    if(t.local)this.track(t.shelf.cancel(t.local).catch(()=>{}));
    this.s.update();
  }
  async download(item){
    const r=this.room,reader=this.s.me.device;
    this.checkItem(item,reader);
    if(item.device===reader||item.saved||this.downloads.has(item.id)||this.downloads.size>=4||this.receipts.size>=4096)throw invalid();
    const t={shelf:this.shelf,link:this.linkTo(item.device),token:randomUUID(),start:performance.now(),item,pos:0,abort:new AbortController()};
    if(!this.scope(t.link))throw lost();
    const fresh=()=>{if(t.cancelled||r!==this.room||this.downloads.get(item.id)!==t||!this.scope(t.link))throw lost();this.checkItem(item,reader);};
    item.cancelled=false;item.failed=false;this.downloads.set(item.id,t);this.s.update();
    try{
      t.shelf.downloads=this.io.downloads();
      t.local=await t.shelf.begin(item.attachment,'LAN-'+r.id);
      fresh();
      do{
        const media=this.s.roomInfo?.()||this.s.library?.streaming||this.s.voiceChannels?.local||this.s.voiceChannels?.rooms?.size;
        const chunk=t.link.lanChunks&&item.attachment.size>=FILE_CHUNK&&(!media||this.s.preferFiles===true);
        const a={id:item.id,token:t.token,pos:t.pos,...(chunk?{chunk:1}:{})};
        if(!r.host&&this.s.fileBudget?.limit){
          await this.s.fileBudget.wait(Math.min(chunk?FILE_CHUNK:BLOCK,item.attachment.size-t.pos),t.abort.signal);
          fresh();
        }
        const data=r.host?await this.read(item,reader,t.token,t.pos,chunk,t.abort.signal):await this.round(t.link,'read',a,t.abort.signal);
        fresh();
        const bytes=decoded(data,Math.min(chunk?FILE_CHUNK:BLOCK,item.attachment.size-t.pos));
        const next=await t.shelf.putBytes(t.local,t.pos,bytes,(filename,identity)=>{
          fresh();this.receipts.set(item.id,{filename,identity,room:r.id,...item.attachment});
        });
        if(next.done){item.saved=t.local;break;}
        fresh();t.pos=next.pos;t.lastProgress=performance.now();this.s.update();
      }while(true);
      return true;
    }catch(error){if(t.cancelled)return false;item.failed=true;throw error;}
    finally{
      if(t.local&&!item.saved)await t.shelf.cancel(t.local);
      if(this.downloads.get(item.id)===t)this.downloads.delete(item.id);this.s.update();
    }
  }
  async clearDownloads(id,through){
    const r=this.room;if(!r||r.id!==id)return;
    if(this.purging===r)throw Error(tr('Дождитесь завершения операции.'));
    const cutoff=through===null?-1:r.messages.findIndex(e=>e.id===through);
    if(through!==null&&cutoff<0)return;
    const keep=new Set(r.messages.slice(cutoff+1).map(e=>e.id));
    for(const key of this.downloads.keys())if(!keep.has(key))this.cancel(key);
    const pending=[...this.receipts].filter(([key])=>!keep.has(key));
    const result={removed:0,kept:0,failed:0};
    this.purging=r;
    try{
      for(const [key,receipt] of pending){
        const allow=()=>this.room===r&&!this.downloads.has(key)&&this.receipts.get(key)===receipt;
        try{
          const roots=this.io.downloadRoots?.()??[this.io.downloads()];
          const status=await removeSavedDownload(roots,receipt,allow);
          if(status==='removed'||status==='missing'){
            result.removed++;this.receipts.delete(key);
            const item=this.items.get(key);if(item?.saved){this.shelf.completed.delete(item.saved);delete item.saved;}
          }else result.kept++;
        }catch{result.failed++;}
      }
      return result;
    }finally{if(this.purging===r)this.purging=null;this.s.update();}
  }
  command(raw){
    const {action,room,profileId,messageId}=raw;
    if(!Object.hasOwn(actions,action)||!exactKeys(raw,['op','action','room','profileId',...actions[action]]))throw invalid();
    const r=this.require(profileId,room,action==='withdraw');
    if(action==='clip'&&!['voice','circle'].includes(raw.kind))throw invalid();
    if(action==='offer'||action==='clip')return this.track(this.offer(profileId,room,undefined,'',action==='clip'?raw.kind:undefined,raw.bytes));
    const item=this.items.get(messageId);if(!item)throw unavailable();
    if(action==='played'){
      if(item.device===this.s.me.device||!item.saved||!['voice','circle'].includes(item.attachment.clip)||
        !r.messages.some(e=>e.id===messageId&&e.device===item.device))throw invalid();
      item.played=true;this.s.update();return true;
    }
    if(action==='download')return this.track(this.download(item));
    if(action==='cancel'){this.cancel(messageId);return true;}
    if(action==='withdraw'){
      if(item.device!==this.s.me.device||item.withdrawn)throw invalid();
      this.withdraw(item);
      if(!r.host){
        item.withdrawTicket=r.ticket;
        this.forwardWithdrawal(item);
        return true;
      }
      this.notify('withdraw',{id:item.id});return true;
    }
    if(action==='reveal'&&item.saved)return this.io.reveal(this.shelf.location(item.saved));
    if(action==='preview'&&(item.saved||item.device===this.s.me.device&&!item.withdrawn))return this.track(this.shelf.preview(item.saved||item.id,item.attachment));
    throw unavailable();
  }
}
module.exports={GameFiles};
