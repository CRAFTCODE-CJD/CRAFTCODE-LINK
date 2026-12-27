'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {buildName,sameNames,verifyEntries,sourceFiles,checkWindowsPath}=require('../scripts/package-playtest.cjs');

test('a playtest number cannot redirect the local build or masquerade as a release',()=>{
  assert.equal(buildName('1'),'LINK-Playtest-Windows-x64-01');
  assert.equal(buildName('15'),'LINK-Playtest-Windows-x64-15');
  for(const name of ['0','00','01','../test','1/../2','@list','15.zip','-1','1\n','',undefined])assert.throws(()=>buildName(name));
});

test('only approved files are eligible, even if an extra file looks harmless',()=>{
  const expected=new Map([['index.html',null],['logo.png',null]]);
  sameNames(['logo.png','index.html'],expected);
  for(const files of [['index.html','index.html'],['index.html'],['logo.png','index.html','extra.jpg'],['index.html','logo.PNG']]){
    assert.throws(()=>sameNames(files,expected),/allowlist/);
  }
});

test('local source plan pins the trial profile marker and excludes release tooling',async()=>{
  const files=await sourceFiles();
  const metadata={...require('../package.json'),linkPlaytest:true,productName:'CRAFTCODE LINK Playtest'};
  delete metadata.devDependencies;delete metadata.scripts;
  assert.equal(files.get('resources/app/package.json'),createHash('sha256').update(JSON.stringify(metadata,null,2)+'\n').digest('hex'));
  for(const name of ['main.cjs','main-window.cjs','tray.cjs','release-update.cjs','update-service.cjs',
    'diagnostic-reports/contract.cjs','diagnostic-reports/manager.cjs','diagnostic-reports/reports.cjs',
    'renderer/app.mjs','renderer/diagnostic-recorder.mjs','renderer/help-content.mjs','renderer/l10n/en.json'])
    assert(files.has('resources/app/src/'+name),name);
  assert.equal(files.has('resources/app/node_modules/yauzl/index.js'),true);
  assert.equal(files.has('resources/app/node_modules/electron/package.json'),false);
  assert.equal([...files.keys()].some(n=>/^(?:SOURCE|installer|out|scripts|\.git)\//.test(n)),false);
});

test('diagnostic messages never include a detected Windows profile path',()=>{
  checkWindowsPath(Buffer.from('resources/app/src/main.cjs'));
  for(const encoding of ['utf8','utf16le'])for(const separator of ['\\','/','\\\\']){
    const name=['D:','Users','sample','file.txt'].join(separator);
    assert.throws(()=>checkWindowsPath(Buffer.from(name,encoding)),err=>/Personal Windows path/.test(err.message)&&!err.message.includes('sample'));
    const split=Buffer.concat([Buffer.alloc(1024*1024-5),Buffer.from(name,encoding)]);
    assert.throws(()=>checkWindowsPath(split),/Personal Windows path/);
  }
});

test('proof requires every archive byte and a unique exact path under one folder',async()=>{
  const files=new Map([['a',{bytes:2,hash:'abc'}],['sub/b',{bytes:4,hash:'def'}]]);
  const read=entries=>verifyEntries('copy',files,async visit=>{
    for(const [fileName,uncompressedSize,hash] of entries)await visit({fileName,uncompressedSize},async()=>hash);
  });
  const a=['copy/a',2,'abc'],b=['copy/sub/b',4,'def'];
  await read([b,a]);
  for(const entries of [[a],[a,b,b],[a,b,['copy/extra',1,'x']],[a,['copy/sub/b',4,'bad']],
    [a,['copy/sub/b',5,'def']],[a,['copy/../sub/b',4,'def']],[a,['other/sub/b',4,'def']]]){
    await assert.rejects(read(entries),/Playtest ZIP/);
  }
});

test('playtest requires the pinned optional x64 backend and excludes installers, SDKs and lab builds',()=>{
  const {verifyPlayHelper}=require('../scripts/build-play.cjs');
  const parts=['ViGEmBus.sys','Nefarius','virtualXbox','xbox-check','xbox-untrusted','xbox-ready','ready xbox','xinput1_4.dll',
    'VIIPER_API_REQUIRE_LOCALHOST_AUTH=true',
    'f5ef497871cfd6ceee7819964a6759a73eb7c7de2b4ce6ac471974d5b2b96f81',
    'abd4fc43dce40e027e4acc884cbfe92433e026206f6565c5ee5284a39441169a',
    'b93a5fc3c23d56f9b49634742374e32f269e53f764caa2d5fcb43e3259f7eced',
    'b6d6fa5ca8334368fc366a3e78552efb74eef657061371b2de407aa158b0a11c'];
  const image=Buffer.from(parts.join('\0'));
  verifyPlayHelper(image);
  assert.throws(()=>verifyPlayHelper(image,'arm64'),/reviewed Windows build/);
  verifyPlayHelper(Buffer.from('LINK receiver'),'arm64');
  for(const part of parts)assert.throws(()=>verifyPlayHelper(Buffer.from(parts.filter(p=>p!==part).join('\0'))),/reviewed Windows build/);
  for(const marker of ['link_xinput_lab','XUSB','CRAFTCODE.LINK.Pad.v1','ViGEmClient.dll','ViGEmBusSetup','HIDMaestro.dll'])
    for(const encoding of ['utf8','utf16le']){
      const bad=Buffer.from(marker,encoding);
      assert.throws(()=>verifyPlayHelper(Buffer.concat([image,bad])),/Unexpected controller/);
      assert.throws(()=>verifyPlayHelper(bad,'arm64'),/Unexpected controller/);
    }
});
