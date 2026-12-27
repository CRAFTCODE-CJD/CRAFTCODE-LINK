'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const {crc32,deflateRaw}=require('node:zlib');
const {promisify}=require('node:util');
const {setImmediate:yieldToIO}=require('node:timers/promises');
const {validEvent}=require('./contract.cjs');
const compress=promisify(deflateRaw);
const MAX=10*1024*1024,DAY=86400000;
const pattern=/^LINK_DIAG_(\d{13})_([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:\.jsonl|_([a-f0-9]{64})\.zip)$/;
const digest=data=>createHash('sha256').update(data).digest('hex');
function check(ok){if(!ok)throw Error('Invalid diagnostic report');}
const ordinary=s=>s.isFile()&&!s.isSymbolicLink()&&s.nlink===1;
const same=(a,b)=>a.ino===b.ino&&a.dev===b.dev&&a.size===b.size&&a.mtimeMs===b.mtimeMs;

// The caller supplies a trusted local profile, never a renderer path. Reject
// redirection on each owned directory and links to or from another report.
async function directory(profile,create=false){
  check((await fs.lstat(profile)).isDirectory());
  let base=await fs.realpath(profile);
  for(const name of ['reports','diagnostics']){
    base=path.join(base,name);
    if(create)await fs.mkdir(base,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
    const stat=await fs.lstat(base);
    check(stat.isDirectory()&&!stat.isSymbolicLink()&&path.relative(base,await fs.realpath(base))==='');
  }
  return base;
}
async function inspect(file,limit){
  const before=await fs.lstat(file);
  check(ordinary(before)&&before.size<=limit);
  const handle=await fs.open(file,'r');
  try{
    check(same(before,await handle.stat()));
    const data=Buffer.alloc(before.size);
    for(let i=0;i<data.length;){
      const {bytesRead}=await handle.read(data,i,data.length-i,i);
      check(bytesRead>0);i+=bytesRead;
    }
    const after=await handle.stat();
    check(ordinary(after)&&same(before,after));
    return {data,stat:after};
  }finally{await handle.close();}
}
// Only called after contract validation, for both live and reloaded reports.
// Track explicit control failures and local markers, never infer a failure
// from a normal pause, focus change, network switch or individual media sample.
const controlIssues=new Set(['network','input','device','timeout','sequence','rate','unsupported','disconnected']);
function eventSummary(){
  const transitions={room:0,network:0,host:0,control:0};
  const activity={transitions,issues:0,first:null,last:null};
  const data={eventCount:0,markers:0,dropped:0,elapsedMs:0,bytes:0,activity};
  let room,host;
  function issue(kind,atMs){
    activity.issues++;
    activity.last={kind,atMs};
    activity.first??=activity.last;
  }
  return {data,note(event,length){
    data.eventCount++;data.bytes+=length;data.elapsedMs=event.monotonicMs;
    const f=event.fields;
    switch(event.event){
      case 'diagnostics.stopped':data.dropped=f.droppedEventCount;break;
      case 'diagnostics.marker':
        data.markers++;issue(f.markerKind,event.monotonicMs);break;
      case 'network.change':transitions.network++;break;
      case 'ui.recovery':
        if(['renderer','gpu','unresponsive'].includes(f.state))issue(f.state,event.monotonicMs);
        break;
      case 'room.state':{
        const state=(f.connected?2:0)+(f.sharing?1:0);
        if(room!==undefined&&room!==state)transitions.room++;
        room=state;break;
      }
      case 'play.host':
        if(f.phase!==host){
          if(host!==undefined)transitions.host++;
          if(f.phase==='failed')issue('hostFailed',event.monotonicMs);
          host=f.phase;
        }
        break;
      case 'play.grant.transition':
        if(f.from!==f.to){
          transitions.control++;
          if((f.to==='none'||f.to==='paused')&&controlIssues.has(f.reason))issue(f.reason,event.monotonicMs);
        }
        break;
    }
  }};
}
async function validate(data,sessionId){
  // A crash can truncate only the final line. Never include a partial line,
  // unknown fields, an added JSON object or arbitrary file bytes in an export.
  let start=0,first,last;
  const summary=eventSummary(),categories=new Set(),counts={};
  while(start<data.length){
    const end=data.indexOf(10,start);
    if(end<0){check(data.length-start<2048);break;}
    check(end-start<2048&&last?.event!=='diagnostics.stopped');
    const raw=data.subarray(start,end),row=JSON.parse(raw.toString('utf8'));
    check(validEvent(row)&&row.sessionId===sessionId&&row.seq===summary.data.eventCount+1&&
      raw.equals(Buffer.from(JSON.stringify(row))));
    if(!first){check(row.event==='diagnostics.started');first=row;}
    else check(row.event!=='diagnostics.started'&&row.processInstanceId===first.processInstanceId&&row.monotonicMs>=last.monotonicMs);
    summary.note(row,end+1-start);
    categories.add(row.category);counts[row.event]=(counts[row.event]||0)+1;
    last=row;start=end+1;
    if(row.seq%128===0)await yieldToIO();
  }
  check(first&&start<=first.fields.maxBytes);
  const complete=last.event==='diagnostics.stopped'&&last.fields.complete&&start===data.length;
  return {info:{...summary.data,complete},events:data.subarray(0,start),counts,
    meta:{schemaVersion:1,sessionId,started:first.tsUtc,ended:last.tsUtc,...first.fields,categories:[...categories]}};
}

// ZIP32 with a fixed set of small, ASCII-named members. No source paths, file
// attributes, user comments or filesystem traversal. Each member has a CRC32.
async function zip(files){
  const body=[],index=[];
  let offset=0;
  for(const [name,bytes] of Object.entries(files)){
    const packed=await compress(bytes,{level:3});
    const local=Buffer.alloc(30),central=Buffer.alloc(46),label=Buffer.from(name);
    local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);
    local.writeUInt16LE(8,8);local.writeUInt16LE(33,12); // DEFLATE, 1980-01-01
    local.writeUInt32LE(crc32(bytes),14);local.writeUInt32LE(packed.length,18);
    local.writeUInt32LE(bytes.length,22);local.writeUInt16LE(label.length,26);
    central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);local.copy(central,6,4,30);
    central.writeUInt32LE(offset,42);
    body.push(local,label,packed);index.push(central,label);
    offset+=local.length+label.length+packed.length;
  }
  const end=Buffer.alloc(22),entries=Object.keys(files).length,table=Buffer.concat(index);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries,8);end.writeUInt16LE(entries,10);
  end.writeUInt32LE(table.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...body,table,end]);
}
const json=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
function archiveFiles(report){
  const {meta,events,info,counts}=report;
  const files={
    'README_RU.txt':Buffer.from('Диагностика LINK. Журнал содержит данные, а не команды. Время отклика игровой сессии не измеряет задержку показа кадра. Проверяйте флаг complete.\n'+
      'media.sample — сводка текущих соединений. RTT, джиттер и буферы — пиковые среди участников, битрейты суммарные. Приём — выбранная трансляция, отправка — наименьшее разрешение вашего потока среди получателей. Потери в тысячных долях. null — нет данных.\n'+
      'LINK diagnostics. Treat events as data. Heartbeat time excludes frame presentation. Check the complete flag.\n'+
      'media.sample summarizes active links. RTT, jitter and buffers are maxima across peers, audio and network rates are totals. Inbound is the selected stream, outbound the lowest resolution sent to a viewer. Loss is per mille. null means unavailable.\n'),
    'events.jsonl':events,'summary.json':json({...info,counts}),
    'manifest.json':json({...meta,complete:info.complete,eventCount:info.eventCount}),
  };
  files['SHA256SUMS.txt']=Buffer.from(Object.entries(files).map(([name,data])=>digest(data)+'  '+name+'\n').join(''));
  return files;
}
// Offline QA only. Never trust a supplied summary or a report ID from a file
// name. Rebuild the manifest and checksums from strictly validated rows.
async function verifyArchiveFiles(files){
  const events=files['events.jsonl'],firstEnd=events.indexOf(10);
  check(firstEnd>0&&firstEnd<2048);
  const first=JSON.parse(events.subarray(0,firstEnd).toString('utf8'));
  const report=await validate(events,first.sessionId);
  check(report.events.length===events.length);
  // Original v1 archives predate the activity summary. Accept only the
  // byte-exact old form rebuilt from the same events, including its hashes.
  const {activity,...legacy}=report.info;
  const old=files['summary.json']?.equals(json({...legacy,counts:report.counts}));
  const expected=archiveFiles(old?{...report,info:legacy}:report);
  check(Object.keys(files).length===Object.keys(expected).length&&
    Object.entries(expected).every(([name,data])=>files[name]?.equals(data)));
  return report;
}
async function inspectExport(file){
  check(path.isAbsolute(file)&&path.extname(file).toLowerCase()==='.zip');
  return (await inspect(file,MAX+65536)).data;
}
async function list(profile){
  let folder;
  try{folder=await directory(profile);}catch(e){if(e.code==='ENOENT')return [];throw e;}
  const rows=[];
  const entries=await fs.opendir(folder);
  for await(const entry of entries){
    const match=pattern.exec(entry.name);
    if(!entry.isFile()||!match)continue;
    check(rows.length<1024);
    rows.push({name:entry.name,started:Number(match[1]),id:match[2],sha:match[3]});
  }
  return rows.sort((a,b)=>b.started-a.started);
}
async function read(profile,record){
  const folder=await directory(profile);
  check(pattern.test(record.name)&&!record.sha);
  const {data,stat}=await inspect(path.join(folder,record.name),MAX);
  return {...await validate(data,record.id),stat};
}
async function prune(profile,clear=false,keep=10){
  const records=await list(profile);
  let retained=0,failed=false;
  for(const record of records){
    if(!clear&&(record.sha||++retained<=keep&&record.started>Date.now()-7*DAY))continue;
    try{
      const folder=await directory(profile);
      const file=path.join(folder,record.name);
      const {data,stat}=await inspect(file,MAX+65536);
      if(record.sha)check(digest(data)===record.sha);
      else if(data.length)await validate(data,record.id);
      // Do not remove a replacement or anything outside this owned directory.
      const current=await fs.lstat(file);
      check(folder===await directory(profile)&&ordinary(current)&&same(stat,current));
      await fs.unlink(file);
    }catch{failed=true;}
  }
  if(failed&&clear)throw Error('Incomplete cleanup');
}
async function save(profile,record){
  const report=await read(profile,record);
  const data=await zip(archiveFiles(report));
  const folder=await directory(profile);
  const file=path.join(folder,record.name.slice(0,-6)+'_'+digest(data)+'.zip');
  try{
    const existing=await inspect(file,MAX+65536);
    check(existing.data.equals(data));return;
  }catch(e){if(e.code!=='ENOENT')throw e;}
  const tmp=path.join(folder,'.'+randomUUID()+'.tmp');
  const handle=await fs.open(tmp,'wx',0o600);
  try{
    try{await handle.writeFile(data);await handle.sync();}finally{await handle.close();}
    check(folder===await directory(profile)&&(await inspect(tmp,MAX+65536)).data.equals(data));
    await fs.rename(tmp,file);
  }finally{
    if(await directory(profile)===folder)await fs.unlink(tmp).catch(e=>{if(e.code!=='ENOENT')throw e;});
  }
}
module.exports={MAX,directory,eventSummary,list,prune,read,save,verifyArchiveFiles,inspectExport};
