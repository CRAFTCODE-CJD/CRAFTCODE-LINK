'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {version}=require('../package.json');
const {auditWindowsImage}=require('../scripts/verify-windows-payload.cjs');

// Synthetic PE, no executable code. Do not write to the real install or bin.
async function fixture({name='link-play.exe',manifest=null,branded=false,release=version,original=name}={}){
  const {NtExecutable,NtExecutableResource,Resource}=await import('resedit');
  const exe=NtExecutable.createEmpty(false,false),resources=NtExecutableResource.from(exe);
  if(manifest)resources.entries.push({type:24,id:1,lang:1033,codepage:0,bin:manifest});
  if(branded){
    const info=Resource.VersionInfo.create(1033,{fileType:1},[{lang:1033,codepage:1200,
      values:{CompanyName:'CRAFTCODE',ProductName:'CRAFTCODE LINK',OriginalFilename:original}}]);
    info.setProductVersion(release,1033);info.setFileVersion(release,1033);
    info.outputToResourceEntries(resources.entries);
  }
  if(resources.entries.length)resources.outputResource(exe);
  if(name==='link-play.exe')exe.setExtraData(Buffer.from('path\tcraftcode.link/play\nmod\tcraftcode.link/play\t'));
  return Buffer.from(exe.generate());
}

test('packaging distinguishes unbranded Go helpers and rejects swapped, stale or elevated images',async()=>{
  const name='link-play.exe',check=async options=>auditWindowsImage(await fixture(options),name,'x64');
  assert.deepEqual(await check(),{name,version:false,manifest:false});
  assert.equal((await check({branded:true})).version,true);
  await assert.rejects(check({branded:true,release:'9.9.9'}),/fixed version/);
  await assert.rejects(check({branded:true,original:'link-game.exe'}),/version strings/);
  await assert.rejects(auditWindowsImage(await fixture(),'link-route-watch.exe','x64'),/Go module/);
  await assert.rejects(auditWindowsImage(await fixture(),'link-wgc.node','x64'),/PE type/);
  await assert.rejects(auditWindowsImage(Buffer.from('malformed'),name,'x64'),/invalid PE/);
  for(const level of ['level="requireAdministrator" uiAccess="false"','level="asInvoker" uiAccess="true"']){
    const manifest=new TextEncoder().encode('<assembly><requestedExecutionLevel '+level+'/></assembly>').buffer;
    await assert.rejects(check({manifest}),/execution manifest/);
  }
});

test('both vendored Wintun images match the package architecture, version and asInvoker manifest',async()=>{
  for(const [cpu,arch] of [['amd64','x64'],['arm64','arm64']]){
    const name='wintun.dll',bytes=await fs.readFile(path.join(__dirname,'../native/game-lan/vendor',cpu,name));
    assert.deepEqual(await auditWindowsImage(bytes,name,arch),{name,manifest:true,version:true});
    await assert.rejects(auditWindowsImage(bytes,name,arch==='arm64'?'x64':'arm64'),/architecture/);
  }
});

if(process.env.LINK_QA_WINDOWS_PE==='1')test('local Windows build inputs match the reviewed manifest and helper policy',async t=>{
  const {NtExecutable,NtExecutableResource}=await import('resedit');
  const root=path.resolve(__dirname,'..'),name='CRAFTCODE-LINK.exe';
  const bytes=await fs.readFile(path.join(root,'node_modules/electron/dist/electron.exe'));
  const exe=NtExecutable.from(bytes,{ignoreCert:true});
  const rows=NtExecutableResource.from(exe).entries.filter(e=>e.type===24);
  assert.equal(rows.length,1);assert.equal(rows[0].id,1);
  const manifest=rows[0].bin;
  assert.match(Buffer.from(manifest).toString('utf8'),/<requestedExecutionLevel level="asInvoker" uiAccess="false"\/>/);
  const stub=await fixture({name,branded:true,manifest});
  assert.deepEqual(await auditWindowsImage(stub,name,'x64'),{name,version:true,manifest:true});
  await assert.rejects(auditWindowsImage(await fixture({name,branded:true}),name,'x64'),/execution manifest/);
  const bin=path.join(root,'bin');
  const files=(await fs.readdir(bin)).filter(file=>/^link-[\w-]+\.(exe|node)$/.test(file));
  assert(files.includes('link-play.exe')&&files.includes('link-wgc.node'));
  for(const file of files){
    const row=await auditWindowsImage(await fs.readFile(path.join(bin,file)),file,'x64');
    t.diagnostic(JSON.stringify(row));
  }
});
