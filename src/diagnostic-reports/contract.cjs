'use strict';

// Only these bounded, typed values cross the recording boundary. The export
// reader uses the same contract even for a file left by an interrupted session.
const oneOf=(...values)=>value=>values.includes(value);
const uint=(max=Number.MAX_SAFE_INTEGER)=>v=>Number.isSafeInteger(v)&&v>=0&&v<=max;
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const version=v=>typeof v==='string'&&/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(v);
const timestamp=v=>typeof v==='string'&&v.length===24&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const marker=oneOf('INPUT_STOPPED','SCREEN_FROZEN','AUDIO_ISSUE','OTHER');
const mode=oneOf('pad','xbox','pointer','actions','both');
const seat=v=>Number.isInteger(v)&&v>=1&&v<=8;
const phase=oneOf('none','offered','waiting','starting','active','paused');
const flag=v=>typeof v==='boolean';
const processReason=oneOf('abnormal-exit','killed','crashed','oom','launch-failed','integrity-failure','memory-eviction','unknown');
const reason=oneOf('none','host','guest','screen','await','network','focus','pad','input','device','timeout','sequence',
  'xbox-missing','xbox-untrusted','xbox-unavailable','rate','source','window','view','unsupported','emergency','declined','stopped','disconnected','unknown');
const optional=test=>v=>v===null||test(v);
const metric=limit=>optional(uint(limit));
const audio={jitterMs:metric(60000),bufferMs:metric(60000),concealedPermille:metric(1000),txKbps:metric(100000)};
const video={codec:optional(oneOf('VP8','VP9','AV1','H264','H265')),width:metric(16384),height:metric(16384),
  fps:metric(500),kbps:metric(1000000),workMs:metric(60000),lossPermille:metric(1000)};
const gamePath={route:oneOf('direct','turn','unknown'),transport:oneOf('udp','tcp','tls','unknown'),rttMs:metric(60000)};
const gameSendPath={...gamePath,availableKbps:metric(10000000),targetKbps:metric(1000000)};
const gameFields=(v,shape)=>v&&Object.hasOwn(v,'gamePath')?{gamePath:p=>matches(p,shape)}:{};
const media={
  role:oneOf('host','guest'),peers:uint(64),connected:uint(64),sampled:uint(64),recovering:flag,
  route:oneOf('direct','turn','link','mixed','unknown'),transport:oneOf('udp','tcp','tls','mixed','unknown'),
  rttMs:metric(60000),upKbps:metric(10000000),downKbps:metric(10000000),availableKbps:metric(10000000),restarts:metric(1000000),
  voice:v=>matches(v,audio),system:v=>matches(v,audio),
  queue:optional(v=>matches(v,{peakMs:metric(60000),nativePeakMs:metric(60000),underruns:metric(1000000000),droppedMs:metric(1000000000)})),
  inbound:optional(v=>matches(v,{...video,...gameFields(v,gamePath),bufferMs:metric(60000),decodedFps:metric(500),dropped:metric(100000),shownFps:metric(500)})),
  outbound:optional(v=>matches(v,{...video,...gameFields(v,gameSendPath),captureFps:metric(500),encodedFps:metric(500),sentFps:metric(500),sendQueueMs:metric(60000),
    limit:optional(oneOf('none','cpu','bandwidth','other'))}))
};
function validMedia(raw){return matches(raw,{ticket:uuid,sample:v=>matches(v,media)});}
const definitions={
  'diagnostics.started':['app',{version,platform:oneOf('win32','darwin','linux','other'),arch:oneOf('x64','arm64','ia32','other'),
    osBuild:uint(999999),electron:version,node:version,maxBytes:uint(10*1024*1024)}],
  'diagnostics.marker':['ui',{markerKind:marker}],
  'diagnostics.stopped':['app',{complete:flag,droppedEventCount:uint(),reason:oneOf('user','exit','profile','limit','renderer')}],
  'resources.main':['resources',{rssMiB:uint(1048576),cpuMs:uint(10000000),intervalMs:uint()}],
  'ui.window':['ui',{state:oneOf('focused','blurred','visible','hidden')}],
  'ui.recovery':['ui',{state:oneOf('renderer','gpu','unresponsive','responsive','manual'),reason:optional(processReason)}],
  'room.state':['room',{connected:flag,sharing:flag}],
  'media.sample':['media',media],
  'network.change':['network',{state:oneOf('route','reconnecting','rejoined','closed')}],
  'update.state':['storage/update',{phase:oneOf('idle','checking','current','available','unavailable','downloading','waiting','ready')}],
  'play.host':['play/session',{phase:oneOf('local','releasing','offering','live','returning','watch','joined','reconnecting','failed'),
    role:oneOf('host','guest','viewer','unknown'),proposals:uint(64)}],
  'play.status':['play/session',{sharing:flag,peers:uint(64),requests:uint(64),overlay:oneOf('ready','unavailable','waiting','off','other')}],
  'play.grant.transition':['play/session',{slot:seat,mode,from:phase,to:phase,reason}],
  'play.delivery':['play/input',{retries:uint(1000000),expired:uint(1000000),outOfOrder:uint(1000000)}],
  'play.device':['play/input',{mappedPad:flag,text:flag}],
  'play.response':['play/input',{slot:seat,heartbeatMs:uint(60000)}],
};
const envelope={schemaVersion:oneOf(1),eventId:uuid,sessionId:uuid,processInstanceId:uuid,tsUtc:timestamp,
  seq:uint(),monotonicMs:uint(),severity:oneOf('info'),event:v=>typeof v==='string'&&Object.hasOwn(definitions,v),
  category:v=>typeof v==='string',fields:v=>v&&typeof v==='object'};
function matches(value,schema){
  return !!value&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype&&
    Object.keys(value).length===Object.keys(schema).length&&Object.entries(schema).every(([k,test])=>Object.hasOwn(value,k)&&test(value[k]));
}
function validEvent(row){
  return matches(row,envelope)&&row.category===definitions[row.event][0]&&matches(row.fields,definitions[row.event][1]);
}
function category(event){return Object.hasOwn(definitions,event)?definitions[event][0]:null;}
function commandValid(raw){
  return raw?.op==='marker'?matches(raw,{op:oneOf('marker'),kind:marker})
    :matches(raw,{op:oneOf('start','stop','status','open','clear','export')});
}
module.exports={validEvent,validMedia,commandValid,category,mode,phase,seat,reason,version,processReason};
