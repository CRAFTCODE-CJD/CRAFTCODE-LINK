'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {seed,publicId}=require('../src/direct/identity.cjs');
const {Library}=require('../src/library/service.cjs');
const {command}=require('../src/library/commands.cjs');
const {digest,publish}=require('../src/library/manifest.cjs');
const {keyOf}=require('../src/library/network.cjs');

const card={title:'Sample',description:'',changes:'',version:'1',art:[],requirements:'Windows'};
async function fixture(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'link-project-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:5}));
  const root=seed(),profile=publicId(root);
  const local={me:{id:profile,device:seed()},profile:{root,friends:[]},links:new Set(),
    store:{file:path.join(dir,'profile.bin'),storage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()}}};
  const lib=new Library(local);t.after(()=>lib.close());
  const run=(op,args={},pick)=>command(lib,{op,profile,...args},{pick:async()=>pick});
  const [a,b,folder]=await Promise.all(['A','B','Game'].map(async name=>{
    const d=path.join(dir,name);await fs.mkdir(d);return d;
  }));
  const first=(await run('add-root',{},a)).id,second=(await run('add-root',{},b)).id;
  async function release(version,key,trailer){
    await fs.writeFile(path.join(folder,'Game.exe'),'Demo');
    await fs.writeFile(path.join(folder,'Example.dat'),'v'+version);
    const {draft}=await run('import',{rootId:first,folder:true},folder);
    return run('publish',{key,draft,trailer,entry:'Game.exe',card:{...card,version,art:['data:image/jpeg;base64,/9j/2Q==']},
      channel:'playtest',until:0,friends:[],groups:[]});
  }
  async function install(key){
    await run('install',{rootId:first,key});
    await lib.jobs.get(key)?.promise;
    assert.equal(lib.rows.get(key).task,null);
    assert(lib.rows.get(key).current);
  }
  return {lib,run,first,second,release,install};
}

test('library commands move back to a used root, verify rollback and retain the published snapshot on uninstall',async t=>{
  const {lib,run,first,second,release,install}=await fixture(t);
  const key=await release('1');await install(key);
  await release('2',key);await install(key);
  const initial=lib.rows.get(key);
  const project=await lib.project(first,key);
  const save=path.join(project.versions,initial.current.id,'save.dat');
  await fs.writeFile(save,'test save');
  await run('move',{key,rootId:second});
  assert.equal(lib.rows.get(key).rootId,second);
  assert.deepEqual(await fs.readdir(project.store.directory),[]);
  assert.equal(await fs.readFile(save,'utf8'),'test save');
  assert.deepEqual(await run('verify',{key}),{valid:true});
  await run('rollback',{key});
  assert.equal(lib.rows.get(key).current.version,'1');
  await run('move',{key,rootId:first});
  assert.deepEqual(await run('verify',{key}),{valid:true});
  const back=lib.rows.get(key);
  assert.equal(back.current.version,'1');assert.equal(back.previous.version,'2');
  assert.notEqual(back.previous.id,initial.current.id);
  assert.equal(await fs.readFile(save,'utf8'),'test save');
  const currentArt=back.envelope.header.card.art[0],parts=back.previous.build.files.flatMap(f=>f.parts);
  await run('remove',{key});
  assert.equal(await fs.readFile(save,'utf8'),'test save');
  assert.equal(lib.rows.get(key).current,null);
  assert.deepEqual(new Set(await fs.readdir(project.store.directory)),new Set([currentArt,...parts]));
  assert.equal((await lib.edition(lib.rows.get(key))).id,back.envelope.header.buildId);
  await install(key);
  assert.equal(lib.rows.get(key).current.version,'2');
});

test('failed move commit preserves active game and preexisting target entries, releases only new bytes',async t=>{
  const {lib,run,first,second,release,install}=await fixture(t);
  const key=await release('1');await install(key);
  const dest=await lib.project(second,key),existing=path.join(dest.versions,'notes.txt');
  await fs.writeFile(existing,'untouched');
  const arbitrary=path.join(dest.store.directory,'private.data');
  await fs.writeFile(arbitrary,'untouched');
  const mock=t.mock.method(lib,'commit',()=>{throw Error('journal full');});
  await assert.rejects(run('move',{rootId:second,key}),/journal full/);mock.mock.restore();
  assert.equal(lib.rows.get(key).rootId,first);
  assert.deepEqual(await run('verify',{key}),{valid:true});
  assert.deepEqual(await fs.readdir(dest.versions),['notes.txt']);
  assert.deepEqual(await fs.readdir(dest.store.directory),['private.data']);
  assert.equal(await fs.readFile(existing,'utf8'),'untouched');
  assert(!lib.jobs.has(key));
});

test('cancelling an update releases unreferenced blocks only, then uninstall clears player cache',async t=>{
  const {lib,run,first}=await fixture(t);
  const root=seed(),gameId=randomUUID();
  const bytes=[Buffer.from('same'),Buffer.from('old'),Buffer.from('new')];
  function edition(revision){
    const files=[bytes[0],bytes[revision]].map((b,i)=>({path:i?'Version.txt':'Demo.exe',size:b.length,sha:digest(b),parts:[digest(b)]}));
    return publish(root,{gameId,revision,card,build:{entry:'Demo.exe',platform:'win32-x64',files,bytes:7}});
  }
  const old=edition(1),next=edition(2),key=keyOf(next.envelope.header);
  const project=await lib.project(first,key);
  for(const b of bytes)await project.store.put(digest(b),b);
  for(const e of [old,next])await lib.writeDocument(project.dir,e.envelope.header.buildId,e.document);
  const build=JSON.parse(old.document),id=randomUUID(),dir=path.join(project.versions,id);
  await fs.mkdir(dir);
  await Promise.all(build.files.map((f,i)=>fs.writeFile(path.join(dir,f.path),bytes[i])));
  const row={own:false,rootId:first,envelope:next.envelope,task:{rootId:first,status:'paused',buildId:next.envelope.header.buildId},
    current:{id,version:'1',build,buildId:old.envelope.header.buildId}};
  lib.commit(key,row);
  await run('cancel',{key});
  assert.deepEqual(new Set(await fs.readdir(project.store.directory)),new Set([digest(bytes[0]),digest(bytes[1])]));
  assert.deepEqual(await run('verify',{key}),{valid:true});
  await run('remove',{key});
  assert.deepEqual(await fs.readdir(project.store.directory),[]);
  assert.deepEqual(await fs.readdir(project.versions),[]);
});

test('optional local archive publishes, installs, moves twice and uninstalls without running its executable',
  {skip:!process.env.LINK_QA_LOCAL_ARCHIVE,timeout:600000},async t=>{
    const {lib,run,first,second,install}=await fixture(t);
    const draft=await run('import',{rootId:first},process.env.LINK_QA_LOCAL_ARCHIVE);
    assert.equal(draft.executables.length,1);
    const key=await run('publish',{draft:draft.draft,entry:draft.executables[0],card,channel:'playtest',until:0,friends:[],groups:[]});
    await install(key);
    const original=lib.rows.get(key).current.buildId;
    for(const rootId of [second,first]){
      await run('move',{key,rootId});
      assert.equal(lib.rows.get(key).current.buildId,original);
      assert.deepEqual(await run('verify',{key}),{valid:true});
    }
    await run('remove',{key});
    assert.equal(lib.rows.get(key).current,null);
    assert.equal((await lib.edition(lib.rows.get(key))).id,original);
    t.diagnostic('Verified '+draft.bytes+' bytes after both moves');
  });

test('republishing reclaims obsolete blocks and preserves shared content plus installed versions',async t=>{
  const {lib,first,release,install}=await fixture(t);
  const key=await release('1');
  const project=await lib.project(first,key);
  const one=await lib.edition(lib.rows.get(key));
  const common=digest(Buffer.from('Demo')),unused=digest(Buffer.from('v1'));
  assert(await project.store.has(unused,2));
  await release('2',key);
  assert(!await project.store.has(unused,2));
  assert(await project.store.has(common,4));
  await assert.rejects(fs.stat(path.join(project.dir,one.id+'.json')),{code:'ENOENT'});
  await install(key);
  await release('3',key);
  assert(await project.store.has(digest(Buffer.from('v2')),2));
  assert(await project.store.has(digest(Buffer.from('v3')),2));
});

test('only one rollback version is retained and old saves survive pruning',async t=>{
  const {lib,run,first,release,install}=await fixture(t);
  const key=await release('1');await install(key);
  const original=lib.rows.get(key).current;
  const project=await lib.project(first,key);
  const folder=path.join(project.versions,original.id);
  await fs.writeFile(path.join(folder,'player.save'),'saved');
  for(const version of ['2','3']){
    await release(version,key);await install(key);
  }
  assert.equal(lib.rows.get(key).archive.length,0);
  assert.deepEqual(await fs.readdir(folder),['player.save']);
  assert.equal(await fs.readFile(path.join(folder,'player.save'),'utf8'),'saved');
  await run('rollback',{key});
  assert.equal(lib.rows.get(key).current.version,'2');
  assert((await run('verify',{key})).valid);
});

test('publisher may cancel only the active import and retains the original',async t=>{
  const {lib,run,first}=await fixture(t);
  const source=await fs.mkdtemp(path.join(os.tmpdir(),'link-import-interrupt-'));
  t.after(()=>fs.rm(source,{recursive:true,force:true}));
  const file=path.join(source,'Demo.exe');
  await fs.writeFile(file,Buffer.alloc(12*1024**2,4));
  const operation=randomUUID();
  const task=run('import',{rootId:first,operation},source);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(await run('cancel-import',{operation:randomUUID()}),null);
  for(let i=0;i<500;i++){
    const current=await run('build-progress',{operation});
    if(current?.total)break;
    await new Promise(resolve=>setTimeout(resolve,2));
  }
  const status=await run('cancel-import',{operation});
  assert.equal(status.total,12*1024**2);assert.equal(await task,null);
  assert.equal(lib.drafts.size,0);assert.equal(lib.scratch.size,0);
  assert.equal((await fs.stat(file)).size,12*1024**2);
  assert.deepEqual(await fs.readdir(await lib.root(first)),['.owner']);
});

test('failed publication releases only new blocks and keeps last signed snapshot',async t=>{
  const {lib,release,first}=await fixture(t);
  const key=await release('first');
  const project=await lib.project(first,key);
  const before=await fs.readdir(project.store.directory);
  const commit=lib.commit.bind(lib);
  lib.commit=()=>{throw Error('journal full');};
  await assert.rejects(release('second',key),/journal full/);
  lib.commit=commit;
  assert.deepEqual(await fs.readdir(project.store.directory),before);
  const previous=await lib.edition(lib.rows.get(key));
  for(const [hash,size] of previous.blocks)assert(await previous.store.has(hash,size));
});

test('optional film is bound to the edition, follows the store and is never part of the install',async t=>{
  const {lib,run,second,release,install}=await fixture(t);
  const trailer=require('../src/library/trailer.cjs');
  const bytes=Buffer.alloc(4*1024**2+253,13);
  bytes.write('ftyp',4);
  const key=await release('1',undefined,bytes);
  const row=lib.rows.get(key),film=row.trailer;
  assert.equal(film.media.blocks.length,2);
  assert.throws(()=>trailer.prepare(new Uint8Array(13)));
  assert.throws(()=>trailer.prepare({blocks:film.media.blocks}));
  assert.throws(()=>trailer.validate(row.envelope,{...film,media:{...film.media,size:bytes.length-1}}));
  await assert.rejects(run('video-block',{key,index:-1,revision:1}));
  await assert.rejects(run('video-block',{key,index:0,revision:2}));
  await install(key);
  assert(lib.rows.get(key).current.build.bytes<100);
  await run('move',{key,rootId:second});
  const read=(index,revision=1)=>run('video-block',{key,index,revision});
  assert.deepEqual(Buffer.concat([await read(0),await read(1)]),bytes);
  await release('2',key);
  const next=lib.rows.get(key);
  assert.throws(()=>trailer.validate(next.envelope,film));
  trailer.validate(next.envelope,next.trailer);
  assert.deepEqual(await read(1,2),bytes.subarray(4*1024**2));
  await release('3',key,null);
  await assert.rejects(read(1,3));
  const project=await lib.project(second,key);
  for(const sha of film.media.blocks)assert.equal(await project.store.has(sha),false);
});
test('film requests enforce publication access, exact offsets and integrity before playback',async t=>{
  const {lib,release}=await fixture(t),bytes=Buffer.alloc(270000,1);
  bytes.write('ftyp',4);
  const key=await release('1',undefined,bytes),row=lib.rows.get(key);
  const peer={card:{id:publicId(seed())}};
  lib.s.groups={friend:id=>id===peer.card.id};lib.s.roomInfo=()=>null;
  const ref=lib.network.ref(row);
  const args={...ref,sha:row.trailer.media.blocks[0],offset:0,index:0};
  const get=change=>lib.network.remote(peer,'trailer',{...args,...change});
  await assert.rejects(get({}));
  row.friends.push(peer.card.id);
  await assert.rejects(get({offset:1}));
  await assert.rejects(get({sha:row.envelope.header.card.art[0]}));
  await assert.rejects(get({index:1}));
  const mirror={...row,own:false};
  const network=Object.create(lib.network);
  const sink={rows:new Map([[key,mirror]]),network,shutdown:new AbortController()};
  network.lib=sink;
  network.link=()=>peer;
  network.wire={request:(l,op,a)=>lib.network.remote(l,op,a)};
  const read=()=>require('../src/library/trailer.cjs').load(sink,mirror,key,1,0);
  assert.deepEqual(await read(),bytes);
  network.wire={request:async(l,op,a)=>{
    const part=Buffer.from(await lib.network.remote(l,op,a),'base64');part[0]^=1;return part.toString('base64');
  }};
  await assert.rejects(read());
  const operation=randomUUID();
  network.wire={request:(l,op,a,signal)=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('Cancelled')),{once:true}))};
  const pending=require('../src/library/trailer.cjs').load(sink,mirror,key,1,0,operation);
  await command(sink,{op:'cancel-video',key,operation:randomUUID()});
  assert.equal(sink.videoRequest.operation,operation);
  await command(sink,{op:'cancel-video',key,operation});
  await assert.rejects(pending,/Cancelled/);
  assert(!sink.videoRequest);
  row.revoked=true;
  await assert.rejects(get({}));
});

async function installedCopies(t){
  const f=await fixture(t),{lib,first}=f;
  const author=seed(),gameId=randomUUID();
  const common=Buffer.from('same');
  let key,project,previous;
  for(const revision of [1,2]){
    const data=[common,Buffer.from('rev'+revision)];
    const files=data.map((b,i)=>({path:i?'Version.txt':'Demo.exe',size:b.length,sha:digest(b),parts:[digest(b)]}));
    const build={entry:'Demo.exe',platform:'win32-x64',files,bytes:8};
    const e=publish(author,{gameId,revision,card,build});
    key=keyOf(e.envelope.header);
    project=await lib.project(first,key);
    const id=randomUUID(),dir=path.join(project.versions,id);
    await fs.mkdir(dir);
    for(const [i,b] of data.entries()){
      await project.store.put(digest(b),b);
      await fs.writeFile(path.join(dir,files[i].path),b);
    }
    await lib.writeDocument(project.dir,e.envelope.header.buildId,e.document);
    const current={id,version:String(revision),build,buildId:e.envelope.header.buildId};
    lib.commit(key,{own:false,rootId:first,envelope:e.envelope,current,previous});
    previous=current;
  }
  return {...f,project,key,common,row:lib.rows.get(key)};
}

test('library preview never deletes; cleanup keeps saves, version history, offline moves and verified reads',async t=>{
  const {lib,run,key,project,row,common,second}=await installedCopies(t);
  const own=await run('cache-size');
  assert.equal(own.bytes,12);
  assert.equal((await fs.readdir(project.store.directory)).length,3);
  const save=path.join(project.versions,row.current.id,'save.dat');
  await fs.writeFile(save,'custom');
  const unrelated=path.join(project.store.directory,digest(Buffer.from('unrelated')));
  await fs.writeFile(unrelated,'unrelated');
  await assert.rejects(run('clear-cache',{token:randomUUID()}),/BUSY/);
  const done=await run('clear-cache',{token:own.token});
  assert.deepEqual(done,{bytes:12,games:1,skipped:0,token:null});
  await assert.rejects(run('clear-cache',{token:own.token}),/BUSY/);
  assert.equal((await run('cache-size')).bytes,0);
  assert.equal(await fs.readFile(save,'utf8'),'custom');
  assert.deepEqual(await fs.readdir(project.store.directory),[path.basename(unrelated)]);
  const edition=await lib.edition(lib.rows.get(key));
  assert.deepEqual(await edition.store.read(digest(common),4),common);
  await run('rollback',{key});
  assert.deepEqual(await run('verify',{key}),{valid:true});
  await run('move',{key,rootId:second});
  assert.deepEqual(await run('verify',{key}),{valid:true});
  assert.equal((await fs.readdir((await lib.project(second,key)).store.directory)).length,0);
  assert.equal(await fs.readFile(save,'utf8'),'custom');
  await run('rollback',{key});
  assert.deepEqual(await run('verify',{key}),{valid:true});
  await run('remove',{key});
  assert.equal(await fs.readFile(unrelated,'utf8'),'unrelated');
});

test('cleanup skips publishers, jobs, changed selections, paused downloads, modified files and hard links',async t=>{
  const {lib,run,key,project,row,common,release,install}=await installedCopies(t);
  const author=await release('1');await install(author);
  for(const status of ['sharing','task','running','jobs','changed']){
    const {token,bytes}=await run('cache-size');assert.equal(bytes,12);
    if(status==='sharing')row.sharing=true;
    if(status==='task')row.task={status:'paused'};
    if(status==='running')lib.running.set(key,true);
    if(status==='jobs')lib.jobs.set(key,{});
    if(status==='changed')lib.commit(key,{...row});
    assert.equal((await run('clear-cache',{token})).bytes,0);
    row.sharing=false;row.task=null;lib.running.delete(key);lib.jobs.delete(key);lib.commit(key,row);
  }
  await fs.writeFile(path.join(project.versions,row.current.id,'Demo.exe'),'edit');
  assert.equal((await run('clear-cache',await run('cache-size'))).bytes,0);
  assert.equal(await fs.readFile(project.store.file(digest(common)),'utf8'),'same');
  const link=path.join(project.dir,'extra-copy');
  await fs.link(project.store.file(digest(common)),link);
  assert.equal((await run('cache-size')).bytes,0);
  assert.equal(await fs.readFile(link,'utf8'),'same');
  assert.equal(lib.jobs.size,0);
});

test('compact games after restart reuse installed bytes offline and never serve a changed block',async t=>{
  const {lib,run,project,key,row,common}=await installedCopies(t);
  const review=await run('cache-size');
  assert.equal((await run('clear-cache',review)).bytes,12);
  await lib.close();
  assert.equal(lib.cacheReview,null);assert.equal(lib.editions.size,0);
  const again=new Library(lib.s);
  t.after(()=>again.close());await again.recovered;
  const edition=await again.edition(again.rows.get(key));
  const plan=()=>require('../src/library/install.cjs').plan(edition.store,edition.build);
  assert.equal((await plan()).download,0);
  assert.deepEqual(await edition.store.read(digest(common),4),common);
  await fs.writeFile(path.join(project.versions,row.current.id,'Demo.exe'),'edit');
  assert.equal((await plan()).download,4);
  await assert.rejects(edition.store.read(digest(common),4),{code:'ENOENT'});
});

test('only the active cleanup ticket can interrupt deletion and the next scan can resume',async t=>{
  const {lib,run,project}=await installedCopies(t);
  const review=await run('cache-size');
  const removing=run('clear-cache',review);
  assert.equal(await run('stop-cache',{token:randomUUID()}),null);
  assert.deepEqual(await run('cache-progress',review),{bytes:0,stopping:false});
  assert.deepEqual(await run('stop-cache',review),{bytes:0,stopping:true});
  assert.equal((await removing).stopped,true);
  assert.equal(lib.cleaning,null);assert.equal(lib.jobs.size,0);
  assert.equal(await run('cache-progress',review),null);
  assert.equal((await fs.readdir(project.store.directory)).length,3);
  assert.equal((await run('clear-cache',await run('cache-size'))).bytes,12);
});
