import assert from 'node:assert/strict';
import test from 'node:test';
import {LinkQuality} from '../src/renderer/link-quality.mjs';
import {videoSamples,activeOutboundVideo,activeVideoRows} from '../src/renderer/video-stats.mjs';
import {roomReport} from '../src/renderer/diagnostics.mjs';
import {outboundAudioSamples} from '../src/renderer/audio-stats.mjs';

const clean = {available:12e6,active:1,video:[{reason:'none',fractionLost:0,sourceFps:60,fps:24}]};
const weak = {...clean,available:1.1e6,rttMs:130,video:[{reason:'bandwidth',fractionLost:.07,sourceFps:60,fps:14}]};
function constrained() {
  const q=new LinkQuality();
  q.sample({...clean,pairId:'old',rttMs:8});
  for(let i=0;i<3;i++)q.sample({...weak,pairId:'old'});
  assert.equal(q.limits('motion').height,540);
  return q;
}
test('selected ICE pair changes with cap preserved until stable high-latency path carries media',()=>{
  const q=constrained();
  q.sample({...clean,rttMs:120,pairId:'new'});
  assert.equal(q.limits('motion').height,540);
  assert.equal(q.baseRtt,120);
  for(let i=0;i<12;i++)q.sample({...clean,rttMs:122,pairId:'new'});
  assert.equal(q.limits('motion').height,0);
});
test('VPN below same ICE pair can restore quality, including while sender caps its own FPS',()=>{
  const q=constrained();
  for(let i=0;i<7;i++)q.sample({...clean,pairId:'old',rttMs:120});
  assert.equal(q.baseRtt,8);
  for(let i=0;i<18;i++)q.sample({...clean,pairId:'old',rttMs:120+i%3,video:[{...clean.video[0],reason:'bandwidth'}]});
  assert.equal(q.baseRtt,120);
  assert.equal(q.limits('motion').height,0);
});
test('unstable delay, receiver pressure, low capacity and missing ICE reports do not explain away congestion',()=>{
  for(const variant of [{receiverPressure:true},{available:1e6},{available:0},{fluctuate:true},{video:weak.video}]){
    const q=constrained();
    for(let i=0;i<60;i++)q.sample({...clean,...variant,rttMs:variant.fluctuate && i%2?190:120});
    assert.equal(q.baseRtt,8); assert(q.limits('motion').height>0);
  }
});
function meter(){
  const s={kind:'video',type:'inbound-rtp',id:'rx',mid:'1',ssrc:77,timestamp:0,
    packetsLost:0,packetsReceived:0,freezeCount:0,totalFreezesDuration:0,bytesReceived:1,framesDecoded:1};
  let history=new Map();
  function tick(changes={}){
    s.timestamp+=2000;s.framesDecoded+=60;s.packetsReceived+=100;
    Object.assign(s,changes);
    const res=videoSamples(new Map([[s.id,s]]),history);history=res.next;
    return res.samples[0];
  }
  return {s,tick,history:()=>history};
}
test('one live outbound row per enabled sender; old codec row never supplies stale recovery or loss evidence',()=>{
  const rows=[
    {mid:'1',direction:'out',codec:'VP8',mbps:0,sourceFps:60,fractionLost:.4,pipeline:{seconds:2,encodedFps:0}},
    {mid:'1',direction:'out',codec:'H264',mbps:8,sourceFps:60,fractionLost:0,pipeline:{seconds:2,encodedFps:56}},
    {mid:'4',direction:'out',codec:'VP8',mbps:1,pipeline:{seconds:2,encodedFps:28}},
    {mid:'7',direction:'out',codec:'VP8',mbps:1,pipeline:{seconds:2,encodedFps:28}},
    {mid:'1',direction:'in',codec:'VP9',mbps:10,pipeline:{seconds:2,encodedFps:60}}
  ];
  const result=activeOutboundVideo(rows,new Map([['1',60],['4',30]]));
  assert.deepEqual(result.map(r=>[r.mid,r.codec,r.fpsLimit]),[['1','H264',60],['4','VP8',30]]);
  assert.equal(result[0].fractionLost,0);assert.equal(rows[1].fpsLimit,undefined);
  assert.deepEqual(activeOutboundVideo([rows[0],{...rows[1],mbps:0,pipeline:{seconds:null,encodedFps:null}}],new Map([['1',60]])),[],
    'ambiguous no-progress codec handoff cannot supply old receiver loss');
});
test('receiver display and forwarding use actual progressing encoding rather than inactive codec history',()=>{
  const rows=[
    {mid:'1',direction:'in',codec:'VP8',height:360,mbps:0,fps:0,pipeline:{seconds:2,decodedFps:0}},
    {mid:'1',direction:'in',codec:'H264',height:1440,mbps:4,fps:57,pipeline:{seconds:2,decodedFps:57}},
    {mid:'4',direction:'in',codec:'VP8',height:720,mbps:2,fps:28,pipeline:{seconds:2,decodedFps:28}},
  ];
  assert.deepEqual(activeVideoRows(rows,'in').map(r=>[r.mid,r.height]),[['1',1440],['4',720]]);
  assert.deepEqual(activeVideoRows([rows[0],{...rows[1],mbps:null,pipeline:{seconds:null,decodedFps:null}}],'in'),[]);
  assert.deepEqual(activeVideoRows([rows[0]],'in'),[rows[0]],'a single static/stalled stream remains visible in diagnostics');
});
test('reception uses up to 60 seconds of packet deltas and completed freezes, independent of lifetime totals',()=>{
  const {s,tick,history}=meter();
  assert.equal(tick().recent,null);
  let v=tick({packetsLost:20,freezeCount:2,totalFreezesDuration:1.25});
  assert.deepEqual(v.recent,{seconds:2,lost:20,lossPct:100*20/120,freezes:2,freezeSeconds:1.25});
  for(let i=0;i<30;i++)v=tick();
  assert.equal(v.recent.seconds,60);assert.equal(v.recent.lossPct,0);assert.equal(v.recent.freezes,0);
  assert.equal(v.lost,20);assert.equal(v.freezes,2);
  for(let i=0;i<900;i++)tick({timestamp:s.timestamp+4});
  assert(history().get('rx').window.length<=61);
});
test('receiver restart, source change, sleep and missing fields yield a new or unavailable measurement',()=>{
  const {tick}=meter();tick();tick();
  assert.equal(tick({ssrc:42}).recent,null);
  tick();assert.equal(tick({packetsReceived:1,freezeCount:0}).recent,null);
  tick();assert.equal(tick({timestamp:300000}).recent,null);
  assert.equal(tick({freezeCount:undefined,packetsLost:undefined}).recent.lossPct,null);
});
test('polling a previous receiver report does not count one burst of loss repeatedly',()=>{
  const tx={kind:'video',type:'outbound-rtp',id:'tx',mid:'1',ssrc:12,remoteId:'rr',mediaSourceId:'source',
    timestamp:2000,framesEncoded:50,bytesSent:10000,frameHeight:180,targetBitrate:165000};
  const rr={id:'rr',type:'remote-inbound-rtp',timestamp:1800,fractionLost:0.18};
  const report=new Map([['tx',tx],['rr',rr],['source',{width:1280,height:720,framesPerSecond:30}]]);
  let history=new Map();
  const tick=()=>{
    const result=videoSamples(report,history);
    history=result.next;
    return result.samples[0];
  };
  const initial=tick();
  assert.equal(initial.fractionLost,0.18);
  assert.deepEqual([initial.sourceWidth,initial.sourceHeight,initial.height,initial.targetBitrate],[1280,720,180,165000]);
  tx.timestamp+=2000;
  assert.equal(tick().fractionLost,null);
  rr.timestamp=3900;rr.fractionLost=0;
  assert.equal(tick().fractionLost,0);
  tx.timestamp+=60000;tx.framesEncoded+=60;rr.timestamp+=1000;
  const afterSleep=tick();
  assert.equal(afterSleep.fractionLost,null);
  assert.equal(afterSleep.fps,null);
  assert.equal(afterSleep.mbps,null);
});
test('report shows recent reception and current playback dimensions separately from lifetime counters',()=>{
  const {tick}=meter();tick();
  const v=tick({frameWidth:1280,frameHeight:720,packetsLost:2,freezeCount:1,totalFreezesDuration:0.6});
  const text=roomReport({environment:{},selectedPeerId:'host',outputLatency:0.042,session:{selfId:'me',hostId:'host',role:'guest'},
    peers:[{id:'me',slot:1},{id:'host',slot:0,sharing:true}],stats:new Map([['host',{video:[v],inbound:[{slot:0,estimatedScreenSkewMs:-17}]}]])});
  assert.match(text,/звук минус видео · слот 0 · -17 мс/);
  assert.match(text,/Устройство вывода · оценка задержки звука 42 мс/);
  assert.match(text,/1280×720/);assert.match(text,/За последние 2 с · потеряно пакетов 2 \(2.0%\) · замираний 1 · время замираний 0.6 с/);
  assert.match(text,/За весь поток · потери пакетов 2/);
});
test('nine hours of two-second samples keep bounded per-stream history and expire departed SSRCs',()=>{
  const input=new Map();
  for(const [i,mid] of ['1','4','7'].entries())input.set(mid,{
    id:mid,mid,ssrc:i+1,kind:'video',type:'inbound-rtp',timestamp:0,
    bytesReceived:1,framesDecoded:1,packetsReceived:0,packetsLost:0,freezeCount:0,totalFreezesDuration:0});
  let history=new Map();
  for(let n=0;n<9*3600/2;n++){
    for(const row of input.values()){
      row.timestamp+=2000;row.framesDecoded+=60;row.bytesReceived+=750000;row.packetsReceived+=600;
      if(n%300===0)row.packetsLost+=2;
    }
    const result=videoSamples(input,history);history=result.next;
    assert.equal(history.size,input.size);
    for(const v of result.samples){
      assert(history.get(v.mid).window.length<=31);
      if(n>=30)assert.equal(v.recent.seconds,60);
    }
    if(n===8000)input.delete('7');
  }
});

test('room diagnostics distinguish the forwarded source profile, encoder target and actual picture',()=>{
  const state={environment:{},session:{role:'host',selfId:'host'},
    peers:[{id:'host',slot:0},{id:'source',slot:1},{id:'viewer',slot:2}],
    media:{endpoints:new Map([['source',{shareProfile:{fps:30,bitrate:4000000}}]])},
    stats:new Map([['viewer',{video:[{mid:'4',direction:'out',width:320,height:180,fps:21,mbps:.6,
      sourceWidth:1280,sourceHeight:720,sourceFps:30,targetBitrate:620000}],inbound:[]}]])};
  const report=roomReport(state);
  assert.match(report,/320×180 · 21.0 FPS/);
  assert.match(report,/Источник 1280×720 · 30.0 FPS · настройки до адаптации 30 FPS \/ 4.0/);
  assert.match(report,/Целевой битрейт кодировщика · 0.62/);
});

test('room diagnostics report a bounded estimated audio budget and a strict voice-pressure flag',()=>{
  const sample={video:[],inbound:[],audioReserveBps:560000,voicePressure:true};
  const state={environment:{},session:{role:'host',selfId:'host'},peers:[{id:'host',slot:0},{id:'viewer',slot:1}],
    stats:new Map([['viewer',sample]])};
  assert.match(roomReport(state),/Расчётный резерв полосы для звука · 560 кбит\/с/);
  assert.match(roomReport(state),/Голос: получен сигнал ухудшения воспроизведения/);
  sample.audioReserveBps=Infinity;sample.voicePressure='true';
  assert.doesNotMatch(roomReport(state),/Расчётный резерв полосы|Голос: получен сигнал/);
});

test('outgoing audio payload bitrate requires a live sender and fresh counter intervals',()=>{
  const row={type:'outbound-rtp',kind:'audio',mid:'2',id:'audio',ssrc:1,timestamp:1000,bytesSent:12000};
  const active=new Map([['2',{role:'system',slot:0,cap:192000}]]);
  let r=outboundAudioSamples([row],new Map(),active);
  assert.deepEqual(r.samples,[{role:'system',slot:0,bitrate:null,cap:192000}]);
  row.timestamp=3000;row.bytesSent+=32000;r=outboundAudioSamples([row],r.next,active);
  assert.equal(r.samples[0].bitrate,128000);
  r=outboundAudioSamples([row],r.next,active);assert.equal(r.samples[0].bitrate,null,'stale reports are unavailable');
  r=outboundAudioSamples([{...row,timestamp:1500,bytesSent:18000}],r.next,active);
  assert.equal(r.samples[0].bitrate,null);assert.equal(r.next.get('2').timestamp,3000);
  row.timestamp=5000;row.ssrc=2;row.bytesSent=100;r=outboundAudioSamples([row],r.next,active);
  assert.equal(r.samples[0].bitrate,null,'replaced RTP source does not inherit old counters');
  assert.deepEqual(outboundAudioSamples([row,{...row,id:'duplicate'}],r.next,active).samples,[]);
  assert.deepEqual(outboundAudioSamples([row],r.next,new Map()).samples,[]);
});

test('report distinguishes receiver time stretch, native buffer floor and actual sender rate',()=>{
  const sample={available:310000,video:[],inbound:[],systemPressure:true,
    audio:[{mid:'2',concealedPct:8.9,jitterMs:15,bufferMs:488.1,targetMs:400,minimumMs:80,
      intervalSeconds:2,acceleratedPct:3.25,deceleratedPct:1.75,lostPackets:1,discardedPackets:4,concealmentEvents:8}],
    audioTx:[{role:'system',slot:0,bitrate:102000,cap:192000}]};
  const state={environment:{},session:{role:'host',selfId:'host'},peers:[{id:'host',slot:0},{id:'viewer',slot:1}],
    stats:new Map([['viewer',sample]])};
  const report=roomReport(state);
  assert.match(report,/доступной отдачи этого ПК 0.31 Мбит\/с/);
  assert.match(report,/Цель буфера 400.0 мс · сетевой минимум 80.0 мс/);
  assert.match(report,/ускорение 3.25% · замедление 1.75%/);
  assert.match(report,/Потери аудиопакетов 1 · отброшено 4 · событий маскирования 8/);
  assert.match(report,/Звук экрана: получен сигнал ухудшения воспроизведения/);
  assert.match(report,/полезный битрейт 102 кбит\/с · лимит 192 кбит\/с/);
  assert.doesNotMatch(report,/ограничено видео|Приоритет звука экрана/);
  sample.audio[0]={mid:'2',concealedPct:null,targetMs:null,acceleratedPct:NaN};
  assert.doesNotMatch(roomReport(state),/Цель буфера|коррекция темпа:|Потери аудиопакетов/);
});

test('capture diagnostics separate worklet starvation duration from helper and worklet overflow',()=>{
  const state={environment:{},session:{role:'host',selfId:'h'},peers:[{id:'h',slot:0}],stats:new Map(),
    protectedSound:{track:{readyState:'live'},timing:{peakQueueMs:31,underruns:3,droppedMs:12,underrunMs:48,
      nativePeakQueueMs:30,nativeDroppedMs:18,clockCorrectionPpm:-920,reservoirTargetMs:34}}};
  const report=roomReport(state);
  assert.match(report,/Опустошения очереди за трансляцию · 3 · пропущено при переполнении 12 мс/);
  assert.match(report,/Целевой запас PCM перед кодированием · 34 мс/);
  assert.match(report,/Заполнение без новых PCM за трансляцию · 48 мс/);
  assert.match(report,/Очередь помощника захвата, пик за секунду · 30 мс · пропущено при переполнении 18 мс/);
  assert.match(report,/Плавная коррекция темпа захвата · -920 ppm/);
});

test('capture diagnostics expose optional aggregated WASAPI counters without inventing timestamps',()=>{
  const timing={peakQueueMs:30,underruns:0,droppedMs:0,wasapi:{mmcssActive:1,packetCount:234,
    discontinuityCount:2,timestampErrorCount:1,positionSamples:230,positionGapFrames:960,
    clockSamples:231,clockBackstepCount:1,writePeakUs:12750,slowWriteCount:3}};
  const state={environment:{},session:{role:'host',selfId:'h'},peers:[{id:'h',slot:0}],stats:new Map(),
    protectedSound:{track:{readyState:'live'},timing}};
  const report=roomReport(state);
  assert.match(report,/Планировщик звука Windows \(MMCSS\) · включён/);
  assert.match(report,/Сигналы разрывов WASAPI · 2 · ошибок меток времени 1 · пакетов захвата 234/);
  assert.match(report,/Позиция захвата · проверено переходов 230 · суммарный положительный разрыв позиции 20 мс/);
  assert.match(report,/Часы захвата \(QPC\) · проверено переходов 231 · обратных скачков 1/);
  assert.match(report,/Запись PCM в канал помощника · пиковое ожидание за трансляцию 12.8 мс · записей от 10 мс 3/);
  timing.wasapi.positionSamples=0;timing.wasapi.clockSamples=0;timing.wasapi.mmcssActive=0;
  assert.match(roomReport(state),/Планировщик звука Windows \(MMCSS\) · недоступен/);
  assert.match(roomReport(state),/Позиция захвата · нет данных/);
  assert.match(roomReport(state),/Часы захвата \(QPC\) · нет данных/);
  timing.wasapi.packetCount='invalid';
  assert.doesNotMatch(roomReport(state),/Сигналы разрывов WASAPI|MMCSS|QPC|канал помощника/);
  delete timing.wasapi;
  assert.doesNotMatch(roomReport(state),/Сигналы разрывов WASAPI|MMCSS|QPC|канал помощника/);
});
