'use strict';
// Local Windows-only Playtest. No Git, installer, uploads, downloads or app launch.
// node scripts/package-playtest.cjs 15 [--check | --verify]
const fs=require('node:fs/promises'),native=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto'),{execFileSync}=require('node:child_process');
const {openPromise}=require('yauzl');
const {packagedDocs,packagedTests,verifyLibraryInventory}=require('./package-win.cjs');
const {verifyPayloadPrivacy,verifySourcePrivacy}=require('./payload-privacy.cjs');
const {verifyWindowsPayload,wintunX64Hash}=require('./verify-windows-payload.cjs');
const {integrityComponentNames}=require('../src/install-integrity.cjs');
const pkg=require('../package.json'),lock=require('../package-lock.json');
const root=path.resolve(__dirname,'..'),out=path.join(root,'out'),tools=path.join(out,'build-tools');
const seven=path.join(tools,'7zip/full/7z.exe'),runtimeName='electron-v'+pkg.devDependencies.electron+'-win32-x64.zip';
const runtime=path.join(tools,runtimeName),app='resources/app/';
// Reviewed production package files, including native prebuilds, x64 only.
// Review the actual paths and bytes again when upgrading dependencies.
const dependencyDigest='e76f1f8351f7dba1f59c91fe0b7fa48d0f237ff6dc5307d1a3cbb0c3c656f4c9';
const sha=data=>createHash('sha256').update(data).digest('hex');
function check(value,message){if(!value)throw Error(message);}
function buildName(number){
  check(/^[1-9]\d{0,4}$/.test(number),'Provide a numeric Playtest number (1..99999).');
  return 'LINK-Playtest-Windows-x64-'+number.padStart(2,'0');
}
async function digest(stream){
  const hash=createHash('sha256');
  for await(const block of stream)hash.update(block);
  return hash.digest('hex');
}
const hashFile=file=>digest(native.createReadStream(file));
async function normal(file,isDir=false){
  const stat=await fs.lstat(file);
  check(isDir?stat.isDirectory():stat.isFile()&&stat.nlink===1,'Refusing redirected, linked or unexpected input.');
}
async function walk(dir,base='',include=()=>true){
  await normal(dir,true);
  const names=[];
  for(const entry of await fs.readdir(dir,{withFileTypes:true})){
    const name=base+entry.name,file=path.join(dir,entry.name);
    if(!include(name))continue;
    if(entry.isDirectory())names.push(...await walk(file,name+'/',include));
    else {await normal(file);names.push(name);}
  }
  return names;
}
function sameNames(actual,expected){
  check(actual.length===expected.size&&actual.every(name=>expected.has(name))&&new Set(actual).size===actual.length,
    'File list differs from the Playtest allowlist. Check inputs manually before packaging.');
}
async function dependencies(){
  const files=new Map();
  await normal(path.join(root,'node_modules'),true);
  for(const [name,info] of Object.entries(lock.packages)){
    if(!name||info.dev)continue;
    check(/^node_modules\/(?:@[\w.-]+\/)?[\w.-]+$/.test(name)&&!name.endsWith('/..'),'Review changed dependency layout.');
    const dir=path.join(root,name);
    await normal(path.dirname(dir),true);
    const entries=await walk(dir,'',file=>!file.split('/').includes('node_modules')&&
      (!file.includes('/prebuilds/')&&!file.startsWith('prebuilds/')||(/(?:^|\/)prebuilds\/win32-x64(?:\/|$)/.test(file)&&!file.endsWith('.bare'))));
    for(const file of entries)files.set(name+'/'+file,await hashFile(path.join(dir,file)));
  }
  check(sha([...files.keys()].sort().map(f=>f+' '+files.get(f)).join('\n'))===dependencyDigest,
    'Installed x64 dependencies differ from the reviewed set. Verify locked packages.');
  return files;
}
async function sourceFiles(){
  const names=Object.entries(require('./playtest-allowlist.json')).flatMap(([dir,files])=>files.map(f=>dir+'/'+f));
  sameNames([...await walk(path.join(root,'src'),'src/'),...await walk(path.join(root,'licenses'),'licenses/')],new Set(names));
  const sources=new Map();
  for(const name of names){
    if(name.startsWith('src/'))sources.set(app+name,name);
    else if(!['licenses/Electron-LICENSE.txt','licenses/LICENSES.chromium.html'].includes(name))sources.set(name,name);
  }
  for(const file of packagedDocs)sources.set(file==='LICENSE'?'CRAFTCODE-LINK-LICENSE.txt':file,file);
  for(const file of packagedTests)sources.set(app+'tests/'+file,'tests/'+file);
  sources.set('CHECK-PROCESSES.ps1','tests/windows-processes.ps1');
  sources.set('CHECK-GAME-LAN.ps1','tests/windows-game-lan.ps1');
  sources.set(app+'bin/Wintun-LICENSE.txt','native/game-lan/vendor/LICENSE.txt');
  const inputs=[...sources.values(),'package.json'].map(f=>path.join(root,f));
  for(const file of inputs)await normal(file);
  await verifySourcePrivacy(inputs);
  for(const [target,source] of sources){
    const bytes=await fs.readFile(path.join(root,source));
    checkWindowsPath(bytes);
    if(/\.(?:cmd|ps1|cjs|js|mjs|css|html|json|md|txt|vtt)$/i.test(source)){
      const text=bytes.toString('utf8');
      check(!/(?:link-game(?:-request)?:\/\/[a-f0-9]{64}\/|\bCCF1:[A-Za-z0-9_-]{70,}|"root"\s*:\s*"[0-9a-f]{64}"|https?:\/\/[A-Za-z0-9_.%-]{1,80}:[A-Za-z0-9_.%+-]{6,}@)/i.test(text),
        'Personal invitation, contact card or URL credentials detected.');
    }
    sources.set(target,sha(bytes));
  }
  for(const [file,hash] of await dependencies())sources.set(app+file,hash);
  const metadata={...pkg,linkPlaytest:true,productName:'CRAFTCODE LINK Playtest'};
  delete metadata.devDependencies;delete metadata.scripts;
  sameNames(Object.keys(metadata),new Set(['name','productName','version','description','main','author','license','dependencies','engines','linkPlaytest']));
  check(metadata.author==='CRAFTCODE'&&metadata.main==='src/entry.cjs','Unexpected package attribution or entry point.');
  const contents=JSON.stringify(metadata,null,2)+'\n';
  checkWindowsPath(Buffer.from(contents));
  sources.set(app+'package.json',sha(contents));
  return sources;
}
async function zipFiles(file,visit){
  const zip=await openPromise(file,{autoClose:false,strictFileNames:true});
  try{
    for await(const entry of zip.eachEntry()){
      check(!entry.isEncrypted()&&((entry.externalFileAttributes>>>16)&0xf000)!==0xa000,'Unexpected encrypted or redirected entry.');
      await visit(entry,async()=>digest(await zip.openReadStreamPromise(entry)));
    }
  }finally{zip.close();}
}
async function inventory(){
  await normal(out,true);await normal(tools,true);
  for(const dir of ['go','go/bin','7zip','7zip/full'])await normal(path.join(tools,dir),true);
  for(const file of [runtime,seven,path.join(tools,'7zip/full/7z.dll'),path.join(tools,'go/bin/go.exe'),path.join(root,'native/game-lan/vendor/amd64/wintun.dll'),
    path.join(root,'node_modules/node-api-headers/include/node_api.h')])await normal(file);
  const expected=require('electron/checksums.json')[runtimeName];
  check(await hashFile(runtime)===expected,'Pinned Electron ZIP mismatch.');
  const files=await sourceFiles();
  await zipFiles(runtime,async(entry,hash)=>{
    if(!entry.fileName.endsWith('/')&&entry.fileName!=='electron.exe')files.set(entry.fileName,await hash());
  });
  for(const name of [...integrityComponentNames.filter(f=>f.startsWith(app+'bin/')),'CRAFTCODE-LINK.exe',
    'BUILD-INFO.json','THIRD-PARTY-NPM.txt',app+'bin/Peer-TURN-LICENSES.txt',app+'bin/link-pad-care.exe'])files.set(name,null);
  // WireGuard's signed release includes its own CodeView build path.
  // Pin every byte like the Electron runtime, never exempt a path pattern.
  const vendorHash=await hashFile(path.join(root,'native/game-lan/vendor/amd64/wintun.dll'));
  check(vendorHash===wintunX64Hash,'Pinned Wintun dependency mismatch.');
  files.set(app+'bin/wintun.dll',vendorHash);
  await verifyLibraryInventory(root);
  return files;
}
function checkWindowsPath(bytes){
  // An embedded UTF-16 string can also begin at an odd byte offset.
  for(const [encoding,offset] of [['latin1',0],['utf16le',0],['utf16le',1]]){
    for(let i=offset;i<bytes.length;i+=1024*1024){
      check(!/[a-z]:[\\/]+users[\\/]+[^\\/\s]+/i.test(bytes.toString(encoding,i,i+1024*1024+64)),
        'Personal Windows path detected. Rebuild with clean inputs.');
    }
  }
}
async function verifyFolder(directory,expected){
  await verifyPayloadPrivacy(directory);
  sameNames(await walk(directory),expected);
  await verifyWindowsPayload(directory,'x64');
  require('./build-play.cjs').verifyPlayHelper(await fs.readFile(path.join(directory,app,'bin/link-play.exe')));
  const files=new Map();
  for(const [name,pin] of expected){
    const file=path.join(directory,name),hash=await hashFile(file);
    check(pin===null||hash===pin,'Playtest contents differ from the reviewed inputs.');
    if(pin===null)checkWindowsPath(await fs.readFile(file));
    files.set(name,{hash,bytes:(await fs.stat(file)).size});
  }
  return files;
}
async function verifyEntries(name,files,read){
  const remaining=new Map([...files].map(([file,entry])=>[name+'/'+file,entry]));
  await read(async(entry,hash)=>{
    const match=remaining.get(entry.fileName);
    check(match&&entry.uncompressedSize===match.bytes&&await hash()===match.hash,'Unexpected or damaged Playtest ZIP entry.');
    remaining.delete(entry.fileName);
  });
  check(!remaining.size,'Incomplete Playtest ZIP.');
}
const verifyZip=(file,name,files)=>verifyEntries(name,files,visit=>zipFiles(file,visit));
async function main([number,mode,...extra]){
  const name=buildName(number),directory=path.join(out,name),zip=directory+'.zip',sum=zip+'.sha256';
  check(process.platform==='win32'&&[undefined,'--check','--verify'].includes(mode)&&!extra.length,
    'Usage on Windows: node scripts/package-playtest.cjs 15 [--check | --verify]');
  if(mode!=='--verify')for(const file of [directory,zip,sum])check(!native.existsSync(file),'Output already exists. Choose a new number.');
  const expected=await inventory();
  console.log(name+' | '+expected.size+' allowed files | Electron ZIP, x64 dependencies and source inventory checked.');
  if(mode==='--check')return;
  if(mode!=='--verify'){
    const env={...process.env,GOCACHE:path.join(tools,'gocache'),GOTOOLCHAIN:'local',GOPROXY:'off',GOENV:'off',GOWORK:'off'};
    for(const key of Object.keys(env))if(/^(?:path|node_options|node_path|goFlags|electron_run_as_node)$/i.test(key))delete env[key];
    env.PATH=path.join(tools,'go/bin')+path.delimiter+process.env.PATH;
    execFileSync(process.execPath,['scripts/package-win.cjs','--isolated-playtest','--runtime-zip',runtime,'--arch','x64','--output',directory],
      {cwd:root,env,windowsHide:true,stdio:'inherit'});
  }
  const files=await verifyFolder(directory,expected);
  if(mode!=='--verify'){
    const work=await fs.mkdtemp(path.join(out,'.playtest-')),list=path.join(work,'files.txt'),pending=path.join(work,'build.zip');
    try{
      await fs.writeFile(list,[...files.keys()].sort().map(file=>name+'/'+file).join('\n')+'\n',{flag:'wx'});
      execFileSync(seven,['a','-tzip','-mx=5','-scsUTF-8','-sse','-spd',pending,'@'+list],{cwd:out,stdio:'inherit',windowsHide:true});
      await verifyZip(pending,name,files);
      await fs.copyFile(pending,zip,native.constants.COPYFILE_EXCL);
    }finally{
      for(const file of [list,pending])await fs.rm(file,{force:true});
      await fs.rmdir(work);
    }
  }
  await normal(zip);
  await verifyZip(zip,name,files);
  const line=await hashFile(zip)+'  '+path.basename(zip)+'\n';
  if(mode!=='--verify')await fs.writeFile(sum,line,{flag:'wx'});
  await normal(sum);
  check(await fs.readFile(sum,'utf8')===line,'Playtest checksum mismatch.');
  console.log('Verified all '+files.size+' files and SHA-256. Share only the local ZIP and its checksum.\n'+line.trim());
}
module.exports={buildName,inventory,verifyFolder,sameNames,verifyEntries,sourceFiles,checkWindowsPath};
if(require.main===module)main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
