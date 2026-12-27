import {gamePathFields} from './game-path.mjs';

// Read only the existing room and game snapshots. Never request additional
// getStats(), touch the network, or pass through an object from a peer.
const valid=n=>Number.isFinite(n)&&n>=0;
const metric=(n,max=60000,factor=1)=>valid(n)?Math.min(max,Math.round(n*factor)):null;
const fps=n=>metric(n,500);
const maximum=values=>values.some(valid)?Math.max(...values.filter(valid)):null;
const total=values=>values.some(valid)?values.filter(valid).reduce((a,b)=>a+b,0):null;
const lanes=rows=>Array.isArray(rows)?rows.slice(0,64):[];
function common(values){
  const kinds=new Set(values.filter(Boolean));
  return kinds.size>1?'mixed':kinds.values().next().value||'unknown';
}
function route(s){
  if(s.linkRelayState==='active')return 'link';
  if(s.candidateType==='relay')return 'turn';
  return ['host','srflx','prflx'].includes(s.candidateType)?'direct':null;
}
function transport(s){
  const key=s.candidateType==='relay'&&s.relayProtocol?s.relayProtocol:s.protocol;
  return ['tcp','udp','tls'].includes(key)?key:null;
}
function audio(samples,role){
  const rx=samples.flatMap(s=>lanes(s.audio)).filter(a=>{
    const mid=Number(a.mid);
    return Number.isInteger(mid)&&mid>=0&&mid<24&&mid%3===(role==='voice'?0:2);
  });
  const tx=samples.flatMap(s=>lanes(s.audioTx)).filter(a=>a.role===role);
  return {jitterMs:metric(maximum(rx.map(a=>a.jitterMs))),bufferMs:metric(maximum(rx.map(a=>a.bufferMs))),
    concealedPermille:metric(maximum(rx.map(a=>a.concealedPct)),1000,10),txKbps:metric(total(tx.map(a=>a.bitrate)),100000,.001)};
}
function video(v){
  const codec=typeof v.codec==='string'&&v.codec.length<=4?v.codec.toUpperCase():null;
  return {codec:['VP8','VP9','AV1','H264','H265'].includes(codec)?codec:null,width:metric(v.width,16384),height:metric(v.height,16384),
    fps:fps(v.fps),kbps:metric(v.mbps,1000000,1000),workMs:metric(v.workMs),
    lossPermille:v.direction==='in'?metric(v.recent?.lossPct,1000,10):metric(v.fractionLost,1000,1000)};
}
function outbound(rows,self){
  // Report the lowest resolution sent to any viewer, with that same lane's
  // timings. Do not mix in other players' screens forwarded by the host.
  const sends=rows.flatMap(s=>lanes(s.video)).filter(v=>v.direction==='out'&&String(v.mid)===String(self.slot*3+1));
  const v=sends.sort((a,b)=>(a.height??Infinity)-(b.height??Infinity)||(a.fps??Infinity)-(b.fps??Infinity))[0];
  return sendSample(v);
}
function sendSample(v,direct=false){
  return v?.direction==='out'?{...video(v),...(direct&&gamePathFields(v.gamePath,true)),captureFps:fps(v.pipeline?.captureFps??v.sourceFps),encodedFps:fps(v.pipeline?.encodedFps),
    sentFps:fps(v.pipeline?.sentFps),sendQueueMs:metric(v.pipeline?.sendQueueMs),
    limit:['none','cpu','bandwidth','other'].includes(v.reason)?v.reason:null}:null;
}
function inbound(sample,slot,playback,directVideo){
  // undefined = normal room view. null = separate game video, no usable
  // measurement. Never substitute a previous forwarded sample for it.
  const v=directVideo===undefined?lanes(sample?.video).find(row=>row.direction==='in'&&String(row.mid)===String(slot*3+1)):directVideo;
  return v?.direction==='in'?{...video(v),...(directVideo&&gamePathFields(v.gamePath)),bufferMs:metric(v.bufferMs),decodedFps:fps(v.pipeline?.decodedFps),
    dropped:metric(v.pipeline?.droppedFrames,100000),shownFps:playback?.slot===slot?fps(playback.fps):null}:null;
}
export function diagnosticMediaSample(state,playback,now=Date.now(),directVideo,directSend){
  const {session,peers,stats,connectionStates,protectedSound}=state;
  if(!session||!Array.isArray(peers)||peers.length>64)return null;
  const host=session.role==='host';
  const self=peers.find(p=>p.id===session.selfId);
  const selected=peers.find(p=>p.id===state.selectedPeerId&&p.sharing&&p!==self);
  const ids=peers.filter(p=>p!==self&&(host||p.id===session.hostId)).map(p=>p.id);
  const fresh=new Map();
  let connected=0,recovering=!!state.controlLost;
  for(const id of ids){
    const sample=stats.get(id);
    const status=connectionStates.get(id)??sample?.state;
    if(['failed','disconnected','unreachable'].includes(status))recovering=true;
    if(status!=='connected')continue;
    connected++;
    const age=now-Date.parse(sample?.sampledAt);
    if(sample?.state==='connected'&&age>=0&&age<=8000)fresh.set(id,sample);
  }
  const rows=Array.from(fresh.values());
  const timing=protectedSound?.track?.readyState==='live'&&protectedSound.timing;
  return {role:host?'host':'guest',peers:ids.length,connected,sampled:rows.length,recovering,
    route:common(rows.map(route)),transport:common(rows.map(transport)),rttMs:metric(maximum(rows.map(s=>s.rttMs))),
    upKbps:metric(total(rows.map(s=>s.outgoingMbps)),10000000,1000),downKbps:metric(total(rows.map(s=>s.incomingMbps)),10000000,1000),
    availableKbps:metric(total(rows.map(s=>s.available).filter(n=>n>0)),10000000,.001),restarts:metric(total(rows.map(s=>s.attempts)),1000000),
    voice:audio(rows,'voice'),system:audio(rows,'system'),
    queue:timing?{peakMs:metric(timing.peakQueueMs),nativePeakMs:metric(timing.nativePeakQueueMs),
      underruns:metric(timing.underruns,1000000000),droppedMs:metric(timing.droppedMs,1000000000)}:null,
    inbound:selected?inbound(fresh.get(host?selected.id:session.hostId),selected.slot,playback,
      !host&&selected.id!==session.hostId?directVideo:undefined):null,
    outbound:self&&state.sharing?(!host&&directSend!==undefined?sendSample(directSend,true):
      outbound(rows.filter(s=>Date.parse(s.sampledAt)>=state.shareStarted),self)):null};
}
