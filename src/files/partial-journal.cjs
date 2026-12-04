'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {tr}=require('../native-language.cjs');
const {fileIdentity,ownedFile,unlinkOwned}=require('./saved-download.cjs');
const tokenName=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.json$/;
const fingerprint=value=>createHash('sha256').update(value).digest('hex');
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
function validRecord(data){
  const {safe}=require('./storage.cjs');
  return !!data&&typeof data==='object'&&!Array.isArray(data)&&Object.keys(data).every(key=>['root','room','identity','resumable'].includes(key))&&
    hex(data.root)&&typeof data.room==='string'&&data.room===safe(data.room)&&
    (data.identity===undefined||typeof data.identity==='string'&&/^\d+\/\d+\/\d+$/.test(data.identity))&&
    (data.resumable===undefined||data.resumable===true&&typeof data.identity==='string');
}

async function checkedDirectory(parent,name){
  const dir=path.join(parent,name),stat=await fs.lstat(dir);
  if(!stat.isDirectory()||stat.isSymbolicLink()||path.relative(await fs.realpath(parent),await fs.realpath(dir))!==name)
    throw Error(tr('Не удалось проверить каталог загрузки.'));
  return dir;
}

// One journal per Windows profile, protected by the main process single-instance lock.
// Never walk the Downloads tree. Each record refers to one generated partial name.
class PartialJournal{
  constructor(profile){this.profile=profile;this.dir=path.join(profile,'pending-downloads-v1');}
  async track(id,downloads,room,identity,resumable=false){
    const filename=id+'.json';if(!tokenName.test(filename))throw Error('Invalid transfer token');
    await fs.mkdir(this.dir,{recursive:true,mode:0o700});
    await checkedDirectory(this.profile,'pending-downloads-v1');
    const data={root:fingerprint(await fs.realpath(downloads)),room,identity,...(resumable===true?{resumable:true}:{})};
    if(!validRecord(data))throw Error('Invalid transfer record');
    const f=await fs.open(path.join(this.dir,filename),'wx',0o600);
    try{await f.writeFile(JSON.stringify(data));await f.sync();return fileIdentity(await f.stat({bigint:true}));}finally{await f.close();}
  }
  async forget(id,identity){
    if(!tokenName.test(id+'.json'))return;
    try{
      const dir=await checkedDirectory(this.profile,'pending-downloads-v1'),record=path.join(dir,id+'.json');
      const st=await fs.lstat(record,{bigint:true});
      if(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1n)unlinkOwned(record,await fs.realpath(dir),identity||fileIdentity(st));
    }catch(e){if(e.code!=='ENOENT')throw e;}
  }
  async read(id){
    if(!tokenName.test(id+'.json'))return;
    const dir=await checkedDirectory(this.profile,'pending-downloads-v1'),record=path.join(dir,id+'.json');
    const stat=await fs.lstat(record,{bigint:true});if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024n||stat.nlink!==1n)return;
    const identity=fileIdentity(stat),physicalDir=await fs.realpath(dir),file=await fs.open(record,'r');
    try{
      const opened=await file.stat({bigint:true});
      if(fileIdentity(opened)!==identity||opened.nlink!==1n||opened.size!==stat.size||opened.mtimeNs!==stat.mtimeNs)return;
      const bytes=Buffer.alloc(Number(stat.size));let pos=0;
      while(pos<bytes.length){const {bytesRead}=await file.read(bytes,pos,bytes.length-pos,pos);if(!bytesRead)return;pos+=bytesRead;}
      const checked=ownedFile(record,physicalDir,identity);
      if(checked?.nlink!==1n||checked.size!==stat.size||checked.mtimeNs!==stat.mtimeNs)return;
      const data=JSON.parse(bytes.toString('utf8'));
      if(!validRecord(data))return;
      Object.defineProperty(data,'journalIdentity',{value:identity});return data;
    }finally{await file.close();}
  }
  matchesRecord(data,claim){
    return validRecord(data)&&data.resumable===true&&data.root===claim.root&&data.room===claim.room&&data.identity===claim.identity;
  }
  async matches(id,downloads,claim){
    try{
      const data=await this.read(id);
      return fingerprint(await fs.realpath(downloads))===claim.root&&this.matchesRecord(data,claim)?data:null;
    }
    catch{return false;}
  }
  async part(downloads,id,room){
    const base=await checkedDirectory(downloads,'CRAFTCODE LINK'),dir=await checkedDirectory(base,room);
    return {dir:path.join(await fs.realpath(downloads),'CRAFTCODE LINK',room),filename:path.join(dir,'.link-'+id+'.part')};
  }
  async cleanup(downloads,id,data,root){
    try{
      const {dir,filename}=await this.part(downloads,id,data.room);
      // Old receipts without a file identity cannot authorize deletion or
      // prove that a still-present name no longer belongs to LINK.
      if(!data.identity){
        await fs.lstat(filename);
        throw Error('Unverified partial identity');
      }
      unlinkOwned(filename,dir,data.identity);
    }catch(e){if(e.code!=='ENOENT')throw e;}
    // A disk that vanished does not prove that the linked partial is absent.
    if(fingerprint(await fs.realpath(downloads))!==root)throw Error('Download root changed');
    await this.forget(id,data.journalIdentity);
  }
  // Cancellation/withdrawal may occur while the original disk is offline.
  // The generic journal is retained for cleanup when that approved root returns.
  async discardClaim(claim,roots){
    try{
      const data=await this.read(claim.token);
      if(!this.matchesRecord(data,claim))return false;
      for(const downloads of roots){
        try{
          if(fingerprint(await fs.realpath(downloads))!==data.root)continue;
          await this.cleanup(downloads,claim.token,data,data.root);return true;
        }catch{/* Retry cleanup when this volume is available. */}
      }
    }catch{/* Missing/unreadable journal never authorizes a path. */}
    return false;
  }
  async recover(downloads,claims=new Map()){
    let dir;
    try{dir=await checkedDirectory(this.profile,'pending-downloads-v1');}
    catch(e){if(e.code==='ENOENT')return;throw e;}
    const root=fingerprint(await fs.realpath(downloads));
    for(const filename of await fs.readdir(dir)){
      if(!tokenName.test(filename))continue;
      try{
        const id=filename.slice(0,-5),data=await this.read(id),claim=claims.get(id);
        if(data?.root!==root)continue;
        // A flag in this plaintext deletion journal is not consent. Only a
        // matching authenticated checkpoint from the current chat database can
        // retain its owned file, and the prefix is verified again on reopen.
        if(claim&&this.matchesRecord(data,claim)&&Number.isSafeInteger(claim.offset)&&Number.isSafeInteger(claim.size)&&claim.offset>=0&&claim.offset<=claim.size){
          try{
            const {dir,filename:part}=await this.part(downloads,id,data.room),stat=ownedFile(part,dir,data.identity);
            if(stat?.nlink===1n&&stat.size>=BigInt(claim.offset)&&stat.size<=BigInt(claim.size))continue;
          }catch(e){if(e.code!=='ENOENT')continue;}
        }
        // Old records contain no file identity. The name alone cannot
        // distinguish a remaining partial from a user's replacement.
        await this.cleanup(downloads,id,data,root);
      }catch{ /* Keep the record for a later launch if the volume is temporarily unavailable. */ }
    }
    try{await fs.rmdir(dir);}catch(e){if(!['ENOTEMPTY','EEXIST','ENOENT'].includes(e.code))throw e;}
  }
  async pendingSummary(){
    try{
      const dir=await checkedDirectory(this.profile,'pending-downloads-v1');
      // Include malformed/unrecognized entries; native purge refuses every
      // unresolved record, not just entries which we can safely decode.
      const entries=await fs.readdir(dir);
      return {pendingDownloads:entries.length,unverifiedPartials:false};
    }catch(error){
      if(error.code==='ENOENT'){
        try{await fs.realpath(this.profile);return {pendingDownloads:0,unverifiedPartials:false};}catch{}
      }
      return {pendingDownloads:0,unverifiedPartials:true};
    }
  }
  async discardAll(roots){
    for(const downloads of roots){
      try{await this.recover(downloads,new Map());}catch{}
    }
    return this.pendingSummary();
  }
}
module.exports={PartialJournal,fingerprint};
