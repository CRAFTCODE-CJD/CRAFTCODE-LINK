'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {randomUUID,randomBytes}=require('node:crypto');
const {BlockStore,digest}=require('../src/library/manifest.cjs');
const {install,verifyInstallation}=require('../src/library/install.cjs');
const {launch,reveal,move,remove,busy}=require('../src/library/lifecycle.cjs');

test('launch consent is bound to the displayed installed version and build',async()=>{
  const {command}=require('../src/library/commands.cjs');
  const row={envelope:{header:{}},current:{version:'1.2',buildId:'new'}};
  const lib={profile:'fixture',rows:new Map([['game',row]]),jobs:new Map(),running:new Map(),project:async()=>({})};
  for(const [version,buildId] of [['1.1','new'],['1.2','old'],['1.2',undefined]]){
    await assert.rejects(command(lib,{profile:'fixture',op:'launch',key:'game',version,buildId}),/LIBRARY_VERSION_CHANGED/);
    assert.equal(lib.running.size,0);
  }
});

async function setup(t,program=Buffer.from('fixture')){
  // Windows CI can expose TEMP through its 8.3 alias. Resolve the parent
  // once, just as Library.addRoot does, before making the isolated tree.
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'link-game-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const project=path.join(root,'One'),target=path.join(root,'Two'),staging=path.join(root,'Staging');
  const blocks=path.join(project,'blocks'),versions=path.join(project,'versions');
  for(const name of [project,target,staging,blocks,versions,path.join(staging,'Data')])await fs.mkdir(name);
  const store=new BlockStore(blocks);
  await fs.writeFile(path.join(staging,'Demo.exe'),program);
  async function add(name){
    const data=randomBytes(1024*1024+57);
    await fs.writeFile(path.join(staging,'Data','level.dat'),data);
    const files=[{path:'Demo.exe',size:program.length,sha:digest(program)},{path:'Data/level.dat',size:data.length,sha:digest(data)}];
    const build=await store.snapshot(staging,{bytes:program.length+data.length,files},'Demo.exe');
    const {id}=await install({store,build,versions});
    return {id,build,buildId:digest(Buffer.from(JSON.stringify(build))),version:name};
  }
  return {root,project,target,add,blocks};
}

test('library move copies verified versions independently; removal preserves saves, modified files and blocks',async t=>{
  const {project,target,add,blocks}=await setup(t);
  const a=await add('one'),b=await add('two'),source=await reveal(project,b);
  const saves=path.join(source,'Data','save.bin');
  await fs.writeFile(saves,'save');
  const before=await fs.readdir(blocks);
  const progress=[];
  await move(project,target,[a,b],undefined,(done,total)=>progress.push([done,total]));
  assert.equal(progress[0][0],0);
  assert.deepEqual(progress.at(-1),[a.build.bytes+b.build.bytes,a.build.bytes+b.build.bytes]);
  for(const v of [a,b]){
    assert.deepEqual(await verifyInstallation(await reveal(target,v),v.build),[]);
    assert.deepEqual(await verifyInstallation(await reveal(project,v),v.build),[]);
  }
  await assert.rejects(fs.stat(path.join(await reveal(target,b),'Data','save.bin')),{code:'ENOENT'});
  const changed=path.join(source,'Demo.exe');
  await fs.writeFile(changed,'changed');
  assert.deepEqual(await remove(project,[a,b]),{removed:3,retained:[b.id]});
  await assert.rejects(reveal(project,a),{code:'ENOENT'});
  assert.equal(await fs.readFile(saves,'utf8'),'save');
  assert.equal(await fs.readFile(changed,'utf8'),'changed');
  assert.deepEqual(await fs.readdir(blocks),before);
  assert.deepEqual(await remove(target,[a,b]),{removed:4,retained:[]});
});

test('library move refuses stale builds, overlapping locations, insufficient space, cancellation and damaged source',async t=>{
  const {project,target,add}=await setup(t);
  const v=await add('demo');
  await assert.rejects(move(project,target,[{...v,buildId:'0'.repeat(64)}]),/LIBRARY_INVALID_BUILD/);
  await assert.rejects(move(project,project,[v]),/LIBRARY_BUSY/);
  await assert.rejects(move(project,path.join(project,'versions'),[v]),/LIBRARY_INVALID_BUILD/);
  await fs.writeFile(path.join(target,'user'),'private');
  await assert.rejects(move(project,target,[v]),/LIBRARY_TARGET_NOT_EMPTY/);
  assert.equal(await fs.readFile(path.join(target,'user'),'utf8'),'private');await fs.unlink(path.join(target,'user'));
  const space=t.mock.method(fs,'statfs',async()=>({bavail:0,bsize:4096}));
  await assert.rejects(move(project,target,[v]),/LIBRARY_DISK_FULL/);space.mock.restore();
  const controller=new AbortController();
  const copying=move(project,target,[v],controller.signal,n=>{if(n)controller.abort();});
  assert(busy(project)&&busy(target));await assert.rejects(remove(project,[v]),/LIBRARY_BUSY/);
  await assert.rejects(copying,{name:'AbortError'});
  assert(!busy(project)&&!busy(target));assert.deepEqual(await fs.readdir(target),[]);
  await fs.writeFile(path.join(await reveal(project,v),'Demo.exe'),'changed');
  await assert.rejects(move(project,target,[v]),/LIBRARY_INVALID_BUILD/);
  await assert.rejects(launch(project,v),/LIBRARY_INVALID_BUILD/);
  assert.deepEqual(await fs.readdir(target),[]);
  await assert.rejects(remove(project,[{...v,id:'..'}]),/LIBRARY_INVALID_BUILD/);
  await assert.rejects(reveal(project,{...v,id:randomUUID()}),{code:'ENOENT'});
});

test('library never follows a redirected data directory during move or uninstall',async t=>{
  const {root,project,target,add}=await setup(t);
  const v=await add('demo'),source=await reveal(project,v),outside=path.join(root,'other');
  const data=path.join(source,'Data');
  await fs.rename(data,outside);
  await fs.symlink(outside,data,process.platform==='win32'?'junction':'dir');
  await assert.rejects(move(project,target,[v]),/LIBRARY_INVALID_BUILD/);
  assert.deepEqual(await fs.readdir(target),[]);
  assert.deepEqual(await remove(project,[v]),{removed:1,retained:[v.id]});
  assert.equal(digest(await fs.readFile(path.join(outside,'level.dat'))),v.build.files[1].sha);
});

test('explicit verified launch starts only selected EXE and releases project lock on exit',{skip:process.platform!=='win32'},async t=>{
  // A local Windows utility exits immediately. No player game is required.
  const exe=await fs.readFile(path.join(process.env.SystemRoot,'System32','whoami.exe'));
  const {project,add}=await setup(t,exe);
  const v=await add('demo');
  const exited=Promise.withResolvers();
  const timer=setTimeout(()=>exited.reject(Error('Child did not exit')),10000);t.after(()=>clearTimeout(timer));
  const starting=launch(project,v,(code,signal)=>exited.resolve({code,signal}));
  assert(busy(project));await assert.rejects(launch(project,v),/LIBRARY_BUSY/);
  const child=await starting;
  assert.equal(child.spawnfile,path.join(project,'versions',v.id,'Demo.exe'));
  assert.equal(child.spawnargs.length,1);
  assert.deepEqual(await exited.promise,{code:0,signal:null});
  assert(!busy(project));
});
