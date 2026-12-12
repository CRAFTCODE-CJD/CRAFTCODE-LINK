'use strict';
// The journal owner decides when to switch active versions. None of these
// operations downloads, activates, starts a game implicitly or touches blocks.
const fs=(process.versions.electron?require('original-fs'):require('node:fs')).promises;
const path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {digest,verifyTree}=require('./manifest.cjs');
const {directory,space,verifyInstallation}=require('./install.cjs');

const locks=new Set();
function check(ok){if(!ok)throw Error('LIBRARY_INVALID_BUILD');}
function key(project){
  check(typeof project==='string'&&path.isAbsolute(project)&&path.resolve(project)!==path.parse(project).root);
  return path.resolve(project).normalize('NFC').toUpperCase();
}
function busy(project){return locks.has(key(project));}
function lock(...projects){
  const keys=projects.map(key);
  if(new Set(keys).size!==keys.length||keys.some(k=>locks.has(k)))throw Error('LIBRARY_BUSY');
  for(const k of keys)locks.add(k);
  return ()=>{for(const k of keys)locks.delete(k);};
}
function checked(versions){
  check(Array.isArray(versions));
  const seen=new Set();
  for(const v of versions){
    check(v&&typeof v.id==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.id)&&!seen.has(v.id));
    seen.add(v.id);
    verifyTree(v.build);
    check(digest(Buffer.from(JSON.stringify(v.build)))===v.buildId);
  }
  return versions;
}
async function versionRoot(project,id){
  const root=await directory(project);
  const versions=await directory(path.join(root,'versions'));
  return directory(path.join(versions,id));
}
async function reveal(project,version){
  key(project);checked([version]);
  return versionRoot(project,version.id);
}
async function launch(project,version,onExit){
  const unlock=lock(project);
  try{
    const root=await reveal(project,version);
    const damaged=await verifyInstallation(root,version.build);
    if(damaged.length)throw Error('LIBRARY_INVALID_BUILD');
    const executable=path.join(root,version.build.entry);
    const cwd=await directory(path.dirname(executable));
    const st=await fs.lstat(executable);
    check(st.isFile()&&st.nlink===1);
    // No executable arguments, installer, shell, or elevation request from LINK.
    const child=spawn(executable,[],{cwd,shell:false,stdio:'ignore',windowsHide:false});
    child.once('exit',(code,signal)=>{
      unlock();
      Promise.resolve().then(()=>onExit?.(code,signal)).catch(()=>{});
    });
    await once(child,'spawn');
    child.unref();
    return child;
  }catch(error){unlock();throw error;}
}

const lstat=file=>fs.lstat(file,{bigint:true});
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
const intact=(a,b)=>same(a,b)&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&b.nlink===1n;

// Read only an unchanged, ordinary file on an unredirected path. A changed
// file can contain player preferences or saves and is never removed.
async function inspect(file,item,signal,consume){
  await directory(path.dirname(file));
  const info=await lstat(file);
  check(info.isFile()&&info.nlink===1n&&info.size===BigInt(item.size));
  const handle=await fs.open(file,'r');
  try{
    check(intact(info,await handle.stat({bigint:true})));
    const hash=createHash('sha256');
    const data=Buffer.allocUnsafe(Math.min(item.size,512*1024));
    let offset=0;
    while(offset<item.size){
      signal?.throwIfAborted();
      const {bytesRead}=await handle.read(data,0,Math.min(item.size-offset,data.length),offset);
      check(bytesRead>0);
      const chunk=data.subarray(0,bytesRead);
      hash.update(chunk);offset+=bytesRead;
      if(consume)await consume(chunk);
    }
    check(hash.digest('hex')===item.sha&&intact(info,await handle.stat({bigint:true})));
  }finally{await handle.close();}
  await directory(path.dirname(file));
  check(intact(info,await lstat(file)));
}

async function remove(project,versions){
  const unlock=lock(project);
  try{
    checked(versions);
    await directory(project);
    let removed=0;
    const retained=[];
    for(const {id,build} of versions){
      let root;
      try{root=await versionRoot(project,id);}
      catch(error){
        if(error.code==='ENOENT')continue;
        throw error;
      }
      const dirs=new Set([root]);
      for(const item of build.files){
        const file=path.join(root,item.path);
        for(let dir=path.dirname(file);dir!==root;dir=path.dirname(dir))dirs.add(dir);
        try{
          await inspect(file,item);
          await fs.unlink(file);removed++;
        }catch(error){
          // Keep modified or replaced entries and any unknown children.
          if(error.code!=='ENOENT'&&error.message!=='LIBRARY_INVALID_BUILD')throw error;
        }
      }
      for(const dir of [...dirs].sort((a,b)=>b.length-a.length)){
        try{await directory(dir);await fs.rmdir(dir);}
        catch(error){
          if(error.code==='ENOENT')continue;
          if(error.code!=='ENOTEMPTY'&&error.code!=='EEXIST'&&error.message!=='LIBRARY_INVALID_BUILD')throw error;
          if(dir===root)retained.push(id);
        }
      }
    }
    return {removed,retained};
  }finally{unlock();}
}

async function move(project,emptyTargetProject,versions,signal,onProgress,{managed=false}={}){
  const unlock=lock(project,emptyTargetProject),created=[];
  let committed=false;
  async function create(dir){
    await directory(path.dirname(dir));
    await fs.mkdir(dir,{mode:0o700});
    created.push({file:dir,dir:true,info:await lstat(dir)});
  }
  try{
    checked(versions);check(versions.length);
    signal?.throwIfAborted();
    const source=await directory(project),target=await directory(emptyTargetProject);
    check(!key(target).startsWith(key(source)+path.sep)&&!key(source).startsWith(key(target)+path.sep));
    if(!managed&&(await fs.readdir(target)).length)throw Error('LIBRARY_TARGET_NOT_EMPTY');
    const total=versions.reduce((n,v)=>n+v.build.bytes,0);
    check(Number.isSafeInteger(total));
    await space(target,total);
    // A managed target comes from Library.project(), after checking its
    // ownership marker. Previously moved games can still have saved files
    // here. Use new version IDs and let the journal switch them together.
    const stage=managed?await directory(path.join(target,'versions')):path.join(target,'.move-'+randomUUID());
    if(!managed)await create(stage);
    const relocated=[];
    let done=0,last=0;
    onProgress?.(0,total);
    for(const version of versions){
      const {id,build}=version;
      const next=managed?{...version,id:randomUUID()}:version;
      relocated.push(next);
      const root=await versionRoot(source,id),dest=path.join(stage,next.id);
      await create(dest);
      const dirs=new Set();
      for(const item of build.files){
        signal?.throwIfAborted();
        let parent=dest;
        for(const name of item.path.split('/').slice(0,-1)){
          parent=path.join(parent,name);
          if(!dirs.has(parent)){await create(parent);dirs.add(parent);}
        }
        await directory(parent);
        const file=path.join(dest,item.path);
        const output=await fs.open(file,'wx',0o600);
        try{
          created.push({file,info:await output.stat({bigint:true})});
          await inspect(path.join(root,item.path),item,signal,async chunk=>{
            await output.writeFile(chunk);done+=chunk.length;
            const now=performance.now();
            if(done===total||now-last>=100){last=now;onProgress?.(done,total);}
          });
          await output.sync();
        }finally{await output.close();}
        await inspect(file,item,signal);
      }
    }
    signal?.throwIfAborted();
    check(done===total);
    await directory(target);await directory(stage);
    if(!managed)await fs.rename(stage,path.join(target,'versions'));
    committed=true;
    return relocated;
  }finally{
    try{
      if(!committed)for(const {file,dir,info} of created.reverse()){
        try{
          await directory(path.dirname(file));
          if(!same(info,await lstat(file)))continue;
          if(dir)await fs.rmdir(file);else await fs.unlink(file);
        }catch{/* Leave any concurrently added or redirected entries alone. */}
      }
    }finally{unlock();}
  }
}
module.exports={launch,move,remove,reveal,busy};
