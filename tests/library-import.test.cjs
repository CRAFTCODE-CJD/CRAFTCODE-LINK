'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {randomBytes,createHash}=require('node:crypto');
const {crc32,deflateRawSync}=require('node:zlib');
const {importBuild,validPath}=require('../src/library/import.cjs');

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
async function sandbox(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'link-import-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:3}));
  const archive=path.join(root,'build.zip'),src=path.join(root,'src'),dst=path.join(root,'stage');
  await fs.mkdir(src);await fs.mkdir(dst);
  return {root,src,archive,dst};
}

// Small, deterministic fixtures. No 3rd party ZIP generator or game binaries.
function zip(items){
  const locals=[],index=[];
  let offset=0;
  for(const item of items){
    const name=Buffer.from(item.name),body=Buffer.from(item.data||''),packed=item.store?body:deflateRawSync(body);
    const local=Buffer.alloc(30),central=Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);
    local.writeUInt16LE(item.flags??2048,6);local.writeUInt16LE(item.store?0:8,8);
    local.writeUInt32LE(item.crc??crc32(body),14);local.writeUInt32LE(packed.length,18);
    local.writeUInt32LE(item.size??body.length,22);local.writeUInt16LE(name.length,26);
    central.writeUInt32LE(0x02014b50);central.writeUInt16LE(0x314,4);
    local.copy(central,6,4);central.writeUInt32LE(item.attrs??0,38);central.writeUInt32LE(offset,42);
    locals.push(local,name,packed);index.push(central,name);
    offset+=local.length+name.length+packed.length;
  }
  const end=Buffer.alloc(22),entries=Buffer.concat(index);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(items.length,8);end.writeUInt16LE(items.length,10);
  end.writeUInt32LE(entries.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,entries,end]);
}

test('library paths are canonical unambiguous Windows relative paths',()=>{
  for(const name of [undefined,{},'','/file','../x','x/..','./game','D:build','\\\\host\\share','app\\name',
    'x/./a','x//a','x ','x.','x\0y','x:ads','nul.txt','aux','com¹.txt','prn .log','lpt0','conout$','a?b','\u202eabc',
    'A\u030a/level','data.asar/Main.exe','\ud800','a'.repeat(256)])assert.equal(validPath(name),false,String(name));
  for(const name of ['Data/Level 1.bin','гра/Путь.exe','Game_Data/资源.🦦','locales/file.asar'])assert.equal(validPath(name),true);
});

test('folder and ZIP yield identical bytes, hashes, EXE choices and warnings',async t=>{
  const {src,archive,dst,root}=await sandbox(t);
  const items=[{name:'game.exe',data:randomBytes(1024*1024+57)},{name:'Empty/'},{name:'Data/'},{name:'Data/Лес.ogg',data:'sound',store:true},
    {name:'Data/logs/debug.log',data:'info'},{name:'Data/empty',store:true},{name:'support/Worker.EXE',data:'helper'}];
  for(const item of items.filter(i=>!i.name.endsWith('/'))){
    const file=path.join(src,item.name);
    await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,item.data||'');
  }
  const encoded=zip(items);await fs.writeFile(archive,encoded);
  const dir=path.join(root,'folder');await fs.mkdir(dir);
  const progress=[];
  const extracted=await importBuild(archive,dst,{onProgress:(x,y)=>progress.push([x,y])});
  const folder=await importBuild(src,dir);
  await assert.rejects(fs.stat(path.join(dst,'Empty')),{code:'ENOENT'});
  const compare=(a,b)=>a.path.localeCompare(b.path);
  assert.deepEqual(folder.files.sort(compare),extracted.files.sort(compare));
  assert.equal(extracted.bytes,folder.bytes);
  assert.deepEqual(extracted.executables,['game.exe','support/Worker.EXE']);
  assert.deepEqual(extracted.warnings,['Data/logs/debug.log']);
  assert.deepEqual(progress[0],[0,folder.bytes]);assert.deepEqual(progress.at(-1),[folder.bytes,folder.bytes]);
  for(const file of extracted.files){
    const expected=await fs.readFile(path.join(src,file.path));
    assert.equal(file.sha,sha(expected));assert.deepEqual(await fs.readFile(path.join(dst,file.path)),expected);
  }
  assert.equal(sha(await fs.readFile(archive)),sha(encoded));
});

test('ZIP rejects traversal, aliasing, metadata ambiguity, special files, size and CRC mismatch',async t=>{
  const {root,archive,dst}=await sandbox(t);
  const prefix={name:'Data/level',data:'existing'};
  for(const bad of [{name:'../outside'},{name:'Data/..'},{name:'D:/games'},{name:'x\\y'},{name:'file:secret'},
    {name:'Data'},{name:'data/entry'},{name:'Data/LEVEL'},{name:'bad',flags:1},{name:'link',attrs:0xa1ff0000},
    {name:'junction',attrs:1024},{name:'file',data:'abc',crc:13},{name:'file',data:'123',size:2}]){
    await fs.writeFile(archive,zip([prefix,bad]));
    await assert.rejects(importBuild(archive,dst),{code:'BUILD_INVALID'});
    assert.deepEqual(await fs.readdir(dst),[]);
  }
  const corrupt=zip([prefix]);corrupt[30]=0;
  await fs.writeFile(archive,corrupt);
  await assert.rejects(importBuild(archive,dst),{code:'BUILD_INVALID'});
  await assert.rejects(fs.stat(path.join(root,'outside')),{code:'ENOENT'});
});

test('import cancellation, concurrent source edits, non-empty destinations and disk limits',async t=>{
  const {src,archive,dst}=await sandbox(t),input=path.join(src,'game.exe');
  await fs.writeFile(input,'first');
  await assert.rejects(importBuild(src,dst,{onProgress:()=>require('node:fs').writeFileSync(input,'changed')}),{code:'BUILD_INVALID'});
  const data=zip([{name:'data/file',data:randomBytes(500000)}]);await fs.writeFile(archive,data);
  const controller=new AbortController();
  await assert.rejects(importBuild(archive,dst,{signal:controller.signal,onProgress:n=>{if(n)controller.abort();}}),{name:'AbortError'});
  assert.deepEqual(await fs.readdir(dst),[]);
  const inside=path.join(src,'new');await fs.mkdir(inside);
  await assert.rejects(importBuild(src,inside),{code:'BUILD_INVALID'});
  const space=t.mock.method(fs,'statfs',async()=>({bavail:0n,bsize:4096n}));
  await assert.rejects(importBuild(archive,dst),{code:'ENOSPC'});space.mock.restore();
  assert.deepEqual(await fs.readdir(dst),[]);
  const existing=path.join(dst,'save');await fs.writeFile(existing,'untouched');
  await assert.rejects(importBuild(archive,dst),{code:'BUILD_INVALID'});
  assert.equal(await fs.readFile(existing,'utf8'),'untouched');
});

test('folder refuses hard links and redirected subdirectories before copying',async t=>{
  const {root,src,dst}=await sandbox(t),outside=path.join(root,'external');
  await fs.mkdir(outside);await fs.writeFile(path.join(outside,'file'),'private');
  const hard=path.join(src,'alias');await fs.link(path.join(outside,'file'),hard);
  await assert.rejects(importBuild(src,dst),{code:'BUILD_INVALID'});
  await fs.unlink(hard);
  await fs.symlink(outside,path.join(src,'external'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(importBuild(src,dst),{code:'BUILD_INVALID'});
  assert.deepEqual(await fs.readdir(dst),[]);
  assert.equal(await fs.readFile(path.join(outside,'file'),'utf8'),'private');
});

test('optional local archive imports without modifying original',{skip:!process.env.LINK_QA_LOCAL_ARCHIVE},async t=>{
  const {dst}=await sandbox(t),source=process.env.LINK_QA_LOCAL_ARCHIVE;
  async function digest(file){
    const hash=createHash('sha256');
    for await(const data of require('node:fs').createReadStream(file))hash.update(data);
    return hash.digest('hex');
  }
  const before=await digest(source);
  const report=await importBuild(source,dst);
  assert(report.executables.length&&report.bytes>0);
  for(const file of report.files)assert.equal(await digest(path.join(dst,file.path)),file.sha);
  assert.equal(before,await digest(source));
  t.diagnostic('Verified '+report.files.length+' files, '+report.bytes+' bytes');
});
