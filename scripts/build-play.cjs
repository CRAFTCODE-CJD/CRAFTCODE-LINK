'use strict';
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');

function buildPlay(directory,arch,playtest=false){
  const cpu={x64:'amd64',arm64:'arm64'}[arch];
  if(!cpu)throw Error('Unsupported game adapter architecture');
  fs.mkdirSync(directory,{recursive:true});
  const compile=(name,pkg,flags='')=>execFileSync('go',['build','-tags=','-trimpath','-buildvcs=false','-ldflags=-s -w -H=windowsgui'+flags,'-o',path.resolve(directory,name),pkg],{
    cwd:path.resolve(__dirname,'../native/play'),stdio:'inherit',windowsHide:true,
    env:{...process.env,GOFLAGS:'',GOOS:'windows',GOARCH:cpu,CGO_ENABLED:'0',GOTOOLCHAIN:'local',GOPROXY:'off'}});
  let flags='';
  if(playtest&&arch==='x64'){
    compile('link-pad-care.exe','./cmd/link-pad-care');
    const bytes=fs.readFileSync(path.resolve(directory,'link-pad-care.exe'));
    const digest=require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    flags=' -X main.viiperChannel=playtest -X main.careHash='+digest+' -X main.careBytes='+bytes.length;
  }
  compile('link-play.exe','.',flags);
  verifyPlayHelper(fs.readFileSync(path.resolve(directory,'link-play.exe')),arch);
}
function verifyPlayHelper(exe,arch='x64'){
  if(arch!=='x64'&&arch!=='arm64')throw Error('Unsupported game adapter architecture');
  // Packaging guard for accidental stale builds, independent of the runtime
  // driver check. No driver installer, SDK, or unreviewed backend.
  const contains=s=>exe.includes(Buffer.from(s))||exe.includes(Buffer.from(s,'utf16le'));
  if(['link_xinput_lab','XUSB','CRAFTCODE.LINK.Pad.v1','ViGEmClient.dll','ViGEmBusSetup','HIDMaestro.dll'].some(contains))
    throw Error('Unexpected controller backend in game adapter');
  const x64=['ViGEmBus.sys','Nefarius','xbox-check','xbox-untrusted','xbox-ready','ready xbox','xinput1_4.dll',
    'VIIPER_API_REQUIRE_LOCALHOST_AUTH=true',
    'f5ef497871cfd6ceee7819964a6759a73eb7c7de2b4ce6ac471974d5b2b96f81',
    'abd4fc43dce40e027e4acc884cbfe92433e026206f6565c5ee5284a39441169a',
    'b93a5fc3c23d56f9b49634742374e32f269e53f764caa2d5fcb43e3259f7eced',
    'b6d6fa5ca8334368fc366a3e78552efb74eef657061371b2de407aa158b0a11c'];
  if(arch==='x64'?!x64.every(contains)||!contains('virtualXbox'):x64.some(contains))
    throw Error('Controller support does not match the reviewed Windows build');
}
module.exports={buildPlay,verifyPlayHelper};
if(require.main===module){
  try{buildPlay(path.resolve(__dirname,'../bin'),process.argv[2]||'x64');console.log('Window-scoped game adapter built.');}
  catch(error){console.error(error.message);process.exitCode=1;}
}
