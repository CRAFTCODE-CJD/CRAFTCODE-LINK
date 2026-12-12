'use strict';
const fs=process.versions.electron?require('original-fs').promises:require('node:fs/promises');
const path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const {sign,verify,publicId,hex32}=require('../direct/identity.cjs');

const BLOCK=4*1024**2, PAGE=24*1024, CAP=64*1024**3, MAX_DOCUMENT=16*1024**2;
const digest=data=>createHash('sha256').update(data).digest('hex');
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
const invalid=()=>Error('LIBRARY_INVALID_BUILD');
function requireValid(value){if(!value)throw invalid();}
function fields(object,keys){
  requireValid(object&&typeof object==='object'&&!Array.isArray(object)&&
    Object.keys(object).length===keys.length&&keys.every(k=>Object.hasOwn(object,k)));
}
function verifyTree(build){
  fields(build,['platform','entry','bytes','files']);
  requireValid(build.platform==='win32-x64'&&typeof build.entry==='string'&&/\.exe$/i.test(build.entry)&&
    Array.isArray(build.files)&&build.files.length>0&&build.files.length<=100000);
  const files=new Set(),dirs=new Set(),blocks=new Map();
  let total=0;
  for(const item of build.files){
    fields(item,['path','size','sha','parts']);
    requireValid(typeof item.path==='string'&&require('./import.cjs').validPath(item.path)&&
      Number.isSafeInteger(item.size)&&item.size>=0&&hex32(item.sha)&&
      Array.isArray(item.parts)&&item.parts.length===Math.ceil(item.size/BLOCK));
    total+=item.size;requireValid(total<=CAP);
    const key=item.path.normalize('NFC').toUpperCase();
    requireValid(!files.has(key)&&!dirs.has(key));
    files.add(key);
    for(let i=key.indexOf('/');i>=0;i=key.indexOf('/',i+1)){
      const dir=key.slice(0,i);requireValid(!files.has(dir));dirs.add(dir);
    }
    for(const [i,sha] of item.parts.entries()){
      const size=Math.min(BLOCK,item.size-BLOCK*i);
      requireValid(hex32(sha)&&(!blocks.has(sha)||blocks.get(sha)===size));
      blocks.set(sha,size);
    }
  }
  requireValid(total===build.bytes&&build.files.some(f=>f.path===build.entry&&f.size>0));
  return blocks;
}
function validateCard(card){
  fields(card,['title','description','version','changes','requirements','art',...['genre','players','controls'].filter(k=>Object.hasOwn(card,k))]);
  for(const [key,max] of Object.entries({title:100,description:3000,version:64,changes:3000,requirements:1024})){
    const value=card[key];
    requireValid(typeof value==='string'&&value.length<=max&&!/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value));
  }
  for(const key of ['genre','players','controls'])if(Object.hasOwn(card,key))
    requireValid(typeof card[key]==='string'&&card[key].length<=100);
  requireValid(card.title.trim()&&card.version.trim()&&Array.isArray(card.art)&&card.art.length<=10&&card.art.every(hex32));
}
function checkHeader(h){
  fields(h,['v','publisher','gameId','channel','revision','buildId','length','bytes','card']);
  requireValid(h.v===1&&hex32(h.publisher)&&uuid(h.gameId)&&['playtest','release'].includes(h.channel)&&
    Number.isSafeInteger(h.revision)&&h.revision>0&&hex32(h.buildId)&&Number.isSafeInteger(h.length)&&
    h.length>0&&h.length<=MAX_DOCUMENT&&Number.isSafeInteger(h.bytes)&&h.bytes>0&&h.bytes<=CAP);
  validateCard(h.card);
}
function publish(root,{gameId=randomUUID(),channel='playtest',revision=1,card,build}){
  verifyTree(build);
  const document=Buffer.from(JSON.stringify(build));
  const header={v:1,publisher:publicId(root),gameId,channel,revision,buildId:digest(document),length:document.length,bytes:build.bytes,card};
  checkHeader(header);
  return {envelope:{header,signature:sign(root,['link-library-v1',header])},document};
}
function authenticate(envelope,publisher,previous){
  fields(envelope,['header','signature']);
  const h=envelope.header;checkHeader(h);
  requireValid(h.publisher===publisher&&verify(publisher,['link-library-v1',h],envelope.signature));
  if(previous)requireValid(previous.gameId===h.gameId&&previous.publisher===publisher&&previous.channel===h.channel&&
    (h.revision>previous.revision||h.revision===previous.revision&&JSON.stringify(h)===JSON.stringify(previous)));
  return h;
}
async function receiveManifest(envelope,publisher,previous,readPage,signal){
  const h=authenticate(envelope,publisher,previous);
  const bytes=Buffer.alloc(h.length);
  for(let offset=0;offset<h.length;offset+=PAGE){
    signal?.throwIfAborted();
    const length=Math.min(PAGE,h.length-offset),page=await readPage(offset,length);
    requireValid(Buffer.isBuffer(page)&&page.length===length);
    page.copy(bytes,offset);
  }
  signal?.throwIfAborted();requireValid(digest(bytes)===h.buildId);
  const build=JSON.parse(bytes.toString('utf8'));
  requireValid(build.bytes===h.bytes);return {build,blocks:verifyTree(build)};
}
// The caller owns a separate trusted directory per publisher and game.
class BlockStore{
  constructor(directory){this.directory=directory;}
  file(sha){requireValid(hex32(sha));return path.join(this.directory,sha);}
  async read(sha,size){
    const filename=this.file(sha);
    const st=await fs.lstat(filename);
    requireValid(st.isFile()&&st.nlink===1&&st.size<=BLOCK&&st.size>0&&(size===undefined||st.size===size));
    const file=await fs.open(filename,'r');
    try{
      const data=Buffer.alloc(st.size),current=await file.stat();
      requireValid(current.ino===st.ino&&current.dev===st.dev&&current.size===st.size);
      let offset=0;
      while(offset<data.length){
        const {bytesRead}=await file.read(data,offset,data.length-offset,offset);
        requireValid(bytesRead);offset+=bytesRead;
      }
      requireValid(digest(data)===sha);return data;
    }finally{await file.close();}
  }
  async has(sha,size){
    try{await this.read(sha,size);return true;}
    catch(error){if(error.code==='ENOENT'||error.message==='LIBRARY_INVALID_BUILD')return false;throw error;}
  }
  async put(sha,data){
    requireValid(Buffer.isBuffer(data)&&data.length>0&&data.length<=BLOCK&&digest(data)===sha);
    if(await this.has(sha,data.length))return false;
    const tmp=path.join(this.directory,randomUUID()+'.part');
    const handle=await fs.open(tmp,'wx',0o600);
    try{
      try{await handle.writeFile(data);await handle.sync();}finally{await handle.close();}
      await fs.rename(tmp,this.file(sha));return true;
    }finally{await fs.rm(tmp,{force:true});}
  }
  async snapshot(folder,imported,entry,{signal,onProgress,onCreated}={}){
    const files=[];let bytes=0;
    for(const item of imported.files){
      signal?.throwIfAborted();
      requireValid(require('./import.cjs').validPath(item.path)&&item.size<=CAP-bytes);
      const filename=path.join(folder,item.path),st=await fs.lstat(filename);
      requireValid(st.isFile()&&st.size===item.size&&st.nlink===1);
      const hash=createHash('sha256'),parts=[];
      const file=await fs.open(filename,'r');
      try{
        for(let pos=0;pos<item.size;pos+=BLOCK){
          signal?.throwIfAborted();
          const block=Buffer.alloc(Math.min(BLOCK,item.size-pos));
          let used=0;
          while(used<block.length){
            const {bytesRead}=await file.read(block,used,block.length-used,pos+used);
            requireValid(bytesRead);used+=bytesRead;
          }
          hash.update(block);const sha=digest(block);
          if(await this.put(sha,block))onCreated?.(sha,block.length);
          parts.push(sha);bytes+=block.length;onProgress?.(bytes,imported.bytes);
        }
      }finally{await file.close();}
      requireValid(hash.digest('hex')===item.sha);
      files.push({path:item.path,size:item.size,sha:item.sha,parts});
    }
    const build={platform:'win32-x64',entry,bytes,files};
    verifyTree(build);return build;
  }
}
module.exports={BlockStore,BLOCK,PAGE,CAP,digest,verifyTree,publish,authenticate,receiveManifest};
