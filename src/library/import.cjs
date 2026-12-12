'use strict';
// Treat .asar files inside a game like any other bytes, also under Electron.
const fs=process.versions.electron?require('original-fs'):require('node:fs');
const fsp=fs.promises,path=require('node:path');
const {createHash}=require('node:crypto');
const {createInflateRaw,crc32}=require('node:zlib');
const {once}=require('node:events');
const {promisify}=require('node:util');
const {pipeline}=require('node:stream/promises');
const read=promisify(fs.read);
const yauzl=require('yauzl');
const {tr}=require('../native-language.cjs');

const MAX_FILES=65536,MAX_BYTES=64*1024**3,MAX_FILE=64*1024**3;
const MAX_INDEX=32*1024**2;
const reserved=/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:LPT|COM)[0-9¹²³])(?: *\.|$)/iu;
const forbidden=/[\\:"<>|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ufeff\ufffd]/u;
const risky=/(?:^|\/)(?:\.env(?:\.[^/]*)?|\.git|\.ssh|\.svn|\.npmrc|\.pypirc|credentials?|secrets?|id_rsa|id_ed25519|logs?|crashes|saved|saves|userdata|localsettings)(?:\/|$)|\.(?:pdb|log|dmp|pem|pfx|p12|key|kdbx|keystore|jks|sqlite3?|db|bak|ini|lnk|url)$/iu;

// Wire paths use '/' on every OS. Never repair input or join it before checking.
function validPath(relative){
  if(typeof relative!=='string'||!relative.length||relative.length>1024||!relative.isWellFormed()||
    relative!==relative.normalize('NFC')||forbidden.test(relative))return false;
  const parts=relative.split('/');
  return parts.length<=64&&parts.every((s,i)=>s.length&&s.length<=255&&s.trim()===s&&
    !s.endsWith('.')&&!reserved.test(s)&&!(i<parts.length-1&&/\.asar$/i.test(s)));
}

class ImportError extends Error{
  constructor(code,message){super(tr(message));this.code=code;}
}
function check(ok){
  if(!ok)throw new ImportError('BUILD_INVALID','Проверьте состав сборки. Недопустимый путь, ссылка или повреждённый архив.');
}
function limit(ok){
  if(!ok)throw new ImportError('BUILD_LIMIT','Слишком много файлов или слишком большой размер сборки.');
}
const stat=file=>fsp.lstat(file,{bigint:true});
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
const unchanged=(a,b)=>same(a,b)&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&a.nlink===b.nlink;
const ordinary=s=>s.isFile()&&s.nlink===1n;
function inside(root,target){
  const rel=path.relative(root,target);
  return rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel);
}
async function checkFolder(dir,expected){
  const info=await stat(dir);
  check(info.isDirectory()&&(!expected||same(info,expected))&&path.relative(dir,await fsp.realpath(dir))==='');
}

// A case-insensitive trie also checks implicit parents (e.g. Data/a and data/b).
function inventory(){
  const tree=new Map(),files=[],dirs=new Set();
  let bytes=0,index=0,entries=0;
  function add(relative,folder,size,source){
    check(validPath(relative)&&Number.isSafeInteger(size)&&size>=0&&(!folder||!size));
    limit(size<=MAX_FILE&&bytes+size<=MAX_BYTES);
    const parts=relative.split('/');
    let node=tree,name='';
    for(let i=0;i<parts.length;i++){
      const part=parts[i],key=part.toUpperCase(),last=i===parts.length-1;
      name+=i?'/'+part:part;
      const dir=!last||folder;
      // The signed file manifest has no independent empty-directory entries.
      // Validate and count them, but only materialize ancestors of actual files.
      if(dir&&!folder)dirs.add(name);
      let child=node.get(key);
      if(child){
        check(child.part===part&&child.children&&dir&&(!last||!child.explicit));
        if(last)child.explicit=true;
      }else{
        index+=Buffer.byteLength(name)+128;
        limit(++entries<=MAX_FILES&&index<=MAX_INDEX);
        child={part,explicit:last,children:dir?new Map():null};
        node.set(key,child);
        if(!dir)files.push({path:name,size,source});
      }
      node=child.children;
    }
    bytes+=size;
  }
  return {add,files,dirs,get bytes(){return bytes;}};
}

async function scanFolder(root,plan,signal,sub=''){
  const current=path.join(root,sub);
  await checkFolder(current);
  const handle=await fsp.opendir(current);
  for await(const entry of handle){
    signal?.throwIfAborted();
    const relative=sub?sub+'/'+entry.name:entry.name;
    check(validPath(relative));
    const info=await stat(path.join(root,relative));
    check(info.isDirectory()||ordinary(info));
    plan.add(relative,info.isDirectory(),info.isDirectory()?0:Number(info.size),info);
    if(info.isDirectory())await scanFolder(root,plan,signal,relative);
  }
}

async function scanZip(zip,plan,signal){
  const start=zip.readEntryCursor,ranges=[];
  check(Number.isSafeInteger(start)&&start>=0&&start<=zip.fileSize&&Number.isSafeInteger(zip.entryCount));
  limit(zip.entryCount<=MAX_FILES&&zip.fileSize-start<=MAX_INDEX);
  for await(const e of zip.eachEntry()){
    signal?.throwIfAborted();
    const folder=e.fileName.endsWith('/'),relative=folder?e.fileName.slice(0,-1):e.fileName;
    const mode=(e.externalFileAttributes>>>16)&0xf000;
    check((!mode||mode===(folder?0x4000:0x8000))&&!(e.externalFileAttributes&0x400)&&
      (folder||!(e.externalFileAttributes&0x10))&&!(e.generalPurposeBitFlag&~0x080e)&&
      [0,8].includes(e.compressionMethod)&&Number.isSafeInteger(e.compressedSize)&&e.compressedSize>=0&&
      Number.isSafeInteger(e.relativeOffsetOfLocalHeader)&&e.relativeOffsetOfLocalHeader>=0&&
      e.relativeOffsetOfLocalHeader<start&&zip.readEntryCursor<=zip.fileSize);
    const local=await zip.readLocalFileHeaderPromise(e);
    const begin=local.fileDataStart,end=begin+e.compressedSize;
    check(local.fileName.equals(e.fileNameRaw)&&local.compressionMethod===e.compressionMethod&&
      local.generalPurposeBitFlag===e.generalPurposeBitFlag&&end<=start);
    if(!(e.generalPurposeBitFlag&8)){
      check(local.crc32===e.crc32&&(local.compressedSize===0xffffffff||local.compressedSize===e.compressedSize)&&
        (local.uncompressedSize===0xffffffff||local.uncompressedSize===e.uncompressedSize));
    }
    ranges.push([e.relativeOffsetOfLocalHeader,end]);
    plan.add(relative,folder,e.uncompressedSize,{begin,end,inflate:e.compressionMethod===8,crc:e.crc32});
  }
  ranges.sort((a,b)=>a[0]-b[0]);
  for(let i=1;i<ranges.length;i++)check(ranges[i-1][1]<=ranges[i][0]);
}

async function importBuild(source,emptyDestination,{signal,onProgress,onCheckpoint}={}){
  signal?.throwIfAborted();
  check(typeof source==='string'&&typeof emptyDestination==='string'&&path.isAbsolute(source)&&path.isAbsolute(emptyDestination));
  const created=[],plan=inventory();
  let fd,zip,dest,rootInfo,done=0,reported=-1,last=0;
  function report(){
    const now=performance.now();
    if(reported===done||reported>=0&&done<plan.bytes&&now-last<100)return;
    onProgress?.(done,plan.bytes);
    reported=done;last=now;
  }
  async function closeZip(){
    if(zip){
      const closed=once(zip,'close');zip.close();zip=null;fd=undefined;await closed;
    }else if(fd!==undefined){
      const n=fd;fd=undefined;await promisify(fs.close)(n);
    }
  }
  try{
    const original=await stat(source);
    rootInfo=await stat(emptyDestination);
    check(rootInfo.isDirectory()&&(original.isDirectory()||ordinary(original)&&/\.zip$/i.test(source)));
    const root=await fsp.realpath(source);
    dest=await fsp.realpath(emptyDestination);
    check(!inside(root,dest)&&!inside(dest,root)&&!(await fsp.readdir(dest)).length);
    await checkFolder(dest,rootInfo);
    if(original.isDirectory()){
      await checkFolder(root,original);
      await scanFolder(root,plan,signal);
    }else{
      fd=await promisify(fs.open)(root,'r');
      check(unchanged(original,await promisify(fs.fstat)(fd,{bigint:true})));
      zip=await yauzl.fromFdPromise(fd,{autoClose:false,strictFileNames:true,validateEntrySizes:true});
      await scanZip(zip,plan,signal);
    }
    check(plan.files.length);
    signal?.throwIfAborted();
    const disk=await fsp.statfs(dest,{bigint:true});
    const required=BigInt(plan.bytes)+BigInt(plan.dirs.size+plan.files.length)*disk.bsize;
    if(disk.bavail*disk.bsize<required)throw new ImportError('ENOSPC','Недостаточно места');
    const files=[],executables=[],warnings=[];
    report();
    for(const dir of plan.dirs){
      signal?.throwIfAborted();
      const target=path.join(dest,dir);
      await checkFolder(path.dirname(target));
      await fsp.mkdir(target,{mode:0o700});
      created.push({target,identity:await stat(target),dir:true});
    }
    for(const item of plan.files){
      signal?.throwIfAborted();
      const target=path.join(dest,item.path),from=item.source;
      const sha=createHash('sha256');
      let input,output,bytes=0,crc=0;
      try{
        if(!zip){
          const src=path.join(root,item.path);
          await checkFolder(path.dirname(src));
          check(unchanged(from,await stat(src)));
          input=await fsp.open(src,'r');
          check(unchanged(from,await input.stat({bigint:true})));
        }
        await checkFolder(path.dirname(target));
        output=await fsp.open(target,'wx',0o600);
        const opened=await output.stat({bigint:true});
        created.push({target,identity:opened});
        let checkpoint=0;
        // The reader borrows the fd. A failed pipeline must never close the
        // archive fd before the owning ZipFile has released its references.
        async function* reader(){
          const end=zip?from.end:item.size;
          for(let pos=zip?from.begin:0;pos<end;){
            signal?.throwIfAborted();
            const buffer=Buffer.allocUnsafe(Math.min(256*1024,end-pos));
            const {bytesRead}=await read(zip?fd:input.fd,buffer,0,buffer.length,pos);
            check(bytesRead>0);pos+=bytesRead;
            yield buffer.subarray(0,bytesRead);
          }
        }
        async function writer(chunks){
          for await(const chunk of chunks){
            signal?.throwIfAborted();
            bytes+=chunk.length;
            check(bytes<=item.size);
            if(zip)crc=crc32(chunk,crc);
            sha.update(chunk);await output.writeFile(chunk);done+=chunk.length;report();
            if(onCheckpoint&&bytes-checkpoint>=4*1024**2&&bytes<item.size){
              await onCheckpoint({path:item.path,size:bytes,sha:sha.copy().digest('hex')},opened);
              checkpoint=bytes;
            }
          }
        }
        await pipeline(reader,...(zip&&from.inflate?[createInflateRaw({chunkSize:128*1024})]:[]),writer,{signal});
        signal?.throwIfAborted();
        check(bytes===item.size&&(!zip||crc===from.crc));
        if(input)check(unchanged(from,await input.stat({bigint:true})));
        const info=await output.stat({bigint:true});
        check(ordinary(info)&&info.size===BigInt(bytes)&&same(info,await stat(target)));
        const record={path:item.path,size:bytes,sha:sha.digest('hex')};
        if(onCheckpoint)await onCheckpoint(record,opened);
        files.push(record);
        if(/\.exe$/i.test(item.path))executables.push(item.path);
        if(risky.test(item.path))warnings.push(item.path);
      }finally{
        await Promise.all([input?.close(),output?.close()]);
      }
    }
    if(zip)check(unchanged(original,await promisify(fs.fstat)(fd,{bigint:true})));
    await closeZip();
    signal?.throwIfAborted();
    return {executables,bytes:done,files,warnings};
  }catch(error){
    // Never recursively delete a caller's directory or remove a replaced entry.
    for(const {target,identity,dir} of created.reverse()){
      try{
        await checkFolder(dest,rootInfo);
        await checkFolder(path.dirname(target));
        if(!same(identity,await stat(target)))continue;
        if(dir)await fsp.rmdir(target);else await fsp.unlink(target);
      }catch{/* Leave unknown entries to the staging owner. */}
    }
    signal?.throwIfAborted();
    if(error instanceof ImportError)throw error;
    if(error.code==='ENOSPC')throw new ImportError('ENOSPC','Недостаточно места');
    check(false);
  }finally{await closeZip();}
}
module.exports={importBuild,validPath,MAX_FILES,MAX_BYTES,MAX_FILE};
