'use strict';
// Maintainer-only, read-only review of a pinned source subset. No build,
// package restore, subprocesses, native modules or access to driver APIs.
const fs=require('node:fs/promises');
const path=require('node:path');
const {createHash}=require('node:crypto');
const lock=require('./hidmaestro-source-lock.json');
const maxBytes=512*1024;
const repository='hifihedgehog/HIDMaestro';

function sourceParts(name){
  const parts=name.split('/');
  if(!parts.every(part=>/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(part))||
    !/^(?:LICENSE|.+\/LICENSE|.+\.(?:cmd|cs|csproj|c|inf|json|md|props|ps1|targets|txt))$/.test(name))
    throw Error('Unexpected source path');
  return parts;
}
function localReader(directory){
  const root=path.resolve(directory);
  return async name=>{
    let file=root;
    for(const part of sourceParts(name)){
      const parent=await fs.lstat(file);
      if(!parent.isDirectory()||parent.isSymbolicLink())throw Error('Expected an ordinary source directory');
      file=path.join(file,part);
    }
    const stat=await fs.lstat(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>maxBytes)throw Error('Expected a regular text file');
    return fs.readFile(file);
  };
}
async function githubReader(name){
  const relative=sourceParts(name).join('/');
  const url='https://raw.githubusercontent.com/'+repository+'/'+lock.commit+'/'+relative;
  const response=await fetch(url,{redirect:'error',credentials:'omit',signal:AbortSignal.timeout(30000)});
  if(response.status!==200||!response.body){
    await response.body?.cancel();
    throw Error('HTTP '+response.status);
  }
  let size=0;
  const chunks=[];
  for await(const part of response.body){
    size+=part.byteLength;
    if(size>maxBytes)throw Error('Source exceeds size limit');
    chunks.push(part);
  }
  return Buffer.concat(chunks,size);
}
async function verifySources(pin,read){
  if(pin.repository!==repository||!/^v\d+\.\d+\.\d+$/.test(pin.tag)||
      !/^[a-f0-9]{40}$/.test(pin.commit)||!/^[a-f0-9]{40}$/.test(pin.gitTree))throw Error('Invalid source reference');
  const files=Object.entries(pin.sha256);
  const required=['LICENSE','sdk/HIDMaestro.Core/THIRD-PARTY-NOTICES.txt',
    ...Object.keys(pin.licenses),...['gamepad','keyboard','mouse'].map(type=>pin.profiles[type]?.file)];
  if(!required.every(file=>Object.hasOwn(pin.sha256,file)))throw Error('Missing license or input profile in source lock');
  for(const [name,sha] of files){
    sourceParts(name);
    if(!/^[a-f0-9]{64}$/.test(sha))throw Error('Invalid SHA-256 for '+name);
  }
  for(const [name,sha] of files){
    let bytes;
    try{bytes=await read(name);}catch(e){throw Error(name+': '+(e.code||'source unavailable'));}
    if(createHash('sha256').update(bytes).digest('hex')!==sha)throw Error('SHA-256 mismatch: '+name);
    for(const [type,profile] of Object.entries(pin.profiles)){
      if(profile.file!==name)continue;
      const actual=JSON.parse(bytes.toString('utf8'));
      if(actual.id!==profile.id||actual.type!==type)throw Error('Profile mismatch: '+name);
    }
  }
  return files.length;
}
async function main(args){
  if(args.length!==1||!args[0]||(args[0].startsWith('-')&&args[0]!=='--github'))
    throw Error('Usage: node scripts/check-hidmaestro-source.cjs <source-directory> | --github');
  const count=await verifySources(lock,args[0]==='--github'?githubReader:localReader(args[0]));
  console.log('PASS',lock.repository,lock.tag,lock.commit,count,'pinned source files verified');
  console.log('No driver, build, signature or runtime has been tested by this check.');
}
if(require.main===module)main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
module.exports={localReader,verifySources};
