'use strict';

const crypto=require('node:crypto');
const {tr}=require('./native-language.cjs');
const {stableVersion,newerVersion,installerName}=require('./release-version.cjs');
const maxSize=512*1024**2;
const signatureBytes=384;
const headerPrefixBytes=128+signatureBytes;
const invalid=()=>Object.assign(Error(tr('Пакет обновления повреждён или подписан другим издателем.')),{code:'UPDATE_INVALID_PAYLOAD'});

// The same publisher-authenticated metadata is used by offline and online
// updates. Only this bounded prefix is required to authenticate the Setup
// version, size and digest; the installer itself is still hashed before use.
function signedUpdateHeader(header,key){
  if(!Buffer.isBuffer(header)||header.length>headerPrefixBytes)throw invalid();
  const end=header.indexOf(10)+1;
  if(!end||end>128||header.length<end+signatureBytes)throw invalid();
  const signed=header.subarray(0,end);
  const fields=/^LINKUPD1(\d{1,4}\.\d{1,4}\.\d{1,4}) ([1-9]\d{0,8}) ([a-f0-9]{64})\n$/.exec(signed.toString('latin1'));
  if(!fields)throw invalid();
  const [,version,length,sha]=fields,offset=end+signatureBytes,bytes=Number(length);
  if(bytes<2||bytes>maxSize||!stableVersion(version))throw invalid();
  const publicKey=crypto.createPublicKey({format:'jwk',key:key??require('./offline-release-key.json')});
  if(publicKey.asymmetricKeyType!=='rsa'||publicKey.asymmetricKeyDetails?.modulusLength!==3072||
    !crypto.verify('sha256',signed,{key:publicKey,padding:crypto.constants.RSA_PKCS1_PSS_PADDING,saltLength:32},header.subarray(end,offset)))throw invalid();
  return {version,sha,name:installerName(version),bytes,offset};
}

async function offlineManifest(handle,current,key){
  // A bounded header contains the version, exact payload length and its digest.
  // The publisher signs the original bytes, including the format identifier and LF.
  const header=Buffer.alloc(headerPrefixBytes);
  const stat=await handle.stat(),size=stat.size;
  if(!stat.isFile()||size<signatureBytes+2||size>maxSize+header.length)throw invalid();
  let read=0;
  while(read<header.length && read<size){
    const part=await handle.read(header,read,Math.min(header.length-read,size-read),read);
    if(!part.bytesRead)throw invalid();
    read+=part.bytesRead;
  }
  const manifest=signedUpdateHeader(header.subarray(0,read),key);
  if(size!==manifest.offset+manifest.bytes)throw invalid();
  if(!newerVersion(manifest.version,current))throw Error(tr('Эта версия уже установлена или устарела.'));
  return manifest;
}
module.exports={offlineManifest,signedUpdateHeader,headerPrefixBytes,maxSize};
