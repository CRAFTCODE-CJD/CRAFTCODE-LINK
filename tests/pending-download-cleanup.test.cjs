'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {StorageLocation,MARKER}=require('../src/storage-location.cjs');
const {PartialJournal}=require('../src/files/partial-journal.cjs');
const {fileIdentity}=require('../src/files/saved-download.cjs');
const {pendingDownloads,eraseProfileAfterCleanup}=require('../src/files/pending-download-cleanup.cjs');

async function fixture(t){
  const parent=await fs.realpath(os.tmpdir()),root=await fs.mkdtemp(path.join(parent,'link-purge-partials-'));
  t.after(async()=>{
    assert.equal(path.dirname(root),parent);assert(path.basename(root).startsWith('link-purge-partials-'));
    await fs.rm(root,{recursive:true,force:true,maxRetries:12,retryDelay:100});
  });
  const anchor=path.join(root,'profile'),downloads=path.join(root,'download-a'),second=path.join(root,'download-b');
  await Promise.all([fs.mkdir(downloads),fs.mkdir(second)]);
  const location=new StorageLocation({anchor,downloads,privateDirectory:()=>{},dialog:{showOpenDialog:async()=>({canceled:false,filePaths:[second]})}});
  location.bootstrap();return {root,location,profile:location.current,downloads,second};
}
async function part(journal,downloads,identity=true,room='DM-'+'a'.repeat(12)){
  const id=randomUUID(),dir=path.join(downloads,'CRAFTCODE LINK',room),filename=path.join(dir,'.link-'+id+'.part');
  await fs.mkdir(dir,{recursive:true});await fs.writeFile(filename,'unfinished fixture');
  const record=path.join(journal.dir,id+'.json');
  await journal.track(id,downloads,room,identity?fileIdentity(await fs.stat(filename,{bigint:true})):undefined,identity);
  return {id,dir,filename,record};
}
test('explicit cleanup removes only journal-owned partials, retains offline receipts, and safely retries old roots',async t=>{
  const f=await fixture(t),journal=new PartialJournal(f.profile);
  const former=await part(journal,f.downloads);
  await f.location.command({op:'choose-downloads'});
  const current=await part(journal,f.second);
  const complete=path.join(current.dir,'saved.bin'),unrelated=path.join(current.dir,'.link-'+randomUUID()+'.part');
  await fs.writeFile(complete,'complete');await fs.writeFile(unrelated,'other file');
  assert.deepEqual(await pendingDownloads(f.location),{pendingDownloads:2,unverifiedPartials:false});
  const disconnected=path.join(f.root,'unavailable-download-a');
  await fs.rename(f.downloads,disconnected); // synthetic removable volume, not an OS route/device change
  assert.deepEqual(await pendingDownloads(f.location,true),{pendingDownloads:1,unverifiedPartials:false});
  await assert.rejects(fs.stat(current.filename),{code:'ENOENT'});
  await assert.rejects(fs.stat(current.record),{code:'ENOENT'});
  assert((await fs.stat(former.record)).isFile());
  assert.equal(await fs.readFile(path.join(disconnected,path.relative(f.downloads,former.filename)),'utf8'),'unfinished fixture');
  assert.equal(await fs.readFile(complete,'utf8'),'complete');assert.equal(await fs.readFile(unrelated,'utf8'),'other file');
  await fs.rename(disconnected,f.downloads);
  assert.deepEqual(await pendingDownloads(f.location,true),{pendingDownloads:0,unverifiedPartials:false});
  await assert.rejects(fs.stat(former.filename),{code:'ENOENT'});await assert.rejects(fs.stat(former.record),{code:'ENOENT'});
  assert.equal(await fs.readFile(complete,'utf8'),'complete');assert.equal(await fs.readFile(unrelated,'utf8'),'other file');
});
test('legacy unknown identity, malformed receipts and linked journals remain unresolved, not deletion authority',async t=>{
  const f=await fixture(t),journal=new PartialJournal(f.profile),legacy=await part(journal,f.downloads,false);
  const malformed=path.join(journal.dir,randomUUID()+'.json');await fs.writeFile(malformed,'{');
  assert.deepEqual(await pendingDownloads(f.location,true),{pendingDownloads:2,unverifiedPartials:false});
  assert.equal(await fs.readFile(legacy.filename,'utf8'),'unfinished fixture');
  assert.equal(await fs.readFile(malformed,'utf8'),'{');
  await fs.unlink(legacy.filename);await fs.unlink(malformed);
  assert.deepEqual(await pendingDownloads(f.location,true),{pendingDownloads:0,unverifiedPartials:false});
  const outside=path.join(f.root,'outside');await fs.mkdir(outside);await fs.writeFile(path.join(outside,'keep'),'unchanged');
  await fs.symlink(outside,journal.dir,process.platform==='win32'?'junction':'dir');
  assert.equal((await pendingDownloads(f.location,true)).unverifiedPartials,true);
  assert.equal(await fs.readFile(path.join(outside,'keep'),'utf8'),'unchanged');
});
test('historical owned journal locations can be cleaned; unavailable or foreign locations stay unverified',async t=>{
  const f=await fixture(t),owner=f.location.state.owner;
  const previous=path.join(f.root,'old-drive','CRAFTCODE LINK Data'),foreign=path.join(f.root,'foreign-drive','CRAFTCODE LINK Data');
  for(const [dir,token] of [[previous,owner],[foreign,randomUUID()]]){
    await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,MARKER),JSON.stringify({version:1,product:'CRAFTCODE LINK',owner:token}));
  }
  const former=await part(new PartialJournal(previous),f.downloads),other=await part(new PartialJournal(foreign),f.downloads);
  f.location.state.previousDirectories=[previous,foreign];
  assert.deepEqual(await pendingDownloads(f.location,true),{pendingDownloads:0,unverifiedPartials:true});
  await assert.rejects(fs.stat(former.filename),{code:'ENOENT'});
  assert.equal(await fs.readFile(other.filename,'utf8'),'unfinished fixture');
  assert((await fs.stat(other.record)).isFile());
  f.location.state.previousDirectories=[previous];
  await fs.rename(path.dirname(previous),path.join(f.root,'old-offline'));
  assert.equal((await pendingDownloads(f.location,true)).unverifiedPartials,true);
});
test('direct profile reset reaches irreversible erase only after successful complete cleanup',async()=>{
  for(const state of [{pendingDownloads:1,unverifiedPartials:false},{pendingDownloads:0,unverifiedPartials:true},Error('blocked disk')]){
    const calls=[];
    await assert.rejects(eraseProfileAfterCleanup({stop:()=>calls.push('stop'),cleanup:()=>{
      calls.push('cleanup');if(state instanceof Error)throw state;return state;
    },erase:()=>calls.push('erase'),resume:()=>calls.push('resume')}));
    assert.deepEqual(calls,['stop','cleanup','resume']);
  }
  const calls=[];
  await eraseProfileAfterCleanup({stop:()=>calls.push('stop'),cleanup:()=>({pendingDownloads:0,unverifiedPartials:false}),erase:()=>calls.push('erase'),resume:()=>calls.push('resume')});
  assert.deepEqual(calls,['stop','erase']);
});
