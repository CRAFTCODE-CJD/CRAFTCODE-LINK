'use strict';
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
function buildPeerTurn(directory,arch){
 const root=path.resolve(__dirname,'../native/peer-turn'),cpu={x64:'amd64',arm64:'arm64'}[arch];
 if(!cpu)throw Error('Unsupported local media relay architecture');
 const env={...process.env,GOOS:'windows',GOARCH:cpu,CGO_ENABLED:'0',GOTOOLCHAIN:'local',GOPROXY:'off'};
 const run=args=>execFileSync('go',args,{cwd:root,env,windowsHide:true,encoding:'utf8'});
 run(['mod','verify']);fs.mkdirSync(directory,{recursive:true});
 const manifest=run(['list','-deps','-json','.']),packages=manifest.split(/(?<=\})\s*(?=\{)/).filter(Boolean).map(s=>JSON.parse(s));
 const modules=[...new Map(packages.filter(p=>p.Module).map(p=>[p.Module.Path,p.Module])).values()];
 const notices=[];
 for(const module of modules){
  if(module.Main)continue;
  if(!module.Version||!module.Dir)throw Error('Missing cached local media relay module');
  const files=fs.readdirSync(module.Dir).filter(name=>/^(LICENSE|COPYING|NOTICE)(\..*)?$/i.test(name)&&fs.statSync(path.join(module.Dir,name)).isFile());
  if(!files.length)throw Error('Missing local media relay dependency license: '+module.Path);
  notices.push(module.Path+' '+module.Version+'\n'+files.map(name=>name+'\n'+fs.readFileSync(path.join(module.Dir,name),'utf8')).join('\n'));
 }
 run(['build','-trimpath','-buildvcs=false','-ldflags=-s -w -H=windowsgui','-o',path.resolve(directory,'link-peer-turn.exe'),'.']);
 fs.writeFileSync(path.join(directory,'Peer-TURN-LICENSES.txt'),notices.join('\n\n'+'='.repeat(72)+'\n\n')+'\n');
}
module.exports={buildPeerTurn};
if(require.main===module){
 try{buildPeerTurn(path.resolve(__dirname,'../bin'),process.argv[2]||'x64');console.log('Local media relay and dependency notices built.');}
 catch(error){console.error(error.message);process.exitCode=1;}
}
