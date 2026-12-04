'use strict';
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');

function buildRouteWatch(directory,arch){
  const cpu={x64:'amd64',arm64:'arm64'}[arch];
  if(!cpu)throw Error('Unsupported route observer architecture');
  fs.mkdirSync(directory,{recursive:true});
  execFileSync('go',['build','-trimpath','-buildvcs=false','-ldflags=-s -w -H=windowsgui','-o',path.resolve(directory,'link-route-watch.exe'),'.'],{
    cwd:path.resolve(__dirname,'../native/route-watch'),stdio:'inherit',windowsHide:true,
    env:{...process.env,GOOS:'windows',GOARCH:cpu,CGO_ENABLED:'0',GOTOOLCHAIN:'local',GOPROXY:'off'}});
}
module.exports={buildRouteWatch};
if(require.main===module){
  try{buildRouteWatch(path.resolve(__dirname,'../bin'),process.argv[2]||'x64');console.log('Read-only Windows route observer built.');}
  catch(error){console.error(error.message);process.exitCode=1;}
}
