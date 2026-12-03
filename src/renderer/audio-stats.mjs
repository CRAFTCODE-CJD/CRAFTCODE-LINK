// Actual outbound Opus payload rate, separate from the sender's configured
// cap and ICE estimate. Keep only the most recent counters for live senders.
export function outboundAudioSamples(report,history,active){
  const next=new Map(),samples=[],rows=new Map();
  for(const row of report.values()){
    if(row.type!=='outbound-rtp'||row.kind!=='audio'||!/^\d+$/.test(row.mid))continue;
    const track=active.get(row.mid);
    if(!track||!['voice','system'].includes(track.role)||!Number.isInteger(track.slot)||track.slot<0||track.slot>7||
       !Number.isFinite(row.timestamp)||!Number.isSafeInteger(row.bytesSent)||row.bytesSent<0)continue;
    const prior=rows.get(row.mid);
    // At most one report per live audio lane. If an engine exposes two
    // indistinguishable SSRC snapshots, don't invent a combined rate.
    if(!prior||row.timestamp>prior.row.timestamp)rows.set(row.mid,{row,track,ambiguous:false});
    else if(row.timestamp===prior.row.timestamp&&row.id!==prior.row.id)prior.ambiguous=true;
  }
  for(const [mid,{row,track,ambiguous}] of rows){
    if(ambiguous)continue;
    const prev=history.get(mid),same=prev&&prev.id===row.id&&prev.ssrc===row.ssrc;
    const elapsed=same&&row.timestamp-prev.timestamp;
    const bitrate=same&&elapsed>0&&elapsed<=10000&&row.bytesSent>=prev.bytes?
      Math.round(8000*(row.bytesSent-prev.bytes)/elapsed):null;
    next.set(mid,same&&elapsed<=0?prev:{id:row.id,ssrc:row.ssrc,timestamp:row.timestamp,bytes:row.bytesSent});
    samples.push({slot:track.slot,role:track.role,bitrate,cap:Number.isFinite(track.cap)&&track.cap>0?track.cap:null});
  }
  return {next,samples};
}
