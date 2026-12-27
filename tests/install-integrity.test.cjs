'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {buildIntegrityManifest,verifyInstalledVersion,integrityComponentNames}=require('../src/install-integrity.cjs');

async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'link-version-fixture-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const runtime={installed:true,root,version:'1.2.3',platform:'win32',arch:'x64',electron:'45.2.3'};
  const pkg={name:'craftcode-link',main:'src/entry.cjs',version:runtime.version};
  for(const name of integrityComponentNames){
    const file=path.join(root,name);
    await fs.mkdir(path.dirname(file),{recursive:true});
    await fs.writeFile(file,name==='resources/app/package.json'?JSON.stringify(pkg):'synthetic component '+name);
  }
  const metadata={application:'CRAFTCODE LINK',version:runtime.version,platform:runtime.platform,arch:runtime.arch,electron:runtime.electron,
    integrity:await buildIntegrityManifest(root)};
  const write=()=>fs.writeFile(path.join(root,'BUILD-INFO.json'),JSON.stringify(metadata));
  await write();
  return {root,runtime,pkg,metadata,write,verify:()=>verifyInstalledVersion(runtime)};
}

test('a complete version inventory verifies fixed packaged components only',async t=>{
  const f=await fixture(t);
  await fs.writeFile(path.join(f.root,'unrelated-private-note.txt'),'not examined');
  assert.deepEqual(await f.verify(),{status:'ok',issues:[]});
  assert.deepEqual(await verifyInstalledVersion({installed:false}),{status:'not-packaged',issues:[]});
});

test('stale BUILD-INFO, package metadata and runtime all report fixed issue codes',async t=>{
  const f=await fixture(t);
  f.metadata.version='1.2.2';f.metadata.electron='45.2.2';
  await f.write();
  f.pkg.version='1.2.1';
  await fs.writeFile(path.join(f.root,'resources/app/package.json'),JSON.stringify(f.pkg));
  const result=await f.verify();
  assert.equal(result.status,'mismatch');
  assert.deepEqual(new Set(result.issues),new Set(['build-version','build-runtime','package-version','package-metadata']));
  assert(!JSON.stringify(result).includes(f.root));
  assert(!JSON.stringify(result).includes('1.2.2'));
});

test('same-sized stale executable and damaged or missing native helpers are not accepted',async t=>{
  const f=await fixture(t);
  const exe=path.join(f.root,'CRAFTCODE-LINK.exe'),bin=path.join(f.root,'resources/app/bin');
  const before=await fs.readFile(exe);before[0]^=1;await fs.writeFile(exe,before);
  await fs.writeFile(path.join(bin,'link-peer-turn.exe'),'truncated');
  await fs.unlink(path.join(bin,'link-audio.exe'));
  await fs.unlink(path.join(bin,'link-route-watch.exe'));
  assert.deepEqual(await f.verify(),{status:'mismatch',issues:['app-executable','media-helper','audio-helper','route-helper']});
});

test('untrusted inventory paths and unbounded expected lengths are never read',async t=>{
  const f=await fixture(t);
  delete f.metadata.integrity.files['CRAFTCODE-LINK.exe'];
  f.metadata.integrity.files['../private-note.txt']={bytes:1,sha256:'0'.repeat(64)};
  await f.write();
  assert.deepEqual(await f.verify(),{status:'mismatch',issues:['catalog-invalid']});
  delete f.metadata.integrity.files['../private-note.txt'];
  f.metadata.integrity.files['CRAFTCODE-LINK.exe']={bytes:Number.MAX_SAFE_INTEGER,sha256:'0'.repeat(64)};
  await f.write();
  assert.deepEqual(await f.verify(),{status:'mismatch',issues:['catalog-invalid']});
});

test('missing and oversized build metadata report mismatch without exposing content',async t=>{
  const f=await fixture(t);
  const p=path.join(f.root,'BUILD-INFO.json');await fs.unlink(p);
  assert.deepEqual(await f.verify(),{status:'mismatch',issues:['build-info']});
  await fs.writeFile(p,Buffer.alloc(64*1024+1));
  assert.deepEqual(await f.verify(),{status:'mismatch',issues:['build-info']});
  assert.deepEqual(await verifyInstalledVersion({...f.runtime,root:path.join(f.root,'missing')}),{status:'unavailable',issues:['read-failed']});
});

test('linked component directory cannot masquerade as an installed helper',async t=>{
  const f=await fixture(t);
  const bin=path.join(f.root,'resources/app/bin'),original=path.join(f.root,'detached-fixture');
  await fs.rename(bin,original);
  await fs.symlink(original,bin,process.platform==='win32'?'junction':'dir');
  assert.deepEqual(await f.verify(),{status:'mismatch',issues:['media-helper','play-helper','audio-helper','lan-helper','lan-driver','route-helper']});
});

test('mixed library builds report missing renderer, changed importer and missing ZIP dependency',async t=>{
  const f=await fixture(t);
  for(const file of ['src/renderer/library.css','src/renderer/library-panel.mjs','src/library/import.cjs','node_modules/yauzl/index.js','node_modules/pend/index.js']){
    const name=path.join(f.root,'resources','app',file),before=await fs.readFile(name);
    await fs.unlink(name);
    assert.deepEqual(await f.verify(),{status:'mismatch',issues:['application-source']});
    await fs.writeFile(name,before);
  }
  assert.deepEqual(await f.verify(),{status:'ok',issues:[]});
});

test('play permissions, helper and receiver modules are mandatory in the installed payload',()=>{
  for(const name of ['bin/link-play.exe','bin/link-wgc.node','src/game-capture.cjs','src/renderer/game-capture.mjs','src/play/device.cjs','src/play/session.cjs','src/play/ipc.cjs','src/play/protocol.cjs',
     'src/play/adapter-control.cjs','src/play/adapter-setup.cjs','src/renderer/play-adapter.mjs','src/renderer/play-adapter.css','src/renderer/play-controller-test.mjs',
     'src/play/xbox.cjs','src/renderer/play-xbox.mjs','src/renderer/play-overlay.mjs','src/renderer/play-overlay.css',
     'src/assistance/consent.cjs','src/assistance/document.cjs','src/assistance/room.cjs','src/assistance/channel.cjs','src/assistance/contact.cjs',
     'src/assistance/controller.cjs','src/assistance/window.cjs','src/assistance/board-preload.cjs','src/assistance/board.html',
     'src/assistance/board.css','src/assistance/board.js','src/renderer/help-board.mjs',
     'src/renderer/chat-view.mjs','src/renderer/conversation-search.mjs','src/renderer/transfer-center.mjs',
     'src/files/storage.cjs','src/files/offer-check.cjs','src/game/files.cjs','src/files/file-wire.cjs','src/direct/personal-attachments.cjs',
     'src/files/chat-bandwidth.cjs',
     'src/play/ownership.cjs','src/play/pairs.cjs','src/direct/play-pairs.cjs','src/direct/room-people.cjs','src/renderer/play-direct.mjs',
     'src/renderer/play-ownership.mjs','src/renderer/play-seats.mjs','src/renderer/screen-subscriptions.mjs',
     'src/window-sources.cjs','src/renderer/play-input.mjs','src/renderer/play-controller.mjs','src/renderer/play-wire.mjs','src/renderer/play-panel.mjs',
     'src/renderer/game-latency.mjs','src/renderer/game-path.mjs','src/renderer/link-quality.mjs','src/renderer/stream-codec.mjs','src/renderer/video-stats.mjs']){
    assert.ok(integrityComponentNames.includes('resources/app/'+name),name);
  }
});
