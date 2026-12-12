'use strict';
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict'),test=require('node:test');
const {randomUUID}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const {Library}=require('../src/library/service.cjs');
const {seed}=require('../src/direct/identity.cjs');

async function environment(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'link-library-recovery-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  const local={me:{id:seed(),device:seed()},links:new Set(),
    store:{file:path.join(dir,'profile.bin'),storage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()}}};
  const lib=new Library(local);
  const {id}=await lib.addRoot(dir);
  const root=await lib.root(id);
  const source=path.join(dir,'Source');await fs.mkdir(source);
  await fs.writeFile(path.join(source,'Main.exe'),'sample');await fs.writeFile(path.join(source,'Prefs.ini'),'initial');
  return {local,lib,id,root,source};
}
const missing=async file=>assert.rejects(fs.stat(file),{code:'ENOENT'});

test('restart after a process exits while writing a stage reclaims recorded parts and preserves unowned files',async t=>{
  const {local,lib,id,root,source}=await environment(t);
  const key='sample';
  const project=await lib.project(id,key);await lib.close();
  const child=spawnSync(process.execPath,['-e',`
    const {Library}=require('./src/library/service.cjs');
    const {install}=require('./src/library/install.cjs');
    const {BLOCK,digest}=require('./src/library/manifest.cjs');
    const recovery=require('./src/library/recovery.cjs');
    const {id,me,file,key,source}=JSON.parse(process.env.LIBRARY_TEST_ARGS);
    const lib=new Library({me,links:new Set(),store:{file,storage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()}}});
    (async()=>{
      await lib.recovered;
      await lib.draft(source,id);
      const project=await lib.project(id,key),data=Buffer.alloc(BLOCK,1),hash=digest(data);
      await project.store.put(hash,data);
      const bytes=BLOCK*2;
      const build={platform:'win32-x64',entry:'Main.exe',bytes,
        files:[{path:'Main.exe',size:bytes,parts:[hash,hash],sha:digest(Buffer.concat([data,data]))}]};
      await install({...project,build,beginStage:(folder,stage)=>recovery.begin(lib,id,folder,stage,key),
        onProgress:status=>{if(status==='install')process.exit(73);}});
    })().catch(e=>{console.error(e);process.exit(1);});
  `],{env:{...process.env,LIBRARY_TEST_ARGS:JSON.stringify({me:local.me,file:local.store.file,key,id,source})},
    cwd:path.join(__dirname,'..'),windowsHide:true,encoding:'utf8',timeout:30000});
  assert.equal(child.status,73,child.stderr);
  const partial=path.join(project.versions,(await fs.readdir(project.versions)).find(n=>n.startsWith('.stage-')));
  const draft=path.join(root,(await fs.readdir(root)).find(n=>n.startsWith('.draft-')));
  const arbitrary=path.join(root,'.draft-'+randomUUID());
  await fs.mkdir(arbitrary);await fs.writeFile(path.join(arbitrary,'file.txt'),'private');
  await fs.writeFile(path.join(draft,'Prefs.ini'),'changed');
  await fs.writeFile(path.join(draft,'user.sav'),'save');
  assert.equal((await fs.stat(path.join(partial,'Main.exe'))).size,4*1024**2);
  const next=new Library(local);
  await next.recovered;
  assert.equal(next.scratch.size,0);
  await missing(partial);await missing(path.join(draft,'Main.exe'));
  assert.equal(await fs.readFile(path.join(draft,'Prefs.ini'),'utf8'),'changed');
  assert.equal(await fs.readFile(path.join(draft,'user.sav'),'utf8'),'save');
  assert.equal(await fs.readFile(path.join(arbitrary,'file.txt'),'utf8'),'private');
  assert.equal(await fs.readFile(path.join(source,'Main.exe'),'utf8'),'sample');
  await next.close();
});

test('tampered cleanup ledger grants no permission, even for an original imported file',async t=>{
  const {lib,id,source,root}=await environment(t);
  const d=await lib.draft(source,id);
  const file=path.join(root,'.pending-'+d.draft),original=await fs.readFile(file);
  const damaged=Buffer.from(original);damaged[0]^=1;await fs.writeFile(file,damaged);
  await assert.rejects(lib.discard(d.draft),/LIBRARY_INVALID_BUILD/);
  const game=path.join(root,'.draft-'+d.draft,'Main.exe');
  assert.equal(await fs.readFile(game,'utf8'),'sample');
  await fs.writeFile(file,original);
  await require('../src/library/recovery.cjs').recover(lib);
  assert.equal(lib.scratch.size,0);
  await missing(game);
  await lib.close();
});

test('replaced file and redirected recovery directories are never unlinked',async t=>{
  const {lib,id,root,source}=await environment(t);
  const d=await lib.draft(source,id),folder=path.join(root,'.draft-'+d.draft);
  const file=path.join(folder,'Main.exe');
  await fs.rename(file,file+'.old');await fs.writeFile(file,'sample');
  await lib.discard(d.draft);
  assert.equal(await fs.readFile(file,'utf8'),'sample');
  const second=await lib.draft(source,id),other=path.join(root,'.draft-'+second.draft);
  await fs.rename(other,other+'.old');
  await fs.symlink(source,other,process.platform==='win32'?'junction':'dir');
  await assert.rejects(lib.discard(second.draft),/LIBRARY_INVALID_BUILD/);
  assert.equal(await fs.readFile(path.join(source,'Main.exe'),'utf8'),'sample');
  await lib.close();
});
