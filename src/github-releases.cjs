'use strict';
const fs=require('node:fs/promises');
const {receiveInstaller,partialSize,cleanupPartials}=require('./update-download.cjs');
const {stableVersion,newerVersion,installerName}=require('./release-version.cjs');
const {signedUpdateHeader,headerPrefixBytes}=require('./offline-update.cjs');
const {repository,donationURL}=require('./project-links.json');

const home='https://github.com/'+repository;
const latestURL=home+'/releases/latest';
const maxSize=512*1024**2;
const metadataIdleMs=15000,metadataTotalMs=90000;
const hosts=new Set(['release-assets.githubusercontent.com','objects.githubusercontent.com','github-releases.githubusercontent.com']);
const unavailable=()=>Error('Не удалось получить выпуск с GitHub. Повторите проверку позже.');
const invalid=()=>Error('Установщик выпуска не прошёл проверку.');
const rateLimitMessage='GitHub временно ограничил частоту проверок. Повторите позже.';
function removeStage(directory){return fs.rm(directory,{recursive:true,force:true,maxRetries:8,retryDelay:75});}
function savedOffer(value,current){
  if(!newerVersion(value?.version,current) ||
    !Number.isSafeInteger(value.size) || value.size<2 || value.size>maxSize)return null;
  return {version:value.version,size:value.size};
}
const redirects=new Set([301,302,303,307,308]);
function retryDelay(res){
  const raw=res.headers.get('retry-after');
  if(!raw)return 60000;
  const delay=/^\d+$/.test(raw)?Number(raw)*1000:Date.parse(raw)-Date.now();
  return Number.isFinite(delay)?Math.max(1000,Math.min(delay,7*86400000)):60000;
}
async function request(url,method,fetcher,signal,headers){
  signal.throwIfAborted();
  let res;
  try{
    res=await fetcher(url,{method,headers:{'User-Agent':'CRAFTCODE-LINK-Updater',...headers},redirect:'manual',credentials:'omit',signal});
  }catch(e){
    signal.throwIfAborted();
    throw Object.assign(unavailable(),{retryable:true,cause:e});
  }
  if(res.status===429 || res.status===403&&(res.headers.has('retry-after')||res.headers.get('x-ratelimit-remaining')==='0')){
    await res.body?.cancel();
    throw Object.assign(Error(rateLimitMessage),{retryable:true,retryAfterMs:retryDelay(res)});
  }
  if(res.status===408||res.status>=500){
    await res.body?.cancel();
    throw Object.assign(unavailable(),{retryable:true,retryAfterMs:res.headers.has('retry-after')?retryDelay(res):0});
  }
  return res;
}
async function releaseAsset(url,method,fetcher,signal,headers){
  for(let hop=0;hop<=4;hop++){
    const res=await request(url,method,fetcher,signal,headers);
    if(!redirects.has(res.status))return res;
    await res.body?.cancel();
    const location=res.headers.get('location');
    if(!location||hop===4)throw invalid();
    const target=new URL(location,url);
    if(target.protocol!=='https:'||!hosts.has(target.hostname)||target.username||target.password||target.port||target.hash)throw invalid();
    url=target.href;
  }
}
const positiveLength=value=>typeof value==='string'&&/^[1-9]\d{0,8}$/.test(value)?Number(value):0;
// Bound both the bytes and inactivity of the two metadata streams. A
// response body may still be waiting on a read when the route disappears.
async function readMetadata(res,signal,progress,limit,prefixOnly=false){
  const reader=res.body.getReader(),buffer=Buffer.alloc(limit);
  const cancel=()=>{reader.cancel().catch(()=>{});};
  let received=0,overlong=false;
  signal.addEventListener('abort',cancel,{once:true});
  try{
    signal.throwIfAborted();
    while(!prefixOnly||received<limit){
      const {done,value}=await reader.read();
      signal.throwIfAborted();
      if(done)break;
      if(!value.byteLength)continue;
      if(!prefixOnly&&value.byteLength>limit-received){overlong=true;break;}
      const count=Math.min(value.byteLength,limit-received);
      buffer.set(value.subarray(0,count),received);received+=count;
      progress();
    }
  }catch(e){
    signal.throwIfAborted();
    throw Object.assign(unavailable(),{retryable:true,cause:e});
  }finally{
    signal.removeEventListener('abort',cancel);
    cancel();reader.releaseLock();
  }
  if(overlong)throw invalid();
  return buffer.subarray(0,received);
}
async function publisherManifest(url,fetcher,signal,key,progress){
  // The official offline package already has a signed, bounded header. Fetch
  // only that prefix; never download another full installer merely to check
  // its authenticity. Range-less servers are allowed only with a known size.
  const res=await releaseAsset(url,'GET',fetcher,signal,{'Accept-Encoding':'identity',Range:`bytes=0-${headerPrefixBytes-1}`});
  const encoding=res.headers.get('content-encoding');
  let total=0,expected=0;
  if(res.status===206){
    const range=/^bytes 0-(\d{1,3})\/([1-9]\d{0,8})$/.exec(res.headers.get('content-range')||'');
    if(range){total=Number(range[2]);expected=Number(range[1])+1;}
    if(expected!==Math.min(total,headerPrefixBytes) ||
      res.headers.has('content-length')&&positiveLength(res.headers.get('content-length'))!==expected)total=0;
  }else if(res.status===200){total=positiveLength(res.headers.get('content-length'));expected=Math.min(total,headerPrefixBytes);}
  if(!res.body || total<2 || total>maxSize+headerPrefixBytes || (encoding&&encoding.toLowerCase()!=='identity')){
    await res.body?.cancel();throw invalid();
  }
  const prefix=await readMetadata(res,signal,progress,expected,res.status===200);
  if(prefix.length!==expected)throw invalid();
  let manifest;
  try{manifest=signedUpdateHeader(prefix,key);}catch{throw invalid();}
  if(total!==manifest.bytes+manifest.offset)throw invalid();
  return manifest;
}
async function lookup(current,fetcher,signal,publisherKey){
  // The tag plus three assets can take seven round trips through GitHub's CDN.
  // Receiving headers or nonempty chunks renews only the idle timer.
  // Installer bytes have their own inactivity timer.
  const deadline=new AbortController();
  const combined=AbortSignal.any([signal,deadline.signal]);
  const expire=()=>deadline.abort(new DOMException('Release lookup timed out','TimeoutError'));
  const total=setTimeout(expire,metadataTotalMs);
  let hop;
  const progress=()=>{
    clearTimeout(hop);
    hop=setTimeout(expire,metadataIdleMs);
  };
  const fetchMetadata=async(url,options)=>{
    progress();
    const res=await fetcher(url,options);
    progress();
    return res;
  };
  try{
    const result=await readRelease(current,fetchMetadata,combined,publisherKey,progress);
    combined.throwIfAborted();
    return result;
  }finally{clearTimeout(hop);clearTimeout(total);}
}
async function readRelease(current,fetcher,signal,publisherKey,progress){
  if(!stableVersion(current))throw unavailable();
  // GitHub's public permalink points directly to the latest stable tag.
  // A current installation needs one HEAD and no release assets or REST quota.
  const head=await request(latestURL,'HEAD',fetcher,signal);
  await head.body?.cancel();
  if(head.status===404)return {phase:'unpublished'};
  if(!redirects.has(head.status)||!head.headers.has('location'))throw unavailable();
  const tagURL=new URL(head.headers.get('location'),latestURL).href;
  const prefix=home+'/releases/tag/v',version=tagURL.slice(prefix.length);
  if(!tagURL.startsWith(prefix)||!stableVersion(version))throw invalid();
  if(!newerVersion(version,current))return {phase:'current'};

  const assetPrefix=home+'/releases/download/v'+version+'/CRAFTCODE-LINK-'+version;
  const res=await releaseAsset(assetPrefix+'-SHA256SUMS.txt','GET',fetcher,signal);
  if(res.status!==200||!res.body||Number(res.headers.get('content-length'))>8192){await res.body?.cancel();throw invalid();}
  const checksums=await readMetadata(res,signal,progress,8192);
  const name=installerName(version);
  const sums=checksums.toString('latin1').split(/\r?\n/);
  const rows=sums.filter(row=>row.endsWith('  '+name));
  const sha=rows[0]?.slice(0,64);
  if(rows.length!==1 || rows[0]!==sha+'  '+name || !/^[a-f0-9]{64}$/.test(sha))throw invalid();
  const url=assetPrefix+'-Setup-x64.exe';
  const info=await releaseAsset(url,'HEAD',fetcher,signal);
  await info.body?.cancel();
  const bytes=Number(info.headers.get('content-length'));
  if(info.status!==200||!Number.isSafeInteger(bytes)||bytes<2||bytes>maxSize)throw invalid();
  const manifest=await publisherManifest(assetPrefix+'-Offline-x64.linkupdate',fetcher,signal,publisherKey,progress);
  // GitHub checksums support older clients. Our independent publisher key
  // authenticates the same version/size/digest even on the online path.
  if(manifest.version!==version||manifest.name!==name||manifest.sha!==sha||manifest.bytes!==bytes)throw invalid();
  return {phase:'available',release:{version,name,sha,size:bytes,url}};
}
async function download(release,dir,fetcher,signal,progress,options){
  const name=installerName(release.version);
  if(!stableVersion(release.version)||release.name!==name||release.url!==home+'/releases/download/v'+release.version+'/'+name)throw invalid();
  return receiveInstaller(release,dir,signal,progress,(offset,watchdog)=>{
    const headers={'Accept-Encoding':'identity'};
    if(offset)headers.Range='bytes='+offset+'-';
    return releaseAsset(release.url,'GET',fetcher,watchdog,headers);
  },options);
}
function supportURL(configured=donationURL){
  if(typeof configured!=='string')return null;
  try{const u=new URL(configured);return u.protocol==='https:'&&!u.username&&!u.password&&!u.port?u.href:null;}catch{return null;}
}
module.exports={lookup,download,partialSize,cleanupPartials,savedOffer,supportURL,removeStage,rateLimitMessage,latestURL,home};
