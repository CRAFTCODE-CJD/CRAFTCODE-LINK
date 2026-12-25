'use strict';
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');

// Builds the window-scoped overlay/hotkey watcher. It never sends input
// to games; the legacy window input helper was removed in RP-07.
function buildPlay(directory,arch){
  const cpu={x64:'amd64',arm64:'arm64'}[arch];
  if(!cpu)throw Error('Unsupported overlay helper architecture');
  fs.mkdirSync(directory,{recursive:true});
  execFileSync('go',['build','-trimpath','-buildvcs=false','-ldflags=-s -w -H=windowsgui','-o',path.resolve(directory,'link-overlay.exe'),'.'],{
    cwd:path.resolve(__dirname,'../native/play'),stdio:'inherit',windowsHide:true,
    env:{...process.env,GOOS:'windows',GOARCH:cpu,CGO_ENABLED:'0',GOTOOLCHAIN:'local',GOPROXY:'off'}});
}
module.exports={buildPlay};
if(require.main===module){
  try{buildPlay(path.resolve(__dirname,'../bin'),process.argv[2]||'x64');console.log('Window overlay helper built.');}
  catch(error){console.error(error.message);process.exitCode=1;}
}
