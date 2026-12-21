'use strict';
// Each project owns its own content-addressed cache. Only authenticated
// manifests and locally journalled versions may nominate files for removal.
const fs=(process.versions.electron?require('original-fs'):require('node:fs')).promises;
const path=require('node:path');
const {digest,verifyTree,BLOCK}=require('./manifest.cjs');
const {directory,space}=require('./install.cjs');
const life=require('./lifecycle.cjs');
const invalid=()=>{throw Error('LIBRARY_INVALID_BUILD');};
const busy=()=>{throw Error('LIBRARY_BUSY');};
const versions=row=>[row.current,row.previous,...(row.archive||[])].filter(Boolean);

const assets=row=>[...row.envelope.header.card.art,...(row.trailer?.media.blocks||[])];
function references(installed,publication){
  const documents=new Map(),blocks=new Map();
  for(const record of installed.concat(publication?[publication]:[])){
    const {buildId,build}=record;
    if(digest(Buffer.from(JSON.stringify(build)))!==buildId)invalid();
    documents.set(buildId,build);
    for(const [hash,size] of verifyTree(build))blocks.set(hash,size);
  }
  for(const hash of publication?.art||[])if(!blocks.has(hash))blocks.set(hash,undefined);
  return {documents,blocks};
}
async function published(lib,row){
  if(!row.own)return null;
  const header=row.envelope.header;
  const {build}=await lib.edition(row);
  return {build,buildId:header.buildId,art:assets(row)};
}
function location(project,sha,doc){
  if(typeof sha!=='string'||!/^[a-f0-9]{64}$/.test(sha))invalid();
  return doc?path.join(project.dir,sha+'.json'):project.store.file(sha);
}

// Only use files with a matching content hash. Never unlink or overwrite
// unexpected data, symlinks, hard links or modified cache entries.
async function readVerified(file,sha,doc,unlink=false){
  await directory(path.dirname(file));
  let info;
  try{info=await fs.lstat(file,{bigint:true});}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
  if(!info.isFile()||info.nlink!==1n||info.size<1n||info.size>BigInt(doc?16*1024**2:BLOCK))invalid();
  const same=st=>st.dev===info.dev&&st.ino===info.ino&&st.size===info.size&&
    st.nlink===1n&&st.mtimeNs===info.mtimeNs&&st.ctimeNs===info.ctimeNs;
  const handle=await fs.open(file,'r');
  const bytes=Buffer.alloc(Number(info.size));
  try{
    if(!same(await handle.stat({bigint:true})))invalid();
    for(let i=0;i<bytes.length;){
      const {bytesRead}=await handle.read(bytes,i,bytes.length-i,i);
      if(!bytesRead)invalid();
      i+=bytesRead;
    }
  }finally{await handle.close();}
  if(digest(bytes)!==sha)invalid();
  if(unlink){
    await directory(path.dirname(file));
    if(!same(await fs.lstat(file,{bigint:true})))invalid();
    await fs.unlink(file);
  }
  return bytes;
}
async function includePartial(refs,project,header){
  if(refs.documents.has(header.buildId))return;
  const data=await readVerified(location(project,header.buildId,true),header.buildId,true);
  if(!data)return;
  if(data.length!==header.length)invalid();
  const build=JSON.parse(data);
  for(const [sha,size] of verifyTree(build))refs.blocks.set(sha,size);
  refs.documents.set(header.buildId,build);
}
async function collect(project,all,keep=references([])){
  for(const kind of ['blocks','documents']){
    for(const sha of all[kind].keys()){
      if(keep[kind].has(sha))continue;
      const doc=kind==='documents';
      try{await readVerified(location(project,sha,doc),sha,doc,true);}
      catch(error){if(error.message!=='LIBRARY_INVALID_BUILD'&&error.code!=='ENOENT')throw error;}
    }
  }
}

async function copyCache(source,target,refs,job,created,required,writeProgress){
  let bytes=0;
  const queue=[];
  for(const kind of ['documents','blocks']){
    const doc=kind==='documents';
    for(const [sha,record] of refs[kind]){
      job.controller.signal.throwIfAborted();
      const file=location(target,sha,doc);
      if(await readVerified(file,sha,doc))continue;
      queue.push({doc,sha,record,file});
      bytes+=doc?Buffer.byteLength(JSON.stringify(record)):record||BLOCK;
    }
  }
  await space(target.dir,bytes+required);
  job.total=bytes+required;
  for(const {doc,sha,record,file} of queue){
    job.controller.signal.throwIfAborted();
    const data=doc?Buffer.from(JSON.stringify(record)):await source.store.read(sha,record);
    if(digest(data)!==sha)invalid();
    await directory(path.dirname(file));
    const handle=await fs.open(file,'wx',0o600);
    const info=await handle.stat({bigint:true});
    try{
      await handle.writeFile(data);await handle.sync();
    }catch(error){
      await handle.close();
      await directory(path.dirname(file));
      const current=await fs.lstat(file,{bigint:true});
      if(info.dev===current.dev&&info.ino===current.ino&&current.nlink===1n)await fs.unlink(file);
      throw error;
    }finally{await handle.close();}
    created[doc?'documents':'blocks'].set(sha,record);
    if(!await readVerified(file,sha,doc))invalid();
    if(!doc&&!record)job.total-=BLOCK-data.length;
    writeProgress(job.done+data.length);
  }
}

function ensureCurrent(lib,key,row,job){
  job.controller.signal.throwIfAborted();
  if(lib.closed||lib.rows.get(key)!==row||lib.running.has(key)||lib.jobs.get(key)!==job)busy();
}
async function run(lib,key,row,status,action){
  if(lib.closed||lib.rows.get(key)!==row||lib.jobs.has(key)||lib.running.has(key))busy();
  const job={controller:new AbortController(),status,done:0,total:0,time:Date.now()};
  lib.jobs.set(key,job);
  try{return await action(job);}
  finally{if(lib.jobs.get(key)===job)lib.jobs.delete(key);}
}
async function cancel(lib,key,row){
  const prior=lib.jobs.get(key),task=row.task;
  if(!task||prior&&!prior.promise)busy();
  row.task=null;
  try{lib.save();}catch(e){row.task=task;throw e;}
  return cleanupPartial(lib,key,row,task,row.envelope.header,prior);
}
async function cleanupPartial(lib,key,row,task,header,prior){
  prior?.controller.abort();await prior?.promise;
  if(lib.closed||lib.rows.get(key)!==row||lib.jobs.has(key)||row.task||row.own)return true;
  return run(lib,key,row,'cleanup',async job=>{
    const project=await lib.project(task.rootId,key);
    const partial=references([]);
    await includePartial(partial,project,header);
    ensureCurrent(lib,key,row,job);
    await collect(project,partial,references(versions(row)));
    lib.editions.delete(key);
    return true;
  });
}
async function remove(lib,key,row,project){
  return run(lib,key,row,'cleanup',async job=>{
    const installed=versions(row);
    const keep=references([],await published(lib,row));
    const all=references(installed);
    if(!row.own)await includePartial(all,project,row.envelope.header);
    ensureCurrent(lib,key,row,job);
    if(life.busy(project.dir))busy();
    const next={...row,current:null,previous:null,archive:[],sharing:false,task:null};
    lib.commit(key,next);
    lib.editions.delete(key);lib.network.cache.clear();
    await life.remove(project.dir,installed);
    await collect(project,all,keep);
    return true;
  });
}
async function estimateMove(lib,key,row,rootId){
  const installed=versions(row);
  const target=await lib.project(rootId,key);
  for(const v of installed)require('./install.cjs').checkLaunchPath(target.versions,v.build);
  const refs=references(installed,await published(lib,row));
  let required=installed.reduce((n,v)=>n+v.build.bytes,32*1024**2);
  for(const document of refs.documents.values())required+=Buffer.byteLength(JSON.stringify(document));
  for(const size of refs.blocks.values())required+=size||BLOCK;
  return {download:0,required};
}
async function move(lib,key,row,project,rootId){
  if(row.task)busy();
  return run(lib,key,row,'move',async job=>{
    const sourceVersions=versions(row),target=await lib.project(rootId,key);
    for(const v of sourceVersions)require('./install.cjs').checkLaunchPath(target.versions,v.build);
    if(life.busy(project.dir)||life.busy(target.dir))busy();
    const refs=references(sourceVersions,await published(lib,row));
    const required=sourceVersions.reduce((n,v)=>n+v.build.bytes,0);
    const created=references([]);
    const start=performance.now();
    const progress=n=>{job.done=n;job.rate=Math.round(n*1000/Math.max(1,performance.now()-start));};
    let copies,committed=false;
    try{
      ensureCurrent(lib,key,row,job);
      await copyCache(project,target,refs,job,created,required,progress);
      const base=job.done;
      copies=await life.move(project.dir,target.dir,sourceVersions,job.controller.signal,n=>progress(base+n),{managed:true});
      const relocated=new Map(sourceVersions.map((v,i)=>[v.id,copies[i]]));
      const updated={...row,rootId,current:copies[0],previous:row.previous?relocated.get(row.previous.id):null,
        archive:(row.archive||[]).map(v=>relocated.get(v.id))};
      await lib.root(rootId);await lib.root(row.rootId);
      ensureCurrent(lib,key,row,job);
      lib.commit(key,updated);committed=true;
      lib.editions.delete(key);lib.network.cache.clear();
      await life.remove(project.dir,sourceVersions);
      await collect(project,refs);
      return true;
    }finally{
      if(!committed){
        try{if(copies)await life.remove(target.dir,copies);}
        finally{await collect(target,created);}
      }
    }
  });
}
// Once activation is durable only the immediately previous version is a
// rollback target. Preserve all user-created files and modified game files.
async function prune(lib,key,row,project,job){
  if(!row.archive?.length)return;
  const stale=references(row.archive);
  const keep=references([row.current,row.previous].filter(Boolean),await published(lib,row));
  ensureCurrent(lib,key,row,job);
  await life.remove(project.dir,row.archive);
  ensureCurrent(lib,key,row,job);
  await collect(project,stale,keep);
  ensureCurrent(lib,key,row,job);
  lib.commit(key,{...row,archive:[]});
}
async function afterPublish(lib,key,old,row){
  if(!old||!old.own||old.task||lib.running.has(key))return;
  return run(lib,key,row,'cleanup',async job=>{
    const project=await lib.project(row.rootId,key);
    const stale=references([]);
    const h=old.envelope.header;
    await includePartial(stale,project,h);
    for(const sha of assets(old))stale.blocks.set(sha,undefined);
    const keep=references(versions(row),await published(lib,row));
    ensureCurrent(lib,key,row,job);
    await collect(project,stale,keep);
  });
}
async function discardPublication(project,created,old){
  const keep=references(old?versions(old):[]);
  if(old){
    const header=old.envelope.header;
    await includePartial(keep,project,header);
    for(const sha of assets(old))keep.blocks.set(sha,undefined);
  }
  await collect(project,created,keep);
}
module.exports={discardPublication,prune,estimateMove,cleanupPartial,cancel,remove,move,afterPublish};
