'use strict';
// Deliberately offline. Accept two explicit, unmodified v1 ZIPs. Do not scan
// profiles, extract paths, print provided text or assume the clocks agree.
const fs=require('node:fs/promises');
const path=require('node:path');
const {crc32}=require('node:zlib');
const {fromBufferPromise}=require('yauzl');
const reports=require('../src/diagnostic-reports/reports.cjs');

const limits={'README_RU.txt':8192,'events.jsonl':reports.MAX,'summary.json':8192,'manifest.json':8192,'SHA256SUMS.txt':1024};
const usage='node scripts/compare-diagnostics.cjs A.zip B.zip [--same-turn | --markers=1:1 [--max-gap-ms=2000]] [--json]';
class InputError extends Error{}
function check(ok){if(!ok)throw Error('Invalid diagnostic ZIP');}
function options(argv){
  const [a,b,...rest]=argv;
  if(!a||!b||[a,b].some(s=>s.startsWith('-')))throw new InputError(usage);
  const out={files:[a,b]};
  for(const arg of rest){
    const marks=/^--markers=([1-9]\d{0,4}):([1-9]\d{0,4})$/.exec(arg);
    const bound=/^--max-gap-ms=(\d{1,5})$/.exec(arg);
    if(marks&&!out.markers)out.markers=marks.slice(1).map(Number);
    else if(arg==='--same-turn'&&!out.sameTurn)out.sameTurn=true;
    else if(bound&&out.gap==null&&Number(bound[1])<=60000)out.gap=Number(bound[1]);
    else if(arg==='--json'&&!out.json)out.json=true;
    else throw new InputError(usage);
  }
  if(out.gap!=null&&!out.markers||out.sameTurn&&out.markers)throw new InputError(usage);
  return out;
}
async function localBuffer(filename){
  const file=path.resolve(filename);
  for(const value of [filename,file]){
    check(!/^[\\/]{2}|^[a-z][a-z0-9+.-]*:\/\//i.test(value)&&!value.includes('\0'));
    check(!value.replace(/^[a-z]:[\\/]/i,'').includes(':'));
  }
  // Reject junctions and links in each parent before descending.
  let parent=path.parse(file).root;
  for(const item of path.relative(parent,path.dirname(file)).split(path.sep).filter(Boolean)){
    parent=path.join(parent,item);
    const stat=await fs.lstat(parent);
    check(stat.isDirectory()&&!stat.isSymbolicLink());
  }
  return reports.inspectExport(file);
}
async function readZip(bytes){
  const end=bytes.length-22;
  check(end>0&&bytes.readUInt32LE(end)===0x06054b50&&bytes.readUInt16LE(end+20)===0);
  const zip=await fromBufferPromise(bytes,{strictFileNames:true,validateEntrySizes:true});
  try{
    const names=Object.keys(limits),files=Object.create(null);
    const table=zip.readEntryCursor;
    check(zip.entryCount===names.length&&!zip.comment&&table+bytes.readUInt32LE(end+12)===end);
    let next=0,i=0;
    for await(const entry of zip.eachEntry()){
      const name=names[i++];
      check(name===entry.fileName&&entry.fileNameRaw.equals(Buffer.from(name))&&!entry.extraFieldLength&&!entry.fileCommentLength);
      check(entry.generalPurposeBitFlag===0&&entry.compressionMethod===8&&entry.externalFileAttributes===0&&entry.internalFileAttributes===0);
      check(entry.relativeOffsetOfLocalHeader===next&&entry.uncompressedSize>0&&entry.uncompressedSize<=limits[name]);
      const local=await zip.readLocalFileHeaderPromise(entry);
      check(local.fileName.equals(entry.fileNameRaw)&&local.extraFieldLength===0);
      for(const field of ['generalPurposeBitFlag','compressionMethod','uncompressedSize','compressedSize','crc32'])check(local[field]===entry[field]);
      next=local.fileDataStart+entry.compressedSize;
      check(next<=table);
      const stream=await zip.openReadStreamPromise(entry);
      let length=0;
      const chunks=[];
      for await(const chunk of stream){
        length+=chunk.length;
        check(length<=entry.uncompressedSize);
        chunks.push(chunk);
      }
      const data=Buffer.concat(chunks);
      check(length===entry.uncompressedSize&&crc32(data)===entry.crc32);
      files[name]=data;
    }
    check(next===table&&zip.readEntryCursor===end);
    return await reports.verifyArchiveFiles(files);
  }finally{zip.close();}
}
function* events(data){
  let start=0;
  while(start<data.length){
    const end=data.indexOf(10,start);
    check(end>=0);
    yield JSON.parse(data.subarray(start,end).toString('utf8'));
    start=end+1;
  }
}
function distribution(values){
  if(!values.length)return null;
  values.sort((a,b)=>a-b);
  const q=p=>values[Math.ceil(p*values.length)-1];
  return {count:values.length,p50:q(.50),p95:q(.95),p99:q(.99)};
}
function overview(report){
  const inRoutes=new Set(),outRoutes=new Set();
  const delivery={retries:0,expired:0,outOfOrder:0};
  const recovery={renderer:0,gpu:0,unresponsive:0,responsive:0,manual:0};
  const devices={accepted:0,mappedPad:0,text:0};
  let windows=0;
  const heartbeat=[],rtt=[],gameIn=[],gameOut=[],marks=[],roles=new Set(),routes=new Set();
  let min=Infinity,max=-Infinity;
  for(const row of events(report.events)){
    const time=Date.parse(row.tsUtc),anchor=time-row.monotonicMs;
    min=Math.min(min,anchor);max=Math.max(max,anchor);
    const f=row.fields;
    if(row.event==='diagnostics.marker')marks.push({number:marks.length+1,kind:f.markerKind,atMs:row.monotonicMs,time});
    if(row.event==='ui.recovery')recovery[f.state]++;
    if(row.event==='play.device'){
      devices.accepted++;
      if(f.mappedPad)devices.mappedPad++;
      if(f.text)devices.text++;
    }
    if(row.event==='play.delivery'){
      windows++;
      for(const field of Object.keys(delivery))delivery[field]+=f[field];
    }
    if(row.event==='play.response')heartbeat.push(f.heartbeatMs);
    if(row.event==='media.sample'){
      roles.add(f.role);routes.add(f.route);
      if(f.inbound?.gamePath)inRoutes.add(f.inbound.gamePath.route);
      if(f.outbound?.gamePath)outRoutes.add(f.outbound.gamePath.route);
      if(f.rttMs!==null)rtt.push(f.rttMs);
      if(Number.isFinite(f.inbound?.gamePath?.rttMs))gameIn.push(f.inbound.gamePath.rttMs);
      if(Number.isFinite(f.outbound?.gamePath?.rttMs))gameOut.push(f.outbound.gamePath.rttMs);
    }
  }
  const {complete,elapsedMs,eventCount,dropped}=report.info;
  return {marks,summary:{version:report.meta.version,complete,elapsedMs,eventCount,dropped,clockVariationMs:max-min,
    roles:[...roles],routes:[...routes],rttMs:distribution(rtt),heartbeatMs:distribution(heartbeat),delivery:windows?delivery:null,markerCount:marks.length,
    ...(Object.values(recovery).some(Boolean)&&{recovery}),
    ...(devices.accepted&&{devices}),
    gameVideoInRoutes:[...inRoutes],gameVideoOutRoutes:[...outRoutes],
    gameVideoInRttMs:distribution(gameIn),gameVideoOutRttMs:distribution(gameOut),
    markers:marks.slice(0,20).map(({number,kind,atMs})=>({number,kind,atMs}))}};
}
function context(report,marker){
  const before=[],after=[];
  let total=0;
  for(const row of events(report.events)){
    const deltaMs=row.monotonicMs-marker.atMs;
    if(deltaMs < -6000||deltaMs>6000)continue;
    if(!['ui.window','ui.recovery','network.change','room.state','play.grant.transition','play.device','play.host','play.status','diagnostics.marker','media.sample'].includes(row.event))continue;
    const f=row.fields;
    const info=row.event==='media.sample'?{role:f.role,route:f.route,recovering:f.recovering,rttMs:f.rttMs,
      ...(f.inbound?.gamePath&&{gameVideoIn:f.inbound.gamePath}),
      ...(f.outbound?.gamePath&&{gameVideoOut:f.outbound.gamePath}),
      receivedFps:f.inbound?.fps??null,sentFps:f.outbound?.fps??null,voiceBufferMs:f.voice.bufferMs,
      streamBufferMs:f.system.bufferMs,queueMs:f.queue?.peakMs??null}:f;
    const note={deltaMs,event:row.event,info};
    // Keep only nearby rows in long event bursts. Never include a raw event
    // envelope, file path, wall-clock timestamp or session/instance IDs.
    if(deltaMs<0){before.push(note);if(before.length>12)before.shift();}
    else if(after.length<12)after.push(note);
    total++;
  }
  return {number:marker.number,kind:marker.kind,omitted:total-before.length-after.length,events:[...before,...after]};
}
function align(sides,opt){
  const unknown={mode:'independent',offsetBMinusAMs:null,uncertaintyMs:null};
  if(!opt.markers)return unknown;
  const [a,b]=sides.map((s,i)=>s.marks[opt.markers[i]-1]);
  if(!a||!b||a.kind!==b.kind)throw new InputError('Укажите по одной существующей отметке одинакового типа из каждого отчёта.');
  // The caller supplies the maximum time between the two recorded marks.
  // Leave the uncertainty unknown otherwise. This only describes the marker,
  // not a clock calibration for other points (wall time may jump locally).
  const offset=b.time-a.time;
  const uncertaintyMs=opt.gap==null?null:opt.gap+2;
  return {mode:'manual',offsetBMinusAMs:offset,uncertaintyMs,
    rangeMs:uncertaintyMs===null?null:[offset-uncertaintyMs,offset+uncertaintyMs],
    maxGapAssumedMs:opt.gap??null};
}
// v1 deliberately has no shared identifier. The operator must independently
// know these are the two participants in the same single grant. Reject traces
// that do not contain the whole uninterrupted activation on both sides.
function turnSample(report){
  // Keep the rounded interval endpoints and their difference exact on input
  // from outside the application as well as on ordinary short recordings.
  if(!report.info.complete||report.info.dropped||!Number.isSafeInteger(2*(report.info.elapsedMs+2)))return null;
  const phases=['none','offered','waiting','starting','active'];
  let game,status,turn,step=0;
  for(const {event,fields:f,monotonicMs:at} of events(report.events)){
    if(event==='play.host')game=f;
    if(event==='play.status')status=f;
    if(turn?.end!=null){
      if(event==='play.grant.transition'&&(f.slot!==turn.slot||f.mode!==turn.mode||!['paused','none'].includes(f.to)))return null;
      if(event==='play.response'&&(turn.role!=='host'||f.slot!==turn.slot))return null;
      continue;
    }
    if(turn&&(game.phase!==turn.phase||game.role!==turn.role||status.peers!==1||
       turn.role==='host'&&!status.sharing||event==='network.change'||event==='room.state'&&!f.connected))return null;
    if(event==='play.grant.transition'){
      if(!turn){
        if(!['local','live'].includes(game?.phase)||!['host','guest'].includes(game.role)||
           status?.peers!==1||game.role==='host'&&!status.sharing)return null;
        turn={slot:f.slot,mode:f.mode,role:game.role,phase:game.phase};
      }
      if(f.slot!==turn.slot||f.mode!==turn.mode||f.reason!=='none'||
         f.from!==phases[step]||f.to!==phases[step+1])return null;
      step++;
      if(f.to==='starting')turn.start=at;
      if(f.to==='active'&&turn.role==='guest')turn.end=at;
    }else if(event==='play.response'){
      if(turn?.role!=='host'||f.slot!==turn.slot||phases[step]!=='active')return null;
      turn.end=at;
    }
  }
  return turn?.end==null?null:turn;
}
function alignTurn(reports){
  const [a,b]=reports.map(turnSample);
  if(!a||!b||a.role===b.role||a.phase!==b.phase||a.slot!==b.slot||a.mode!==b.mode)
    throw new InputError('Нужны полные отчёты без пропусков об одной выдаче управления на двоих, с первым откликом у ведущего.');
  const first=a.role==='host',[host,guest]=first?[a,b]:[b,a];
  // In PlaySession, the host logs "starting" before handling "ready" and
  // sending its first pulse. The guest logs "active" on receipt, before it
  // can echo that pulse. Only then can the host log its first play.response.
  // Use event times, never the smoothed heartbeat value or wall clock.
  // DiagnosticsManager floors both local monotonic clocks to whole ms.
  const low=guest.end-(host.end+1),high=guest.end+1-host.start;
  const [min,max]=first?[low,high]:[-high,-low];
  return {mode:'same-turn',hostSide:first?'A':'B',guestActiveAtMs:guest.end,
    hostWindowMs:[host.start,host.end+1],offsetBMinusAMs:null,
    monotonicBMinusARangeMs:[min,max],uncertaintyMs:(max-min)/2};
}
async function compare(argv){
  const opt=options(argv),reports=[];
  for(const filename of opt.files){
    try{reports.push(await readZip(await localBuffer(filename)));}
    catch{throw new InputError('Отчёт '+(reports.length?'B':'A')+' недоступен или не прошёл проверку ZIP и журнала LINK.');}
  }
  if(reports[0].meta.sessionId===reports[1].meta.sessionId)throw new InputError('Выбран один и тот же сеанс. Нужны два независимых отчёта.');
  const sides=reports.map(overview);
  const alignment=opt.sameTurn?alignTurn(reports):align(sides,opt);
  if(opt.markers)sides.forEach((s,i)=>{s.summary.context=context(reports[i],s.marks[opt.markers[i]-1]);});
  return {alignment,A:sides[0].summary,B:sides[1].summary};
}
const ms=n=>n===null?'неизвестно':n+' мс';
function describe(result){
  const lines=[];
  for(const label of ['A','B']){
    const s=result[label];
    lines.push(label+' · LINK '+s.version+' · '+(s.complete?'завершено':'неполный отчёт')+' · '+ms(s.elapsedMs)+
      ' · событий '+s.eventCount+' · пропущено '+s.dropped+' · расхождение UTC с монотонным временем '+ms(s.clockVariationMs));
    for(const [name,routes] of [['звонка',s.routes],['видео игры при приёме',s.gameVideoInRoutes],
      ['видео игры при отправке',s.gameVideoOutRoutes]]){
      if(routes.length)lines.push('  Маршруты '+name+' · '+routes.join(', '));
    }
    for(const [name,stats] of [['RTT звонка',s.rttMs],['RTT видео игры при приёме',s.gameVideoInRttMs],
      ['RTT видео игры при отправке',s.gameVideoOutRttMs],['Отклик игрового канала',s.heartbeatMs]])
      if(stats)lines.push('  '+name+' · p50/p95/p99 · '+[stats.p50,stats.p95,stats.p99].join('/')+' мс · замеров '+stats.count);
    if(s.delivery)lines.push('  Управление · попыток повтора '+s.delivery.retries+' · устаревших пакетов '+s.delivery.expired+' · состояний вне очереди '+s.delivery.outOfOrder);
    if(s.devices)lines.push('  Гость · принято приглашений '+s.devices.accepted+' · с геймпадом через клавиши '+s.devices.mappedPad+
      ' · с разрешением на ввод текста '+s.devices.text);
    if(s.recovery)lines.push('  Окно · сбоев интерфейса '+s.recovery.renderer+' · сбоев графического процесса '+s.recovery.gpu+
      ' · зависаний '+s.recovery.unresponsive+' · возвратов отклика '+s.recovery.responsive+' · запросов на восстановление '+s.recovery.manual);
    lines.push('  Отметок '+s.markerCount);
    for(const m of s.markers)lines.push('  #'+m.number+' · '+m.kind+' · +'+ms(m.atMs));
    if(s.markers.length<s.markerCount)lines.push('  Показаны первые 20 отметок.');
    if(s.context){
      lines.push('  Рядом с отметкой #'+s.context.number+' · местное монотонное время относительно отметки');
      for(const row of s.context.events)lines.push('  '+(row.deltaMs>=0?'+':'')+ms(row.deltaMs)+' · '+row.event+' · '+JSON.stringify(row.info));
      if(s.context.omitted)lines.push('  В окне скрыто событий '+s.context.omitted);
    }
  }
  const a=result.alignment;
  if(a.mode==='manual'){
    lines.push('Разность часов B − A у выбранных отметок · '+ms(a.offsetBMinusAMs));
    lines.push(a.uncertaintyMs===null?'Погрешность неизвестна.':
      'Условная погрешность ±'+ms(a.uncertaintyMs)+' при допущении разрыва между отметками до '+ms(a.maxGapAssumedMs)+'.');
  }else if(a.mode==='same-turn'){
    const [lo,hi]=a.monotonicBMinusARangeMs;
    lines.push('При условии одной и той же выдачи управления на двоих · ведущий '+a.hostSide);
    lines.push('Активация у гостя на +'+ms(a.guestActiveAtMs)+' · у ведущего в пределах +'+a.hostWindowMs.join('…+')+' мс');
    lines.push('Разность монотонных шкал B − A только при активации · '+lo+'…'+ms(hi)+' · полуширина '+ms(a.uncertaintyMs));
  }else lines.push('Общей шкалы времени нет. Для сопоставления одной проблемы укажите номера, например --markers=1:1.');
  lines.push('Совпадение сеанса и синхронность часов не подтверждены. Односторонняя задержка не измеряется.');
  return lines.join('\n');
}
if(require.main===module){
  const args=process.argv.slice(2);
  if(args.length===1&&args[0]==='--help')console.log(usage);
  else compare(args).then(result=>console.log(args.includes('--json')?JSON.stringify(result,null,2):describe(result)))
    .catch(error=>{console.error(error instanceof InputError?error.message:'Не удалось сопоставить отчёты.');process.exitCode=1;});
}
module.exports={compare,describe};
