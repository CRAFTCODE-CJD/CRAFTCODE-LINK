'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {createRequire}=require('node:module');
const {integrityComponentNames}=require('../src/install-integrity.cjs');
const {verifyLibraryInventory,copyProductionDependencies}=require('../scripts/package-win.cjs');
const {writeNotices,noticeName}=require('../scripts/third-party-notices.cjs');
const root=path.resolve(__dirname,'..');
const files=new Set(integrityComponentNames);

async function fixture(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'link-library-package-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  return dir;
}

test('library modules are mandatory in the fixed inventory and fit the native helper',async t=>{
  // Check the limit enforced by the Windows maintenance helper, including
  // its extra BUILD-INFO.json entry, rather than a stale second constant.
  const source=await fs.readFile(path.join(root,'installer','care','integrity.go'),'utf8');
  const limit=Number(/len\(inventory\)\s*>\s*(\d+)/.exec(source)?.[1]);
  assert.equal(limit,132,'unexpected maintenance inventory limit');
  const appSource=await fs.readFile(path.join(root,'src','install-integrity.cjs'),'utf8');
  assert.equal(Number(/Object\.keys\(files\)\.length\+1>(\d+)/.exec(appSource)?.[1]),limit,
    'application and Windows maintenance inventories must agree');
  assert(files.size+1<=limit,'maintenance inventory also requires BUILD-INFO.json');
  for(const name of ['overlay.cjs','overlay-preload.cjs','overlay.html','overlay.js','overlay.css']){
    assert(files.has('resources/app/src/play/'+name),'missing overlay component '+name);
  }
  await verifyLibraryInventory(root);
  for(const name of files){
    if(!/^resources\/app\/src\/(?:library\/|renderer\/library)/.test(name))continue;
    const item=await fs.lstat(path.join(root,name.slice('resources/app/'.length)));
    assert(item.isFile()&&item.size>0&&item.size<1024**2,name);
  }
  const fixtureRoot=await fixture(t);
  await fs.mkdir(path.join(fixtureRoot,'src','renderer'),{recursive:true});
  await fs.mkdir(path.join(fixtureRoot,'src','library'),{recursive:true});
  await fs.writeFile(path.join(fixtureRoot,'src','library','untracked.cjs'),'module.exports={}');
  await assert.rejects(verifyLibraryInventory(fixtureRoot),/missing from installation inventory/);
});

test('production dependency copy installs a working ZIP reader and license notices without Electron dev packages',async t=>{
  const dir=await fixture(t);
  const app=path.join(dir,'resources','app');
  await fs.mkdir(app,{recursive:true});
  await copyProductionDependencies(app,'x64');
  const packaged=createRequire(path.join(app,'package.json'));
  for(const name of ['yauzl','pend']){
    const source=path.join(root,'node_modules',name);
    const target=path.join(app,'node_modules',name);
    assert.equal(packaged.resolve(name),path.join(target,'index.js'));
    for(const file of ['package.json','index.js',...(name==='yauzl'?['fd-slicer.js','crc32.js']:[])]){
      assert(files.has('resources/app/node_modules/'+name+'/'+file));
      assert.deepEqual(await fs.readFile(path.join(source,file)),await fs.readFile(path.join(target,file)));
    }
  }
  await assert.rejects(fs.stat(path.join(app,'node_modules','electron')),{code:'ENOENT'});
  assert.equal(typeof packaged('yauzl').fromFdPromise,'function');
  assert.equal(typeof packaged('yauzl').ZipFile.prototype.eachEntry,'function');
  await writeNotices(app,dir);
  const licenses=await fs.readFile(path.join(dir,noticeName),'utf8');
  assert.match(licenses,/yauzl@3\.4\.0\nLicense: MIT/);
  assert.match(licenses,/pend@1\.2\.0\nLicense: MIT/);
});
