'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createHash}=require('node:crypto');
const {createReadStream}=require('node:fs');
const {Readable}=require('node:stream');
const {promisify}=require('node:util');
const {setTimeout:delay}=require('node:timers/promises');
const execFile=promisify(require('node:child_process').execFile);
const {cacheDirectory,receiveInstaller,cleanupPartials}=require('../update-download.cjs');

// This catalog belongs to LINK. No URL, digest, path, command line or
// installer metadata ever comes from a peer, renderer or downloaded script.
const releases=Object.freeze({
  viiper:Object.freeze({
    name:'viiper.exe',size:14642504,
    url:'https://github.com/Alia5/VIIPER/releases/download/v0.10.3/viiper-windows-amd64.exe',
    sha:'f5ef497871cfd6ceee7819964a6759a73eb7c7de2b4ce6ac471974d5b2b96f81'
  }),
  usbip:Object.freeze({
    name:'USBip-0.9.8.1-x64.exe',size:26083632,
    url:'https://github.com/vadimgrn/usbip-win2/releases/download/v.0.9.8.1/USBip-0.9.8.1-x64.exe',
    sha:'38cad6d4432b52d5bb9409d9ad03b72fdffc4ada4cd3a48fbeca1a2752a8518a',
    signer:'9AC56B6C76141395D74FFF6652818376E80B9C95'
  })
});
const assets=new Set(['release-assets.githubusercontent.com','objects.githubusercontent.com','github-releases.githubusercontent.com']);
const invalid=()=>Object.assign(Error('Invalid component'),{code:'UPDATE_INVALID_PAYLOAD'});
const missing=error=>error?.code==='ENOENT';

// Keep the factory payload read-only. Stage through the same bounded,
// SHA-256 verified receiver as a download, never elevate an adjacent file
// directly. A damaged/incomplete kit must not silently switch to the network.
async function fromKit(release,dir,kit,signal){
  const file=path.join(kit,release.name);
  if(await localState(file,release,signal)!=='ready')throw invalid();
  return receiveInstaller(release,dir,signal,undefined,async(_offset,watchdog)=>{
    const stream=createReadStream(file,{signal:watchdog,end:release.size-1});
    return new Response(Readable.toWeb(stream),{headers:{'Content-Length':String(release.size)}});
  });
}

async function download(release,dir,fetcher,signal,progress){
  return receiveInstaller(release,dir,signal,progress,async(offset,watchdog)=>{
    const headers={'Accept-Encoding':'identity','User-Agent':'CRAFTCODE-LINK-Playtest'};
    if(offset)headers.Range='bytes='+offset+'-';
    let url=release.url;
    for(let n=0;n<=4;n++){
      watchdog.throwIfAborted();
      const res=await fetcher(url,{headers,signal:watchdog,redirect:'manual',credentials:'omit'});
      if([200,206,416].includes(res.status))return res;
      await res.body?.cancel();
      if(![301,302,303,307,308].includes(res.status))throw Error('Download failed');
      const target=URL.parse(res.headers.get('location'));
      if(!target||target.protocol!=='https:'||!assets.has(target.hostname)||target.port||
        target.username||target.password||target.hash)throw invalid();
      url=target.href;
    }
    throw invalid();
  },{idleTimeoutMs:240000});
}

// Reject directory junctions and avoid modifying or deleting linked files.
async function regularFile(file){
  await cacheDirectory(path.dirname(file));
  const stat=await fs.lstat(file,{bigint:true});
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1n)throw invalid();
  return stat;
}
async function localState(file,release,signal){
  try{
    const stat=await regularFile(file);
    if(stat.size!==BigInt(release.size))return 'untrusted';
    const handle=await fs.open(file,'r');
    try{
      const hash=createHash('sha256');
      const stream=handle.createReadStream({end:release.size,autoClose:false,signal});
      for await(const part of stream)hash.update(part);
      const after=await regularFile(file);
      return stat.dev===after.dev&&stat.ino===after.ino&&stat.size===after.size&&
        stat.mtimeNs===after.mtimeNs&&hash.digest('hex')===release.sha?'ready':'untrusted';
    }finally{await handle.close();}
  }catch(error){
    if(missing(error))return 'missing';
    return error.code==='UPDATE_INVALID_PAYLOAD'?'untrusted':'unknown';
  }
}

async function checkDriver(signal,execute){
  const helper=path.resolve(__dirname,'../../bin/link-play.exe');
  const {stdout}=await execute(helper,['--usbip-check'],{
    signal,shell:false,windowsHide:true,timeout:8500,maxBuffer:128
  });
  return /^(ready|missing|untrusted|unknown)\r?\n?$/.test(stdout)?stdout.trim():'unknown';
}

// USBip's installer automatically removes an earlier installation. Refuse
// that path even if a stale registration has no working PnP device. Keep
// the exact checked image read-locked across ShellExecute and the UAC prompt.
const installerCommand=String.raw`
$ErrorActionPreference='Stop'
$env:PSModulePath=$PSHOME+'\Modules'
$file=$env:LINK_USBIP_INSTALLER
$binary=[IO.File]::Open($file,'Open','Read','Read')
try {
  $sha=[Security.Cryptography.SHA256]::Create()
  try { $digest=[BitConverter]::ToString($sha.ComputeHash($binary)).Replace('-','') }
  finally { $sha.Dispose() }
  if($digest -ne '${releases.usbip.sha}') { exit 21 }
  $signature=Get-AuthenticodeSignature -LiteralPath $file
  if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne '${releases.usbip.signer}'){ exit 21 }
  $key='Microsoft\Windows\CurrentVersion\Uninstall\{199505b0-b93d-4521-a8c7-897818e0205a}_is1'
  foreach($hive in 'HKLM:\','HKCU:\'){
    foreach($prefix in 'SOFTWARE\','SOFTWARE\WOW6432Node\'){
      if(Test-Path -LiteralPath ($hive+$prefix+$key)){ exit 21 }
    }
  }
  foreach($driver in 'usbip2_ude','usbip2_filter'){
    if(Test-Path -LiteralPath ('HKLM:\SYSTEM\CurrentControlSet\Services\'+$driver)){ exit 21 }
  }
  if(Test-Path -LiteralPath ([Environment]::GetFolderPath('ProgramFiles')+'\USBip\usbip.exe')){ exit 21 }
  try {
    $wizard=Start-Process -FilePath $file -ArgumentList '/NORESTART','/RESTARTEXITCODE=3010','/TYPE=compact' -WorkingDirectory ([Environment]::SystemDirectory) -Verb RunAs -WindowStyle Normal -PassThru
    $wizard.WaitForExit()
    if($wizard.ExitCode -eq 3010){ exit 22 }
    if($wizard.ExitCode -in 2,5,1223){ exit 23 }
    if($wizard.ExitCode -ne 0){ exit 24 }
  } catch {
    $e=$_.Exception
    while($e){
      if($e.NativeErrorCode -eq 1223 -or ($e.HResult -band 65535) -eq 1223){ exit 23 }
      $e=$e.InnerException
    }
    exit 24
  }
} finally { $binary.Dispose() }
exit 0
`;
async function runInstaller(file,signal,execute){
  await regularFile(file);
  signal.throwIfAborted();
  const sys=path.join(process.env.SystemRoot||'C:\\Windows','System32');
  const ps=path.join(sys,'WindowsPowerShell','v1.0','powershell.exe');
  try{
    await execute(ps,['-NoLogo','-NoProfile','-NonInteractive','-Command',installerCommand],{
      cwd:sys,shell:false,windowsHide:true,maxBuffer:16384,signal,
      env:{...process.env,LINK_USBIP_INSTALLER:file}
    });
    return 'ready';
  }catch(error){
    return ({21:'untrusted',22:'restart',23:'cancelled'})[error.code]||'setup';
  }
}

function supported(){
  const [major,,build]=os.release().split('.').map(Number);
  return process.platform==='win32'&&process.arch==='x64'&&os.machine()==='x86_64'&&
    (major>10||major===10&&build>=18362);
}
async function removeEmpty(dir){
  // A Windows delete-pending child can still cause ENOTEMPTY after unlink
  // succeeds. Only retry rmdir on the same empty, non-redirected directory.
  let original;
  for(const wait of [0,20,60,120]){
    if(wait)await delay(wait);
    try{
      await cacheDirectory(dir);
      const stat=await fs.lstat(dir,{bigint:true});
      if(!stat.isDirectory()||stat.isSymbolicLink())throw invalid();
      if(original&&(stat.dev!==original.dev||stat.ino!==original.ino))return;
      original=stat;
      if(wait&&(await fs.readdir(dir)).length)return;
      await fs.rmdir(dir);
      return;
    }catch(error){
      if(missing(error))return;
      if(error.code!=='ENOTEMPTY')throw error;
    }
  }
}
async function discardStage(file){
  if(!file)return;
  try{await regularFile(file);await fs.unlink(file);}
  catch(error){if(!missing(error))throw error;}
  await removeEmpty(path.dirname(file));
}
async function replaceable(file){
  try{await regularFile(file);return true;}
  catch(error){if(missing(error))return false;throw error;}
}
// A crash can strand a native launch key or a verified download stage.
// Only an explicit removal visits these paths. Never recurse, follow links,
// delete unknown files or clean up another application's USB/IP package.
async function removeLeftovers(dir,cache,catalog,signal){
  async function children(root,pattern){
    try{
      const entries=await fs.readdir(await cacheDirectory(root),{withFileTypes:true});
      return entries.filter(e=>e.isDirectory()&&!e.isSymbolicLink()&&pattern.test(e.name)).map(e=>path.join(root,e.name));
    }catch(error){if(missing(error))return [];throw error;}
  }
  for(const session of await children(dir,/^\.session-\d{1,10}$/)){
    signal.throwIfAborted();
    const config=path.join(session,'VIIPER'),key=path.join(config,'viiper.key.txt');
    try{
      const stat=await regularFile(key).catch(error=>{if(!missing(error))throw error;});
      if(stat?.size===64n&&/^[0-9a-f]{64}$/.test(await fs.readFile(key,{encoding:'latin1',signal}))){
        const after=await regularFile(key);
        if(after.dev===stat.dev&&after.ino===stat.ino&&after.mtimeNs===stat.mtimeNs)await fs.unlink(key);
      }
      await removeEmpty(config);await removeEmpty(session);
    }catch(error){if(error.code!=='UPDATE_INVALID_PAYLOAD')throw error;}
  }
  for(const stage of await children(cache,/^install-[A-Za-z0-9]{6}$/)){
    for(const release of [catalog.viiper,catalog.usbip]){
      signal.throwIfAborted();
      const file=path.join(stage,release.name);
      if(await localState(file,release,signal)==='ready')await discardStage(file);
    }
    await removeEmpty(stage);
  }
}
function overall({viiper,usbip}){
  if(viiper==='untrusted'||usbip==='untrusted')return 'untrusted';
  if(viiper==='unknown'||usbip==='unknown')return 'error';
  return viiper==='ready'&&usbip==='ready'?'ready':'missing';
}

// Dependencies are supplied by the main process only. The IPC caller can
// choose one verb and cannot supply any part of the installation plan.
function adapterSetup({openExternal,allowInstall,progress,kit}={},{
  available=supported,local=process.env.LOCALAPPDATA,catalog=releases,
  fetcher=globalThis.fetch,execute=execFile
}={}){
  let active;
  async function run(action){
    const status={viiper:'unknown',usbip:'unknown'};
    const result=state=>({state,...status});
    if(!['check','install','repair','remove','apps'].includes(action))return result('error');
    if(active)return result('busy');
    if(!available())return result('unsupported');
    if(!local||!path.isAbsolute(local)||/^[\\/]{2}/.test(local))return result('error');
    const dir=path.join(local,'CRAFTCODE LINK Playtest','Play','VIIPER');
    const file=path.join(dir,'viiper.exe'),cache=path.join(dir,'downloads');
    const {signal}=active=new AbortController();
    const check=()=>checkDriver(signal,execute).catch(()=>'unknown');
    try{
      if(action==='apps'){
        await openExternal('ms-settings:appsfeatures');
        return result('apps');
      }
      [status.viiper,status.usbip]=await Promise.all([localState(file,catalog.viiper,signal),check()]);
      signal.throwIfAborted();
      if(action==='check')return result(overall(status));
      if(action==='remove'){
        if(await replaceable(file)){
          signal.throwIfAborted();
          await fs.unlink(file);
        }
        status.viiper='missing';
        await removeLeftovers(dir,cache,catalog,signal);
        await cleanupPartials(cache);
        await removeEmpty(cache);await removeEmpty(dir);await removeEmpty(path.dirname(dir));
        return result('removed');
      }
      if(status.usbip==='untrusted'||status.viiper==='untrusted'&&action!=='repair')return result('untrusted');
      if(status.viiper==='unknown'||status.usbip==='unknown')return result('error');
      if(overall(status)==='ready')return result('ready');
      if(status.viiper!=='ready')await replaceable(file);
      let staged,installer,downloading=true;
      try{
        const first=status.viiper!=='ready'?catalog.viiper.size:0;
        const total=first+(status.usbip==='missing'?catalog.usbip.size:0);
        let last=0;
        const report=bytes=>{
          if(!signal.aborted&&(!last||bytes===total||Date.now()-last>=150)){
            last=Date.now();
            progress?.(bytes,total);
          }
        };
        const obtain=(release,offset)=>kit?fromKit(release,cache,kit,signal):
          download(release,cache,fetcher,signal,bytes=>report(offset+bytes));
        if(!kit)report(0);
        if(first)staged=await obtain(catalog.viiper,0);
        if(status.usbip==='missing')installer=await obtain(catalog.usbip,first);
        downloading=false;
        signal.throwIfAborted();
        if(await allowInstall?.()!==true)return result('cancelled');
        signal.throwIfAborted();
        let restart=false;
        if(installer){
          const outcome=await runInstaller(installer,signal,execute);
          signal.throwIfAborted();
          if(outcome==='untrusted')status.usbip='untrusted';
          if(outcome==='untrusted'||outcome==='cancelled')return result(outcome);
          if(outcome!=='ready'&&outcome!=='restart')return result('setup');
          restart=outcome==='restart';
          status.usbip=await check();
          if(!restart&&status.usbip!=='ready')return result(status.usbip==='untrusted'?'untrusted':'setup');
        }
        if(staged){
          if(await localState(staged,catalog.viiper,signal)!=='ready')throw invalid();
          if(await replaceable(file)&&action!=='repair')return result('untrusted');
          signal.throwIfAborted();
          await fs.rename(staged,file);
          status.viiper=await localState(file,catalog.viiper,signal);
        }
        signal.throwIfAborted();
        return result(restart?'restart':overall(status));
      }catch(error){
        if(!kit&&downloading&&!signal.aborted&&error.code!=='UPDATE_INVALID_PAYLOAD')return result('download');
        throw error;
      }finally{
        await Promise.all([discardStage(staged),discardStage(installer)]);
        if(kit||signal.aborted||!downloading)await cleanupPartials(cache);
        await removeEmpty(cache);
      }
    }catch(error){
      return result(signal.aborted?'cancelled':error.code==='UPDATE_INVALID_PAYLOAD'?'untrusted':'error');
    }finally{active=null;}
  }
  return {run,busy:()=>!!active,cancel:()=>active?.abort()};
}
module.exports={adapterSetup,releases};
