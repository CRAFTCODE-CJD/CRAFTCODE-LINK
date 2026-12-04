// CPU adaptation is independent of audio and network loss. A slow camera or
// forwarded screen must not force every other video on the link to 720p30.
// Prefer reducing workload progressively, retaining motion cadence first.
const stages=[
  {motion:[1080,60],detail:[1440,45]},
  {motion:[720,60],detail:[1080,35]},
  {motion:[540,45],detail:[720,30]},
  {motion:[360,30],detail:[540,20]},
];
const keyOf=row=>typeof row.mid==='string'&&/^\d{1,3}$/.test(row.mid)?row.mid:'default';
const heightOf=row=>Number.isFinite(row.sourceHeight)&&row.sourceHeight>=240?Math.min(2160,row.sourceHeight):null;

export function cadence(row){
  // Interval counters from WebRTC are preferred over instantaneous estimates.
  // A stale/frozen stats report must not advance a codec pressure controller.
  if(row.pipeline && !(row.pipeline.seconds>0))return null;
  const source=row.pipeline?.captureFps??row.sourceFps;
  const encoded=row.pipeline?.encodedFps??row.fps;
  const target=Math.min(source,row.fpsLimit??Infinity);
  if(!Number.isFinite(target)||!Number.isFinite(encoded)||encoded<0||target<12)return null;
  return {target,encoded};
}

export class CpuAdaptation{
  constructor(){this.senders=new Map();}
  clear(){const changed=[...this.senders.values()].some(s=>s.level>0);this.senders.clear();return changed;}
  sample(rows,activeMids){
    let changed=false,pressure=false;
    const seen=new Set();
    for(const row of rows.slice(0,32)){
      const key=keyOf(row);if(seen.has(key))continue;seen.add(key);
      const state=this.senders.get(key)||{level:0,bad:0,good:0,height:null};
      const old=state.level,oldHeight=state.height;state.height=heightOf(row)??state.height;
      const motion=cadence(row);
      // The low rate must be measured on the very same sender that reports
      // CPU limitation; static content and missing interval data are neutral.
      const limited=motion&&row.reason==='cpu'&&motion.encoded<motion.target*.72;
      const clean=motion&&row.reason==='none'&&motion.encoded>=motion.target*.88;
      pressure ||= !!limited;
      state.bad=limited?state.bad+1:0;state.good=clean?state.good+1:0;
      if(state.bad>=3&&state.level<stages.length){state.level++;state.bad=state.good=0;}
      else if(state.good>=5&&state.level>0){state.level--;state.bad=state.good=0;}
      state.bad=Math.min(state.bad,3);state.good=Math.min(state.good,5);
      changed ||= old!==state.level||state.level>0&&oldHeight!==state.height;
      this.senders.set(key,state);
    }
    const active=Array.isArray(activeMids)?new Set(activeMids.map(String)):null;
    for(const [key,state] of this.senders)if(!seen.has(key)){
      if(active?.has(key)){state.bad=state.good=0;continue;}
      changed ||= state.level>0;this.senders.delete(key);
    }
    return {changed,pressure};
  }
  limit(content,mid){
    const state=mid===undefined?[...this.senders.values()].sort((a,b)=>b.level-a.level)[0]:this.senders.get(String(mid));
    if(!state?.level)return {height:0,fps:60};
    const detail=content==='detail';
    let [height,fps]=stages[state.level-1][detail?'detail':'motion'];
    // On a smaller source an absolute ceiling could be a no-op. Use a
    // proportional workload reduction while avoiding tiny, unreadable frames.
    if(state.height){
      const ratio=detail?[1,.8,.65,.5][state.level-1]:[.75,.5,.4,.3][state.level-1];
      height=Math.min(height,Math.max(240,Math.floor(state.height*ratio/2)*2));
    }
    return {height,fps};
  }
}
