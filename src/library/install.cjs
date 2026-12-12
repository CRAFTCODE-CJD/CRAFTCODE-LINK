'use strict';
const fs=process.versions.electron?require('original-fs').promises:require('node:fs/promises');
const path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const recovery=require('./recovery.cjs');
const {BLOCK,digest,verifyTree}=require('./manifest.cjs');
const fail=()=>{throw Error('LIBRARY_INVALID_BUILD');};

async function directory(folder){
  const st=await fs.lstat(folder);
  if(!st.isDirectory()||st.isSymbolicLink())fail();
  const actual=await fs.realpath(folder);
  if(path.relative(path.resolve(folder),actual)!=='')fail();
  return actual;
}
async function space(folder,bytes){
  const disk=await fs.statfs(folder);
  if(disk.bavail*disk.bsize<bytes+32*1024**2)throw Error('LIBRARY_DISK_FULL');
}
async function inspect(root,item){
  const file=path.join(root,item.path);
  await directory(path.dirname(file));
  const st=await fs.lstat(file);
  if(!st.isFile()||st.nlink!==1||st.size!==item.size)fail();
  const handle=await fs.open(file,'r');
  try{
    const current=await handle.stat();
    if(current.ino!==st.ino||current.dev!==st.dev||current.size!==st.size)fail();
    const hash=createHash('sha256');
    for await(const data of handle.createReadStream({autoClose:false,highWaterMark:512*1024}))hash.update(data);
    if(hash.digest('hex')!==item.sha)fail();
  }finally{await handle.close();}
}
async function verifyInstallation(root,build,signal){
  verifyTree(build);await directory(root);
  const damaged=[];
  for(const item of build.files){
    signal?.throwIfAborted();
    try{await inspect(root,item);}catch{damaged.push(item.path);}
  }
  return damaged;
}
async function plan(store,build,signal){
  const missing=new Map();let download=0;
  for(const [sha,size] of verifyTree(build)){
    signal?.throwIfAborted();
    if(!await store.has(sha,size)){missing.set(sha,size);download+=size;}
  }
  return {missing,download,required:download+build.bytes};
}
// A failed stage never changes a running or previously installed directory.
// Only journal activation may switch the selected version.
function checkLaunchPath(versions,build){
  if(process.platform==='win32'&&path.join(versions,'0'.repeat(36),build.entry).length>=260)
    throw Error('LIBRARY_PATH_TOO_LONG');
}
async function install({store,build,versions,fetchBlock,signal,beginStage,onProgress=()=>{},authorize=()=>{}}){
  checkLaunchPath(versions,build);
  const {missing,download,required}=await plan(store,build,signal);
  await directory(versions);await directory(store.directory);await space(versions,required);
  let done=0;
  for(const [sha,size] of missing){
    signal?.throwIfAborted();await authorize();
    const bytes=await fetchBlock(sha,size,signal);
    signal?.throwIfAborted();await authorize();
    if(bytes?.length!==size||digest(bytes)!==sha)fail();
    await store.put(sha,bytes);done+=size;
    onProgress('download',done,download);
  }
  await space(versions,build.bytes);
  const id=randomUUID(),stage=path.join(versions,'.stage-'+id),target=path.join(versions,id);
  await fs.mkdir(stage,{mode:0o700});
  let committed=false,journal;
  const written=[];
  try{
    if(beginStage)journal=await beginStage(stage,id);
    done=0;
    for(const item of build.files){
      signal?.throwIfAborted();
      const filename=path.join(stage,item.path),parent=path.dirname(filename);
      await fs.mkdir(parent,{recursive:true});await directory(parent);
      const output=await fs.open(filename,'wx',0o600);
      try{
        const st=await output.stat({bigint:true}),hash=createHash('sha256');
        const record={path:item.path,size:0,sha:hash.copy().digest('hex'),id:recovery.identity(st)};
        written.push(record);
        if(!item.size)await journal?.record(record,st);
        let remaining=item.size;
        for(const sha of item.parts){
          signal?.throwIfAborted();
          const block=await store.read(sha,Math.min(BLOCK,remaining));
          await output.writeFile(block);
          hash.update(block);record.size+=block.length;record.sha=hash.copy().digest('hex');
          await journal?.record(record,st);
          remaining-=block.length;done+=block.length;onProgress('install',done,build.bytes);
        }
        await output.sync();
      }finally{await output.close();}
      await inspect(stage,item);
    }
    await journal?.close();
    await authorize();signal?.throwIfAborted();
    await fs.rename(stage,target);committed=true;
    return {id,download};
  }finally{
    if(!committed&&path.dirname(stage)===versions&&path.basename(stage)==='.stage-'+id)
      try{await journal?.close();}finally{await recovery.discardFiles(stage,written);}
  }
}
module.exports={checkLaunchPath,directory,space,plan,install,verifyInstallation};
