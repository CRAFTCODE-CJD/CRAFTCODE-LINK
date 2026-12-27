'use strict';
// node tests/maintenance-windows.cjs PREVIOUS-Setup.exe CURRENT-Setup.exe
// Trusted local releases only. Verify against adjacent release checksums before
// executing their actual care.exe. Neither NSIS nor the application is launched.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createHash,randomUUID}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const assert=require('node:assert/strict');
const seven=path.resolve(__dirname,'../out/build-tools/7zip/full/7z.exe');
const buffer=Buffer.alloc(1024**2);
function hash(file){
  const h=createHash('sha256'),fd=fs.openSync(file,'r');
  try{
    for(let n;(n=fs.readSync(fd,buffer))>0;)h.update(buffer.subarray(0,n));
    return h.digest('hex');
  }finally{fs.closeSync(fd);}
}
function release(file){
  const setup=fs.realpathSync(file),name=path.basename(setup);
  const match=/^CRAFTCODE-LINK-(\d+\.\d+\.\d+)-Setup-x64\.exe$/.exec(name);
  assert(match,'expected Windows x64 release installer filename');
  const sums=fs.existsSync(setup+'.sha256')?setup+'.sha256':setup.replace(/-Setup-x64\.exe$/,'-SHA256SUMS.txt');
  const lines=fs.readFileSync(sums,'utf8').trim().split(/\r?\n/);
  const candidates=lines.map(line=>/^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line)).filter(m=>m&&m[2]===name);
  assert.equal(candidates.length,1,'expected one checksum for '+name);
  assert.equal(hash(setup),candidates[0][1].toLowerCase(),'checksum for '+name);
  return {setup,version:match[1]};
}
function inventory(dir){
  const names=new Map();
  for(const name of fs.readdirSync(dir,{recursive:true})){
    const file=path.join(dir,name),s=fs.lstatSync(file);
    assert(!s.isSymbolicLink(),'unexpected link in installer');
    if(s.isFile())names.set(name,hash(file));
    else assert(s.isDirectory());
  }
  return names;
}
function scenario(work,previous,current){
  const target=path.join(work,'Игры и связь','CRAFTCODE LINK');
  fs.mkdirSync(path.dirname(target));
  const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,
    TEMP:work,TMP:work,USERPROFILE:work,APPDATA:path.join(work,'Roaming'),LOCALAPPDATA:path.join(work,'Local')};
  function run(file,args,expected=0){
    const child=spawnSync(file,args,{cwd:work,env,windowsHide:true,timeout:240000,stdio:['ignore','pipe','pipe']});
    if(child.error)throw child.error;
    assert.equal(child.status,expected,path.basename(file)+' '+args[0]+' exit '+child.status);
    return child.stdout.toString('utf8').trim();
  }
  function extract(release,label){
    const output=path.join(work,label);
    run(seven,['x','-y','-bso0','-bsp0','-o'+output,release.setup,'$PLUGINSDIR\\care.exe','$R9\\*']);
    const helper=path.join(output,'$PLUGINSDIR','care.exe'),payload=path.join(output,'$R9');
    assert(fs.lstatSync(helper).isFile());
    assert.equal(JSON.parse(fs.readFileSync(path.join(payload,'BUILD-INFO.json'),'utf8')).version,release.version);
    const uninstall=path.join(payload,'Uninstall.exe');
    if(!fs.existsSync(uninstall)){
      fs.writeFileSync(uninstall,'Placeholder for NSIS WriteUninstaller '+release.version,{flag:'wx'});
      console.log('INFO NSIS uninstaller represented by a placeholder for '+release.version);
    }
    const files=inventory(payload);
    assert(files.has('CRAFTCODE-LINK.exe')&&files.has('resources\\app\\src\\main.cjs'));
    return {helper,payload,files};
  }
  const preserved=new Map();
  function checkData(){
    for(const [file,value] of preserved)assert.equal(fs.readFileSync(file,'utf8'),value);
  }
  // Some Node versions on Windows silently skipped nested files when
  // cpSync staged a tree under the Unicode fixture path. Recreate each
  // verified archive entry and check its contents before launching care.
  function stageFile(source,dest){
    const stat=fs.lstatSync(source);
    assert(!stat.isSymbolicLink());
    if(stat.isDirectory()){
      fs.mkdirSync(dest);
      for(const entry of fs.readdirSync(source))stageFile(path.join(source,entry),path.join(dest,entry));
    }else{
      assert(stat.isFile());
      fs.copyFileSync(source,dest,fs.constants.COPYFILE_EXCL);
    }
  }
  function apply(pkg,clean=false){
    const base=run(pkg.helper,[clean?'stage':'repair-stage',target]);
    assert(/^\.craftcode-install-\d+$/.test(base));
    const dir=path.join(path.dirname(target),base);
    assert(fs.lstatSync(dir).isDirectory()&&!fs.readdirSync(dir).length);
    for(const entry of fs.readdirSync(pkg.payload)){
      const source=path.join(pkg.payload,entry),dest=path.join(dir,entry);
      if(clean)fs.renameSync(source,dest);
      else stageFile(source,dest);
    }
    assert.deepEqual(inventory(dir),pkg.files,'staged files differ before care runs');
    run(pkg.helper,[clean?'commit':'repair',target,base]);
    assert(!fs.existsSync(dir),'unfinished transaction');
    checkData();
    for(const [name,sha] of pkg.files)assert.equal(hash(path.join(target,name)),sha,name);
  }
  const old=extract(previous,'previous');
  apply(old,true);
  console.log('PASS fresh install',previous.version,old.files.size,'files including uninstaller slot');
  const data=path.join(target,'CRAFTCODE LINK Data'),locator=path.join(env.APPDATA,'CRAFTCODE LINK');
  const owner=randomUUID(),marker={version:1,product:'CRAFTCODE LINK',owner};
  preserved.set(path.join(data,'.craftcode-link-data-v1.json'),JSON.stringify(marker));
  preserved.set(path.join(data,'link-direct-v1.bin'),randomUUID());
  preserved.set(path.join(data,'Preferences'),JSON.stringify({theme:'classic',demo:true}));
  preserved.set(path.join(locator,'storage-location-v1.json'),JSON.stringify({...marker,directory:data}));
  preserved.set(path.join(target,'demo-notes.txt'),'unmanaged example');
  for(const [file,value] of preserved){
    fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,value,{flag:'wx'});
  }
  const fresh=extract(current,'current');
  assert.equal(run(fresh.helper,['maintenance-action',current.version,previous.version]),'update');
  apply(fresh);
  console.log('PASS update',previous.version,'->',current.version,fresh.files.size,'files and preserved data verified');
  assert.equal(run(fresh.helper,['maintenance-action',current.version,current.version]),'repair');
  fs.writeFileSync(path.join(target,'resources/app/src/main.cjs'),'corrupted fixture');
  fs.unlinkSync(path.join(target,'CRAFTCODE-LINK.exe'));
  apply(fresh);
  console.log('PASS repair restored damaged and missing files, matching SHA-256 for the entire current payload');
  run(fresh.helper,['remove',target]);
  // NSIS removes its generated uninstaller separately after care.remove.
  fs.unlinkSync(path.join(target,'Uninstall.exe'));
  checkData();
  for(const name of fresh.files.keys())assert(!fs.existsSync(path.join(target,name)),name);
  const obsolete=[...old.files.keys()].filter(name=>!fresh.files.has(name)&&fs.existsSync(path.join(target,name)));
  if(obsolete.length)console.warn('Remaining previous-only payload:',obsolete.length,obsolete.slice(0,8));
  assert.equal(obsolete.length,0,'obsolete program files remain after removal');
  console.log('PASS program removed, synthetic profile, preferences, locator and unrelated file preserved');
}
assert.equal(process.platform,'win32','requires Windows');
assert.equal(process.argv.length,4,'expected previous and current Setup paths');
const [previous,current]=process.argv.slice(2).map(release);
const parent=fs.realpathSync(os.tmpdir()),work=fs.mkdtempSync(path.join(parent,'link-setup-'));
try{scenario(work,previous,current);}
finally{
  assert(fs.lstatSync(work).isDirectory()&&path.dirname(work)===parent&&fs.realpathSync(work)===work);
  fs.rmSync(work,{recursive:true,force:true,maxRetries:6,retryDelay:300});
}
