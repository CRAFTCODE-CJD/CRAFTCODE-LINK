'use strict';
const {hex32,verify}=require('../direct/identity.cjs');
const VERSION=1,CONTROL_PATH='/v1/control',DATA_PATH='/v1/data';
const DEFAULT_LIMITS=Object.freeze({
  maxClients:1000,maxConnectionsPerIp:32,maxDevicesPerIdentity:16,
  ipUpgradeBurst:40,ipUpgradeRate:2,
  maxChannels:1000,maxChannelsPerDevice:24,maxPendingPerDevice:8,
  controlBytes:4096,frameBytes:65536,queuedBytes:512*1024,
  byteBurst:4*1024*1024,byteRate:2*1024*1024,
  globalByteBurst:16*1024*1024,globalByteRate:8*1024*1024
});
const record=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const exact=(value,keys)=>record(value)&&Object.keys(value).every(key=>keys.includes(key));
const requestId=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{8,64}$/.test(value);
const token=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{43}$/.test(value);
function identity(value){
  return exact(value,['id','device','cert'])&&hex32(value.id)&&hex32(value.device)&&
    verify(value.id,['device-v1',value.id,value.device],value.cert);
}
function publicIdentity(value){return {id:value.id,device:value.device,cert:value.cert};}
function registrationFields(audience,nonce,value){return ['relay-register-v1',audience,nonce,value.id,value.device];}
function limits(overrides={}){
  if(!exact(overrides,Object.keys(DEFAULT_LIMITS)))throw Error('Invalid relay limits');
  const out={...DEFAULT_LIMITS,...overrides};
  for(const [key,value] of Object.entries(out))if(!Number.isSafeInteger(value)||value<1||value>DEFAULT_LIMITS[key]*16)throw Error('Invalid relay limit');
  if(out.controlBytes>16384||out.frameBytes>65536||out.maxDevicesPerIdentity>16)throw Error('Unsupported relay limit');
  return Object.freeze(out);
}
function turnUrls(value){
  if(!Array.isArray(value)||value.length>4)return [];
  return value.filter(url=>typeof url==='string'&&/^turns?:[a-z\d.\[\]:-]+(?::\d+)?(?:\?transport=(?:udp|tcp))?$/i.test(url));
}
module.exports={VERSION,CONTROL_PATH,DATA_PATH,DEFAULT_LIMITS,record,exact,requestId,token,identity,publicIdentity,registrationFields,limits,turnUrls};
