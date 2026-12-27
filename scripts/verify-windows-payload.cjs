'use strict';

const path=require('node:path');
const fs=require('node:fs/promises');
const {createHash}=require('node:crypto');
const {version,devDependencies}=require('../package.json');
const {verifyInstalledVersion,integrityComponentNames}=require('../src/install-integrity.cjs');

const mainImage='CRAFTCODE-LINK.exe';
const helpers=integrityComponentNames.filter(f=>/^resources\/app\/bin\/[^/]+\.(exe|node|dll)$/.test(f));
const goModules=new Map([
  ['link-audio.exe','craftcode.link/loopback'],['link-game.exe','craftcode.link/game-lan'],
  ['link-play.exe','craftcode.link/play'],['link-peer-turn.exe','craftcode-link/peer-turn'],
  ['link-route-watch.exe','craftcode.link/route-watch'],['link-pad-care.exe','craftcode.link/play/cmd/link-pad-care']
]);
const sha256=data=>createHash('sha256').update(data).digest('hex');
// Exact reviewed UTF-8 RT_MANIFEST bytes in pinned Electron 45.2.3 and
// Wintun 0.14.1. Both specify asInvoker, uiAccess=false. Review new
// resources explicitly instead of guessing XML semantics from substrings.
const electronManifest='2545f65ac7e70afeeb7850081070f14be63a078172236e206237dce3f3574d65';
const simpleManifest='4bb79dcea0a901f7d9eac5aa05728ae92acb42e0cb22e5dd14134f4421a3d8df';
// Match the DLL pinned at load time by native/game-lan/main_windows.go.
const wintun={x64:'e5da8447dc2c320edc0fc52fa01885c103de8c118481f683643cacc3220dafce',
  arm64:'f7ba89005544be9d85231a9e0d5f23b2d15b3311667e2dad0debd344918a3f80'};

// Build-time consistency checks, not Authenticode validation. Never execute,
// load as a native module, or edit the supplied image. Do not log its strings.
async function auditWindowsImage(bytes,name,arch){
  const app=name===mainImage,driver=name==='wintun.dll',addon=name==='link-wgc.node',moduleName=goModules.get(name);
  if(!(app||driver||addon||moduleName)||!['x64','arm64'].includes(arch))throw Error('Unknown Windows image or architecture.');
  const fail=reason=>{throw Error(name+': '+reason);};
  const {NtExecutable,NtExecutableResource,Resource}=await import('resedit');
  let exe,entries,versions;
  try{
    exe=NtExecutable.from(bytes,{ignoreCert:true});
    entries=NtExecutableResource.from(exe).entries;
    versions=Resource.VersionInfo.fromEntries(entries);
  }catch{fail('invalid PE or resources');}
  const {fileHeader:h,optionalHeader:opt}=exe.newHeader,dll=driver||addon;
  if(exe.is32bit()||h.machine!==(arch==='x64'?0x8664:0xaa64))fail('wrong architecture');
  if(!(h.characteristics&2)||!!(h.characteristics&0x2000)!==dll||
     opt.subsystem!==(name==='link-audio.exe'?3:2))fail('wrong PE type or subsystem');
  // Detect accidental swaps between otherwise unbranded Go companions.
  const mod=name==='link-pad-care.exe'?'craftcode.link/play':moduleName;
  if(moduleName&&!bytes.includes('path\t'+moduleName+'\nmod\t'+mod+'\t'))fail('wrong Go module');
  if(addon&&!bytes.includes('napi_register_module_v1'))fail('missing Node-API entry');
  const manifests=entries.filter(e=>e.type===24);
  if(app||driver||manifests.length){
    if(manifests.length!==1||manifests[0].id!==(dll?2:1)||
       sha256(Buffer.from(manifests[0].bin))!==(app?electronManifest:simpleManifest))
      fail('missing or unreviewed execution manifest');
  }
  if(app||driver||versions.length){
    const expected=driver?'0.14.1':version;
    const [major,minor,patch]=expected.split('.').map(Number);
    const same=v=>v===expected||v===expected+'.0';
    const fixed=versions[0]?.fixedInfo;
    if(versions.length!==1||fixed.fileType!==(dll?2:1)||
       [fixed.productVersionMS,fixed.fileVersionMS].some(n=>n!==major*65536+minor)||
       [fixed.productVersionLS,fixed.fileVersionLS].some(n=>n!==patch*65536))fail('wrong fixed version');
    const info=versions[0],langs=info.getAllLanguagesForStringValues();
    if(!langs.length||langs.some(lang=>{
      const value=info.getStringValues(lang);
      return !same(value.ProductVersion)||!same(value.FileVersion)||value.OriginalFilename!==name||
        value.ProductName!==(driver?'Wintun Driver':'CRAFTCODE LINK')||
        value.CompanyName!==(driver?'WireGuard LLC':'CRAFTCODE');
    }))fail('wrong version strings');
  }
  if(driver&&sha256(bytes)!==wintun[arch])fail('unrecognized Wintun build');
  return {name,version:versions.length>0,manifest:manifests.length>0};
}

async function auditWindowsImages(root,arch){
  const bin=await fs.readdir(path.join(root,'resources/app/bin'));
  const expected=[...helpers];
  if(arch==='x64'&&JSON.parse(await fs.readFile(path.join(root,'resources/app/package.json'),'utf8')).linkPlaytest===true){
    const care='resources/app/bin/link-pad-care.exe';
    const bytes=await fs.readFile(path.join(root,care));
    const host=await fs.readFile(path.join(root,'resources/app/bin/link-play.exe'));
    if(!host.includes(sha256(bytes))||!bytes.includes('CraftcodeLinkPlaytestPad'))throw Error('Controller service does not match Playtest.');
    expected.push(care);
  }
  if(bin.some(f=>/\.manifest$/i.test(f)||/\.(exe|node|dll)$/i.test(f)&&!expected.includes('resources/app/bin/'+f))||
     (await fs.readdir(root)).some(f=>f.toLowerCase()===mainImage.toLowerCase()+'.manifest'))
    throw Error('Unexpected Windows companion or external manifest.');
  const audit=[];
  for(const file of [mainImage,...expected]){
    audit.push(await auditWindowsImage(await fs.readFile(path.join(root,file)),path.basename(file),arch));
  }
  for(const key of ['version','manifest']){
    const missing=audit.filter(row=>!row[key]).map(row=>row.name);
    if(missing.length)console.warn('No embedded '+key+' resource: '+missing.join(', '));
  }
}

async function verifyWindowsPayload(root,arch){
  if(!root||!path.isAbsolute(root)||!['x64','arm64'].includes(arch))throw Error('Provide the absolute Windows payload directory and architecture.');
  const result=await verifyInstalledVersion({installed:true,root,version,platform:'win32',arch,electron:devDependencies.electron});
  if(result.status!=='ok')throw Error('Application version files are inconsistent: '+result.issues.join(', '));
  await auditWindowsImages(root,arch);
}
module.exports={verifyWindowsPayload,auditWindowsImage,wintunX64Hash:wintun.x64};
async function main(){
  await verifyWindowsPayload(...process.argv.slice(2));
  console.log('Verified the critical application version files.');
}
if(require.main===module)main().catch(error=>{console.error(error.message);process.exitCode=1;});
