// Standalone game connections bundle exactly one video track and its data
// channels. Use only their selected pair. No candidate objects, endpoints,
// peer IDs, URLs or implementation strings may escape the stats snapshot.
const bounded=(value,max,factor=1)=>Number.isFinite(value)&&value>=0?
  Math.min(max,Math.round(value*factor)):null;
const transportOf=value=>['udp','tcp','tls'].includes(value)?value:'unknown';

export function selectedGamePair(report){
  let selected;
  for(const stat of report.values()){
    if(stat.type!=='transport'||!stat.selectedCandidatePairId)continue;
    if(selected&&selected!==stat.selectedCandidatePairId)return null;
    selected=stat.selectedCandidatePairId;
  }
  if(!selected)return null;
  const pair=report.get(selected);
  return pair?.type==='candidate-pair'&&pair.id===selected&&
    (!pair.state||pair.state==='succeeded')?pair:null;
}

export function gamePath(report,pair,sender){
  if(!pair)return undefined;
  const local=report.get(pair.localCandidateId),remote=report.get(pair.remoteCandidateId);
  const localType=local?.type==='local-candidate'?local.candidateType:null;
  const remoteType=remote?.type==='remote-candidate'?remote.candidateType:null;
  const relay=localType==='relay'||remoteType==='relay';
  const direct=[localType,remoteType].every(t=>['host','srflx','prflx'].includes(t));
  const transport=local?.type==='local-candidate'?
    transportOf(localType==='relay'?local.relayProtocol:local.protocol):'unknown';
  const path={route:relay?'turn':direct?'direct':'unknown',transport,
    rttMs:bounded(pair.currentRoundTripTime,60000,1000)};
  if(sender){
    path.availableKbps=bounded(pair.availableOutgoingBitrate,10000000,.001);
    path.targetKbps=bounded(sender.targetBitrate,1000000,.001);
  }
  return path;
}

// Rebuild the allowlisted shape for IPC. The main process independently
// checks exact fields, ranges and types before accepting a recording.
export function gamePathFields(value,outbound=false){
  if(!value)return {};
  const path={route:['direct','turn'].includes(value.route)?value.route:'unknown',
    transport:transportOf(value.transport),rttMs:bounded(value.rttMs,60000)};
  if(outbound){
    path.availableKbps=bounded(value.availableKbps,10000000);
    path.targetKbps=bounded(value.targetKbps,1000000);
  }
  return {gamePath:path};
}

export function gamePathText(value,en){
  if(!value)return '';
  const {gamePath:p}=gamePathFields(value,true);
  const bits=(name,n)=>n===null?null:name+' '+(n/1000).toFixed(2)+(en?' Mbps':' Мбит/с');
  return [en?'Game connection':'Соединение игры',p.route==='turn'?'TURN':
    p.route==='direct'?(en?'Direct':'Напрямую'):null,
    p.transport==='unknown'?null:p.transport.toUpperCase(),
    p.rttMs===null?null:'RTT '+p.rttMs+(en?' ms':' мс'),
    bits(en?'Estimated uplink':'Оценка отдачи',p.availableKbps),
    bits(en?'Encoder target':'Цель кодировщика',p.targetKbps)].filter(Boolean).join(' · ');
}
