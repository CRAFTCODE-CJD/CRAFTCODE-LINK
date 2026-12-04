import {tr} from './locale.mjs';
import {videoImplementation} from './video-stats.mjs';
const numeric = value => Number.isFinite(value) && value >= 0;
const number = new Intl.NumberFormat('ru', {maximumFractionDigits: 1});
export function videoFormat(width, height, fps) {
  const fields = [];
  if (width > 0 && height > 0) fields.push(width + ' × ' + height);
  if (numeric(fps)) fields.push(number.format(fps) + ' FPS');
  return fields.join(' · ');
}
export function localCaptureFormat(settings, slot, stats, started, now = Date.now()) {
  const mid = String(slot * 3 + 1);
  let latest = -Infinity, source;
  for (const sample of stats.values()) {
    const time = Date.parse(sample.sampledAt);
    if (!(time >= started && time >= now - 8000 && time > latest) || sample.state !== 'connected') continue;
    const video = sample.video?.find(v => v.direction === 'out' && String(v.mid) === mid && numeric(v.sourceFps));
    if (video) { latest = time; source = video; }
  }
  if (source) return videoFormat(source.sourceWidth || settings.width, source.sourceHeight || settings.height, source.sourceFps);
  return [videoFormat(settings.width, settings.height), numeric(settings.frameRate) ? '≤ ' + number.format(settings.frameRate) + ' FPS' : ''].filter(Boolean).join(' · ');
}
export function outgoingScreens(peers, session, stats, started, now = Date.now()) {
  const own = peers.find(p => p.id === session?.selfId);
  if (!own) return [];
  const mid = String(own.slot * 3 + 1);
  const endpoints = peers.filter(p => p.id !== own.id && (session.role === 'host' || p.id === session.hostId));
  return endpoints.map(p => {
    const sample = stats.get(p.id), time = Date.parse(sample?.sampledAt);
    const recent = time >= started && now-time <= 8000;
    const video = recent && sample.state === 'connected' && sample.video?.find(v => v.direction === 'out' && String(v.mid) === mid);
    let value = tr('Ожидаем отправку…');
    if (video && numeric(video.mbps)){
      value = video.mbps > 0 ? [videoFormat(video.width,video.height,video.fps), number.format(video.mbps)+tr(' Мбит/с')].filter(Boolean).join(' · ') : tr('Новых видеоданных пока нет');
    } else if (recent && ['failed','disconnected','closed'].includes(sample.state)) value = tr('Связь прервана');
    const encoder=video?.mbps>0?videoImplementation(video.encoder):null;
    const power=video?.mbps>0&&typeof video.pipeline?.powerEfficient==='boolean'?video.pipeline.powerEfficient:null;
    return {name:p.name, value,encoder:encoder==='other'?tr('другой'):encoder,...(power===null?{}:{powerEfficient:power})};
  });
}

const frameCount=value=>Number.isSafeInteger(value)&&value>=0;
// HTMLVideoElement's counters include frames that would have been displayed
// and frames dropped before decode or due to display deadlines. Their
// difference estimates this player's playout, not the physical refresh rate.
export function playbackCounters(player){
  try{
    const quality=player?.getVideoPlaybackQuality?.();
    if(frameCount(quality?.totalVideoFrames)&&frameCount(quality?.droppedVideoFrames)&&quality.droppedVideoFrames<=quality.totalVideoFrames)
      return {total:quality.totalVideoFrames,dropped:quality.droppedVideoFrames};
  }catch{}
  return null;
}

// Sample at the existing room stats cadence (no extra frame-rate timer).
// Keep only one selected player and reset on visibility/source changes.
export function playbackProbe(clock=()=>performance.now()){
  let player,track,slot,baseline,value,sampledAt;
  function reset(){player=track=slot=baseline=value=sampledAt=null;}
  function matches(p,t,s){return player===p&&track===t&&slot===s;}
  function active(p,t,s,visible){
    return !!visible&&!!t&&t.readyState!=='ended'&&p?.readyState>=2&&p.paused!==true&&Number.isInteger(s)&&s>=0&&s<=7;
  }
  function snapshot(p,t,s,visible){
    if(!active(p,t,s,visible)||!matches(p,t,s))return null;
    const age=clock()-sampledAt;
    return value&&age>=0&&age<=8000?value:null;
  }
  function sample(p,t,s,visible){
    if(!active(p,t,s,visible)){reset();return null;}
    if(!matches(p,t,s)){reset();player=p;track=t;slot=s;}
    const now=clock();
    if(!Number.isFinite(now)){reset();return null;}
    const elapsed=baseline?now-baseline.time:null;
    if(elapsed!==null&&elapsed>=0&&elapsed<1000)return snapshot(p,t,s,visible);
    const current=playbackCounters(p);
    if(!current){baseline=value=sampledAt=null;return null;}
    value=null;
    if(baseline&&elapsed>=1000&&elapsed<=10000&&current.total>=baseline.total&&current.dropped>=baseline.dropped){
      const total=current.total-baseline.total,dropped=current.dropped-baseline.dropped;
      if(dropped<=total)value={slot:s,fps:(total-dropped)*1000/elapsed,dropped,seconds:elapsed/1000};
    }
    baseline={...current,time:now};sampledAt=now;
    return value;
  }
  return {sample,snapshot,reset};
}
