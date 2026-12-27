'use strict';
// Read-only input verification. Never run either component or fetch a
// replacement. The application separately rechecks the bytes at use time.
const fs=require('node:fs/promises'),path=require('node:path');
const {createHash}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {releases}=require('../src/play/adapter-setup.cjs');
const {cacheDirectory}=require('../src/update-download.cjs');
const root=path.resolve(__dirname,'..');
const revision='041f8c76ccbd0ff75ae98a9e22749b02a2a429d2';
const source={name:'VIIPER-0.10.3.zip',size:1145382,
  sha:'a82c72fa5ae3b1be3682a5fb385317c8cb7cb7187ec77e736d6bc6cde26ebb60'};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const textHash=bytes=>hash(bytes.toString('utf8').replace(/\r\n/g,'\n'));
function requireValid(value){if(!value)throw Error('Missing, changed or unexpected controller component.');}

async function readOriginal(file,release){
  await cacheDirectory(path.dirname(file));
  const stat=await fs.lstat(file);
  requireValid(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&stat.size<=41000000);
  const bytes=await fs.readFile(file);
  if(release)requireValid(bytes.length===release.size&&hash(bytes)===release.sha);
  return bytes;
}

function verifyPublisher(file){
  // Use only the system PowerShell modules, with no interpolation of paths.
  const system=path.join(process.env.SystemRoot||'C:\\Windows','System32');
  const shell=path.join(system,'WindowsPowerShell','v1.0','powershell.exe');
  const script=[
    "$ErrorActionPreference='Stop'",
    "$env:PSModulePath=$PSHOME+'\\Modules'",
    "$sig=Get-AuthenticodeSignature -LiteralPath $env:LINK_KIT_FILE",
    "if($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Thumbprint -ne $env:LINK_KIT_SIGNER){exit 1}"
  ].join('\n');
  execFileSync(shell,['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{
    cwd:system,windowsHide:true,shell:false,timeout:60000,
    env:{...process.env,LINK_KIT_FILE:file,LINK_KIT_SIGNER:releases.usbip.signer}});
}

async function verifyGamepadKit(){
  requireValid(process.platform==='win32');
  const out=path.join(root,'out'),kit=new Map();
  async function include(file,release,name=release.name){
    const bytes=await readOriginal(file,release);
    kit.set('resources/gamepad/'+name,{file,hash:hash(bytes),bytes:bytes.length});
    return bytes;
  }
  const usbip=path.join(out,releases.usbip.name);
  await include(usbip,releases.usbip);
  verifyPublisher(usbip);
  const viiper=await include(path.join(out,'viiper-src','viiper-amd64.exe'),releases.viiper);
  const archive=await include(path.join(out,source.name),source);
  requireValid(viiper.includes('vcs.revision='+revision)&&viiper.includes('vcs.modified=false')&&
    archive.subarray(-40).toString('ascii')===revision&&archive.includes('VIIPER-0.10.3/LICENSE.txt'));
  const notice=await include(path.join(root,'installer/gamepad-components.txt'),null,'README.txt');
  // Pin both reviewed notices as well, including when a local source tree
  // has been edited since the portable payload was built.
  requireValid(textHash(notice)==='fe692a6a344b30b60a1ff62d445ed87f9ceed49f037cbc056271b9c0f80a32b2');
  const license=await readOriginal(path.join(root,'licenses/usbip-win2-LICENSE.txt'));
  requireValid(textHash(license)==='723572b1487231edcc3a2594da30961c693da7a0d7b676ca718fe3391920b8ca');
  return kit;
}
module.exports={verifyGamepadKit};
if(require.main===module)verifyGamepadKit().then(files=>{
  for(const [name,{hash}] of files)console.log(hash+'  '+name);
}).catch(()=>{console.error('Controller kit verification failed. Check original files, signatures and licenses.');process.exitCode=1;});
