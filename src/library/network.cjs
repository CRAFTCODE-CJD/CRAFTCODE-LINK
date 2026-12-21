'use strict';
const {FileWire,lost}=require('../files/file-wire.cjs');
const {setTimeout:delay}=require('node:timers/promises');
const {hex32}=require('../direct/identity.cjs');
const {authenticate,PAGE,digest}=require('./manifest.cjs');
const CHUNK=96*1024;
const keyOf=h=>h.publisher+'/'+h.gameId+'/'+h.channel;
const fail=()=>{throw lost();};
const retry=()=>{throw Object.assign(lost(),{retry:true});};
function from64(value,length){
  if(typeof value!=='string'||value.length!==4*Math.ceil(length/3))fail();
  const data=Buffer.from(value,'base64');
  if(data.length!==length||data.toString('base64')!==value)fail();
  return data;
}
// FileWire accepts at most six simultaneous operations per link. Share four
// slots between downloads and artwork, leaving headroom for catalogue changes.
class LibraryWire extends FileWire{
  slots=new WeakMap();
  async request(link,op,args,signal){
    if(!link||!this.allowed(link))throw lost();
    const pool=this.slots.get(link)||{used:0,waiting:[]};
    this.slots.set(link,pool);
    if(pool.used>=4){
      if(pool.waiting.length>=24)retry();
      await new Promise(resolve=>pool.waiting.push(resolve));
    }else pool.used++;
    try{
      signal?.throwIfAborted();
      return await super.request(link,op,args,signal);
    }finally{
      if(pool.waiting.length)pool.waiting.shift()();
      else pool.used--;
    }
  }
}
class LibraryNetwork{
  constructor(library){
    this.lib=library;this.s=library.s;this.pending=new Map();this.next=new WeakMap();this.cache=new Map();this.offers=new Map();this.nextByte=0;
    this.wire=new LibraryWire('library',l=>this.allowed(l),(l,op,a)=>this.remote(l,op,a),undefined,
      (l,op,a)=>op==='seed-block'?!!this.seeder(l,a):!['card','manifest','block','access','image','trailer'].includes(op)||!!this.publication(l,a));
  }
  allowed(l){
    return !!(l?.library&&!this.lib.closed&&!this.s.hidden&&this.s.groups.fileAllowed(l));
  }
  link(id,device){return this.s.linksTo(id).find(l=>(!device||l.card.device===device)&&this.allowed(l));}
  eligible(row,id){
    return row.own&&this.s.groups.friend(id)&&!row.revoked&&(!row.until||row.until>Date.now())&&
      (row.friends.includes(id)||row.groups.some(group=>{
        const r=this.s.groups.records.get(group);
        const view=this.s.groups.authority(group)||(r?.view&&!r.move&&!r.view.transferring&&this.s.groups.link(r.owner,r.device)&&r.view);
        return view?.members?.some(m=>m.id===id);
      }));
  }
  publication(l,a){
    const row=this.lib.rows.get(a.key);
    if(!row||!this.eligible(row,l.card.id)||row.envelope.header.buildId!==a.buildId||
      row.envelope.header.revision!==a.revision)fail();
    return row;
  }
  ref(row){
    const h=row.envelope.header;
    return {key:keyOf(h),buildId:h.buildId,revision:h.revision};
  }
  notify(){
    this.cache.clear();
    for(const l of this.s.links)if(this.allowed(l))this.wire.request(l,'changed',{}).catch(()=>{});
  }
  seeder(l,a){
    const row=this.lib.rows.get(a.key);
    if(!row?.sharing||row.revoked||row.own||row.current?.buildId!==a.buildId||
      row.envelope.header.buildId!==a.buildId||row.envelope.header.revision!==a.revision||!this.allowed(l))fail();
    this.source(row);return row;
  }
  async remote(l,op,a){
    if(op==='seed-block'){
      const source=this.seeder(l,a);
      if(!await this.wire.request(this.source(source),'access',{...this.ref(source),recipient:l.card.id}))fail();
      const edition=await this.lib.edition(source);
      this.seeder(l,a);
      return this.serveBlock(l,source,a,edition);
    }
    if(op==='changed'){this.next.delete(l);return true;}
    if(op==='list'){
      return [...this.lib.rows.values()].filter(r=>this.eligible(r,l.card.id)).map(r=>this.ref(r)).slice(0,100);
    }
    const row=this.publication(l,a);
    if(op==='volunteer'){
      const set=this.offers.get(l)||new Set();this.offers.set(l,set);
      if(a.enabled===true)set.add(a.key);else set.delete(a.key);
      return true;
    }
    if(op==='sources')return [...this.offers].filter(([peer,keys])=>peer!==l&&this.allowed(peer)&&keys.has(a.key)&&
      this.eligible(row,peer.card.id)).slice(0,8).map(([peer])=>peer.card.id);
    if(op==='card')return {envelope:row.envelope,trailer:row.trailer,until:row.until,groups:row.groups.filter(id=>{
      const r=this.s.groups.records.get(id);
      return (r?.group||r?.view)?.members?.some(m=>m.id===l.card.id);
    })};
    if(op==='access'){
      if(!hex32(a.recipient)||!this.s.groups.friend(a.recipient)||!this.eligible(row,a.recipient))fail();
      return true;
    }
    const edition=await this.lib.edition(row);
    this.publication(l,a);
    if(op==='trailer'){
      const {sha,size}=require('./trailer.cjs').block(row.trailer?.media,a.index);
      const data=await this.serveBlock(l,row,a,{store:edition.store,blocks:new Map([[sha,size]])});
      this.publication(l,a);
      return data;
    }
    if(op==='image'){
      if(!row.envelope.header.card.art.includes(a.sha)||!Number.isSafeInteger(a.offset)||a.offset<0||a.offset%CHUNK)fail();
      const bytes=await edition.store.read(a.sha);
      if(bytes.length>260000||a.offset>=bytes.length)fail();
      return bytes.subarray(a.offset,a.offset+CHUNK).toString('base64');
    }
    if(op==='manifest'){
      if(!Number.isSafeInteger(a.offset)||a.offset<0||a.offset%PAGE||a.offset>=edition.document.length)fail();
      return edition.document.subarray(a.offset,a.offset+PAGE).toString('base64');
    }
    if(op!=='block')fail();
    return this.serveBlock(l,row,a,edition);
  }
  async serveBlock(l,row,a,edition){
    const size=edition.blocks.get(a.sha);
    if(!size||!Number.isSafeInteger(a.offset)||a.offset<0||a.offset>=size||a.offset%CHUNK)fail();
    const cacheKey=a.key+'/'+a.sha;
    let data=this.cache.get(cacheKey);
    if(!data){
      if(this.cache.size>=4)this.cache.delete(this.cache.keys().next().value);
      data=edition.store.read(a.sha,size);this.cache.set(cacheKey,data);
      data.catch(()=>this.cache.delete(cacheKey));
    }
    const {kib}=this.lib.limits;
    if(this.lib.throttled)return null;
    const rate=Math.min(kib||Infinity,this.s.roomInfo()?512:Infinity);
    if(Number.isFinite(rate)){
      const now=performance.now(),at=Math.max(now,this.nextByte);
      if(at-now>9500)fail();
      this.nextByte=at+1000*Math.min(size-a.offset,CHUNK)/(Math.max(64,rate)*1024);
      if(at>now)await delay(at-now,undefined,{signal:this.lib.shutdown.signal});
    }
    return (await data).subarray(a.offset,a.offset+CHUNK).toString('base64');
  }
  async sync(l){
    if(!this.allowed(l)||this.pending.has(l)||Date.now()<(this.next.get(l)||0))return;
    this.next.set(l,Date.now()+30000);
    const work=this.refresh(l);this.pending.set(l,work);
    try{await work;}finally{this.pending.delete(l);}
  }
  async refresh(l){
    const list=await this.wire.request(l,'list',{});
    if(!Array.isArray(list)||list.length>100)fail();
    const publisher=l.card.id,seen=new Set();
    for(const ref of list){
      if(!this.allowed(l)||typeof ref?.key!=='string'||ref.key.length>130||!hex32(ref.buildId))fail();
      const old=this.lib.rows.get(ref.key);
      if(old?.own||old&&old.envelope.header.publisher!==publisher)fail();
      seen.add(ref.key);
      if(old&&!old.revoked&&old.envelope.header.revision===ref.revision&&old.envelope.header.buildId===ref.buildId)continue;
      const response=await this.wire.request(l,'card',ref);
      const h=authenticate(response.envelope,publisher,old?.envelope.header);
      if(!this.allowed(l)||keyOf(h)!==ref.key||h.buildId!==ref.buildId||h.revision!==ref.revision||
        !Number.isSafeInteger(response.until)||response.until<0||!Array.isArray(response.groups)||response.groups.length>64)fail();
      const groups=response.groups.filter(id=>typeof id==='string'&&this.s.groups.records.has(id));
      this.lib.received(ref.key,response.envelope,groups,response.until,l.card.device,response.trailer);
    }
    if(this.allowed(l))for(const [key,row] of this.lib.rows){
      if(!row.own&&!row.revoked&&row.device===l.card.device&&row.envelope.header.publisher===publisher&&!seen.has(key))
        this.lib.withdrawn(key);
    }
  }
  source(row){
    const l=this.link(row.envelope.header.publisher,row.device);
    if(!l||row.revoked||row.until&&row.until<=Date.now())fail();
    return l;
  }
  async video(row,index,sha,size,signal){
    const data=Buffer.alloc(size);
    const ref=this.ref(row);
    let next=0;
    const fetch=async()=>{
      while(next<size){
        if(signal.aborted||row!==this.lib.rows.get(ref.key))fail();
        const offset=next;next+=CHUNK;
        const raw=await this.wire.request(this.source(row),'trailer',{...ref,index,sha,offset},signal);
        from64(raw,Math.min(CHUNK,size-offset)).copy(data,offset);
      }
    };
    try{await Promise.all([fetch(),fetch(),fetch()]);}finally{next=size;}
    return data;
  }
  async image(row,sha,signal){
    const parts=[];
    for(let offset=0;offset<260000;offset+=CHUNK){
      const raw=await this.wire.request(this.source(row),'image',{...this.ref(row),sha,offset},signal);
      if(typeof raw!=='string'||raw.length>CHUNK*4/3)fail();
      const bytes=Buffer.from(raw,'base64');parts.push(bytes);
      const data=Buffer.concat(parts);
      if(digest(data)===sha&&data.length<=260000&&data[0]===255&&data[1]===216)return data;
      if(bytes.length!==CHUNK)fail();
    }
    fail();
  }
  async page(row,offset,length,signal){
    const l=this.source(row);
    return from64(await this.wire.request(l,'manifest',{...this.ref(row),offset},signal),length);
  }
  async fetch(row,sha,size,signal){
    const origin=this.source(row);
    let peers=[];
    try{
      const ids=await this.wire.request(origin,'sources',this.ref(row),signal);
      if(Array.isArray(ids)&&ids.length<=8)peers=ids.filter(hex32).map(id=>this.link(id)).filter(Boolean);
    }catch{signal.throwIfAborted();}
    const data=Buffer.alloc(size);
    let pos=0;
    const run=async()=>{
      while(pos<size){
        const offset=pos;pos+=CHUNK;
        const rate=Math.min(this.lib.limits.kib||Infinity,this.s.roomInfo()?512:Infinity);
        if(Number.isFinite(rate)){
          const now=performance.now(),at=Math.max(now,this.nextFetch||0);
          this.nextFetch=at+1000*Math.min(size-offset,CHUNK)/(rate*1024);
          if(at>now)await delay(at-now,undefined,{signal});
        }
        const l=this.source(row);
        const args={...this.ref(row),sha,offset};
        const peer=[l,...peers][(offset/CHUNK)%(1+peers.length)];
        let raw;
        if(peer!==l){
          try{raw=await this.wire.request(peer,'seed-block',args,signal);}
          catch{signal.throwIfAborted();}
        }
        if(!raw)raw=await this.wire.request(l,'block',args,signal);
        if(raw===null)retry();
        from64(raw,Math.min(size-offset,CHUNK)).copy(data,offset);
      }
    };
    await Promise.all([run(),run(),run(),run()]);
    if(digest(data)!==sha)throw Error('LIBRARY_INVALID_BUILD');
    return data;
  }
  volunteer(row){
    const l=this.source(row);
    return this.wire.request(l,'volunteer',{...this.ref(row),enabled:!!row.sharing});
  }
  tick(){
    for(const l of this.offers.keys())if(!this.allowed(l))this.offers.delete(l);
    for(const l of this.s.links)void this.sync(l).catch(()=>{});
    if(!this.nextVolunteer||this.nextVolunteer<Date.now()){
      this.nextVolunteer=Date.now()+30000;
      for(const row of this.lib.rows.values())if(row.sharing&&!row.revoked&&this.link(row.envelope.header.publisher))
        Promise.resolve().then(()=>this.volunteer(row)).catch(()=>{});
    }
  }
  close(){this.wire.close();this.cache.clear();}
}
module.exports={LibraryNetwork,keyOf};
