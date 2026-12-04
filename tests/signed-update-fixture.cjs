'use strict';
// Test-only publisher: one ephemeral key per process, never written to disk or
// accepted by production IPC. Do not use the official release signing key.
const {generateKeyPairSync,sign,createHash,constants}=require('node:crypto');
const {headerPrefixBytes}=require('../src/offline-update.cjs');
const keys=generateKeyPairSync('rsa',{modulusLength:3072});
const publisherKey=keys.publicKey.export({format:'jwk'});
function signedPackagePrefix(version,bytes,sha=createHash('sha256').update(bytes).digest('hex')){
  const data=Buffer.from(`LINKUPD1${version} ${bytes.length} ${sha}\n`,'ascii');
  const signature=sign('sha256',data,{key:keys.privateKey,padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:32});
  const total=data.length+signature.length+bytes.length;
  const prefix=Buffer.concat([data,signature,bytes.subarray(0,Math.max(0,headerPrefixBytes-data.length-signature.length))]);
  return {prefix,total};
}
function signedPackageResponse(version,bytes,sha){
  const {prefix,total}=signedPackagePrefix(version,bytes,sha);
  return new Response(prefix,{status:206,headers:{'Content-Range':`bytes 0-${prefix.length-1}/${total}`,'Content-Length':String(prefix.length)}});
}
module.exports={publisherKey,signedPackagePrefix,signedPackageResponse};
