'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {seed,publicId}=require('../src/direct/identity.cjs');
const {BlockStore,BLOCK,digest,verifyTree,publish,authenticate,receiveManifest}=require('../src/library/manifest.cjs');
const {plan,install,verifyInstallation}=require('../src/library/install.cjs');

const card={title:'Demo',description:'Closed test',version:'1',changes:'',requirements:'Windows',art:[]};
async function fixture(t){
  // Windows CI can expose TEMP through its 8.3 alias. Resolve the parent
  // once, just as Library.addRoot does, before making the isolated tree.
  const base=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'link-build-'));
  t.after(()=>fs.rm(base,{recursive:true,force:true,maxRetries:5}));
  const [folder,cache,destination,versions]=await Promise.all(['game','author','reader','versions'].map(async name=>{
    const p=path.join(base,name);await fs.mkdir(p);return p;
  }));
  const author=new BlockStore(cache),store=new BlockStore(destination);
  const snapshot=async byte=>{
    const data=Buffer.alloc(BLOCK+11,7);data[BLOCK]=byte;
    await fs.writeFile(path.join(folder,'Demo.exe'),data);
    return author.snapshot(folder,{bytes:data.length,files:[{path:'Demo.exe',size:data.length,sha:digest(data)}]},'Demo.exe');
  };
  return {folder,author,store,snapshot,versions};
}
test('signed editions reject substitution, rollback, unsafe trees and changed pages',async t=>{
  const {snapshot}=await fixture(t),build=await snapshot(1);
  const root=seed(),publisher=publicId(root),gameId=randomUUID();
  const {envelope,document}=publish(root,{card,build,gameId});
  assert.equal(authenticate(envelope,publisher).revision,1);
  assert.throws(()=>authenticate(envelope,publicId(seed())));
  assert.throws(()=>authenticate(envelope,publisher,{...envelope.header,revision:2}));
  const edited=structuredClone(envelope);edited.header.card.title='Changed';
  assert.throws(()=>authenticate(edited,publisher));
  assert.deepEqual((await receiveManifest(envelope,publisher,null,async(p,n)=>document.subarray(p,p+n))).build,build);
  await assert.rejects(receiveManifest(envelope,publisher,null,async(p,n)=>Buffer.alloc(n)));
  for(const name of ['../Demo.exe','C:/Demo.exe','Demo.exe:ads','/Demo.exe','NUL.exe'])
    assert.throws(()=>verifyTree({...build,entry:name,files:[{...build.files[0],path:name}]}));
  assert.throws(()=>verifyTree({...build,bytes:build.bytes*2,files:[...build.files,{...build.files[0],path:'demo.exe'}]}));
});
test('failed update preserves working version; verified block reuse and repair',async t=>{
  const {author,store,snapshot,versions}=await fixture(t);
  const first=await snapshot(1),next=await snapshot(2);
  const fetchBlock=(sha,size)=>author.read(sha,size);
  const installed=await install({store,versions,build:first,fetchBlock});
  const original=path.join(versions,installed.id);
  assert.deepEqual(await verifyInstallation(original,first),[]);
  assert.equal((await plan(store,next)).download,11);
  await assert.rejects(install({store,versions,build:next,fetchBlock:async()=>Buffer.alloc(11)}));
  assert.deepEqual(await fs.readdir(versions),[installed.id]);
  let allowed=true;
  await assert.rejects(install({store,versions,build:next,authorize:()=>assert(allowed),fetchBlock:async(...a)=>{
    allowed=false;return fetchBlock(...a);
  }}));
  assert.deepEqual(await verifyInstallation(original,first),[]);
  const updated=await install({store,versions,build:next,fetchBlock});
  assert.equal(updated.download,11);
  const folder=path.join(versions,updated.id);
  await fs.writeFile(path.join(folder,'Demo.exe'),'broken');
  assert.deepEqual(await verifyInstallation(folder,next),['Demo.exe']);
  const repaired=await install({store,versions,build:next,fetchBlock:()=>assert.fail()});
  assert.deepEqual(await verifyInstallation(path.join(versions,repaired.id),next),[]);
  assert.deepEqual(await verifyInstallation(original,first),[]);
});
