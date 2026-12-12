'use strict';
// An interrupted import is not permission to delete a directory by name.
// The encrypted profile pins an unpredictable key and both filesystem IDs.
// The sidecar only records bytes LINK wrote. Modified, foreign and redirected
// files are always retained, including any saves created by a test launch.
const fs=(process.versions.electron?require('original-fs'):require('node:fs')).promises;
const path=require('node:path');
const {randomBytes,createHmac,createHash}=require('node:crypto');
const {validPath}=require('./import.cjs');
const {digest}=require('./manifest.cjs');
const hex=/^[0-9a-f]{64}$/;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const stat=file=>fs.lstat(file,{bigint:true});
const identity=st=>[st.dev,st.ino,st.birthtimeNs].join('/');
const mac=(secret,text)=>createHmac('sha256',Buffer.from(secret,'hex')).update(text).digest('hex');
function check(ok){if(!ok)throw Error('LIBRARY_INVALID_BUILD');}
async function folder(dir){
  const st=await stat(dir);
  check(st.isDirectory()&&!st.isSymbolicLink()&&path.relative(dir,await fs.realpath(dir))==='');
  return identity(st);
}
async function regular(file){
  const st=await stat(file);
  check(st.isFile()&&st.nlink===1n);return st;
}
function location(root,id,project){
  check(uuid.test(id)&&(!project||/^[a-f0-9]{32}$/.test(project)));
  const parent=project?path.join(root,project,'versions'):root;
  const dir=path.join(parent,(project?'.stage-':'.draft-')+id);
  return {dir,active:project?path.join(parent,id):null,marker:path.join(root,'.pending-'+id)};
}
async function begin(lib,rootId,dir,id,key){
  const root=await lib.root(rootId),project=key?digest(Buffer.from(key)).slice(0,32):null;
  const paths=location(root,id,project);
  check(paths.dir===dir&&lib.scratch.size<128&&!lib.scratch.has(id));
  const owner=await folder(dir);
  const handle=await fs.open(paths.marker,'wx',0o600);
  const secret=randomBytes(32).toString('hex');
  try{
    const journal=identity(await handle.stat({bigint:true}));
    lib.scratch.set(id,{rootId,project,owner,journal,secret});
    lib.save();
  }catch(error){
    lib.scratch.delete(id);await handle.close();
    throw error;
  }
  let ended=false;
  return {
    async record(item,st){
      check(!ended&&validPath(item.path)&&hex.test(item.sha)&&Number.isSafeInteger(item.size)&&item.size>=0);
      const text=JSON.stringify([item.path,item.size,item.sha,identity(st)]);
      await handle.writeFile(mac(secret,text)+' '+text+'\n');
    },
    async close(){
      if(ended)return;
      ended=true;
      try{await handle.sync();}finally{await handle.close();}
    }
  };
}
async function entries(file,entry){
  const st=await regular(file);
  check(identity(st)===entry.journal&&st.size<=128n*1024n**2n);
  const handle=await fs.open(file,'r'),items=new Map();
  try{
    check(identity(await handle.stat({bigint:true}))===entry.journal);
    let tail='',size=0;
    for await(const chunk of handle.createReadStream({encoding:'utf8',autoClose:false})){
      size+=Buffer.byteLength(chunk);
      check(size<=128*1024**2);
      const lines=(tail+chunk).split('\n');tail=lines.pop();
      check(tail.length<8192);
      for(const line of lines){
        const text=line.slice(65);
        check(line.length<8192&&mac(entry.secret,text)===line.slice(0,64));
        const [name,bytes,sha,id]=JSON.parse(text);
        check(validPath(name)&&hex.test(sha)&&Number.isSafeInteger(bytes)&&bytes>=0&&items.size<=100000);
        items.set(name,{path:name,size:bytes,sha,id});
      }
    }
    // A torn final append cannot grant deletion rights.
    return [...items.values()];
  }finally{await handle.close();}
}
async function discardFiles(root,items,owner){
  if(owner)check(await folder(root)===owner);
  const parents=new Set([root]);
  for(const item of items){
    check(validPath(item.path));
    const file=path.join(root,item.path),parent=path.dirname(file);
    for(let d=parent;d!==root;d=path.dirname(d))parents.add(d);
    try{
      await folder(parent);
      const info=await regular(file);
      if(identity(info)!==item.id||info.size!==BigInt(item.size))continue;
      const handle=await fs.open(file,'r');
      const hash=createHash('sha256');
      try{
        if(identity(await handle.stat({bigint:true}))!==item.id)continue;
        if(item.size)for await(const chunk of handle.createReadStream({end:item.size-1,highWaterMark:512*1024,autoClose:false}))hash.update(chunk);
      }finally{await handle.close();}
      if(hash.digest('hex')!==item.sha)continue;
      await folder(parent);
      const now=await regular(file);
      if(identity(now)===item.id&&now.size===info.size&&now.ctimeNs===info.ctimeNs&&now.mtimeNs===info.mtimeNs)
        await fs.unlink(file);
    }catch(error){
      if(error.code!=='ENOENT'&&error.message!=='LIBRARY_INVALID_BUILD')throw error;
    }
  }
  for(const dir of [...parents].sort((a,b)=>b.length-a.length)){
    try{await folder(dir);await fs.rmdir(dir);}
    catch(e){if(!['ENOENT','EEXIST','ENOTEMPTY'].includes(e.code)&&e.message!=='LIBRARY_INVALID_BUILD')throw e;}
  }
}
async function finish(lib,id){
  const entry=lib.scratch.get(id);
  if(!entry)return;
  check(hex.test(entry.secret));
  const root=await lib.root(entry.rootId);
  const {dir,active,marker}=location(root,id,entry.project);
  try{await stat(marker);}catch(e){
    if(e.code!=='ENOENT')throw e;
    // A previous clean shutdown can leave a stale registry entry. Never
    // remove data when the authenticated sidecar has disappeared.
    lib.scratch.delete(id);
    if(!lib.closed)lib.save();
    return;
  }
  const inUse=active&&[...lib.rows.values()].some(row=>[row.current,row.previous,...(row.archive||[])].some(v=>v?.id===id));
  if(!inUse){
    const files=await entries(marker,entry);
    let target=dir;
    try{await stat(dir);}catch(e){if(e.code!=='ENOENT')throw e;target=active;}
    if(target)try{await discardFiles(target,files,entry.owner);}catch(e){if(e.code!=='ENOENT')throw e;}
  }
  await folder(root);
  if(identity(await regular(marker))===entry.journal)await fs.unlink(marker);
  lib.scratch.delete(id);
  if(!lib.closed)lib.save();
}
async function recover(lib){
  const pending=[...lib.scratch.keys()];
  for(const id of pending){
    if(lib.closed)break;
    try{await finish(lib,id);}
    catch{/* Offline or unverified volumes retain both data and cleanup state. */}
  }
}
module.exports={begin,finish,recover,discardFiles,identity};
