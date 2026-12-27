'use strict';
const {tr}=require('../native-language.cjs');
const {exactKeys}=require('../core/protocol.cjs');
const {MAX}=require('../files/storage.cjs');
const active=new Set(['receiving','sending','paused','reconnecting','preparing']);
const scopes={library:[],dm:['contact'],lan:['room'],group:['group','channel']};
const statuses=new Set([...active,'offered','queued','offline','update-required','saved','sent','published','failed','disk-full','cancelled']);
const actions=new Set(['download','reveal','cancel','accept','pause','resume']);
const canShow=(row,action)=>action==='withdraw'?row.scope==='lan'&&row.direction==='out':actions.has(action);
const rank=row=>active.has(row.status)?2:row.actions.includes('withdraw')?1:0;
const id=value=>typeof value==='string'&&value.length>0&&value.length<=80&&/^[a-zA-Z0-9-]+$/.test(value);
const invalid=()=>Error(tr('Вложение недоступно. Попросите друга поделиться им снова.'));
// Serialize only the known metadata fields, never a storage object or local path.
function safeRow(row,scope){
  if(row?.scope!==scope||!statuses.has(row.status)||!id(row.id)||typeof row.name!=='string'||row.name.length>112||
    !Number.isSafeInteger(row.size)||row.size<0||row.size>MAX||!['in','out'].includes(row.direction))return null;
  const keys=scopes[scope];if(!keys||!keys.every(key=>id(row[key])))return null;
  const result={scope,...Object.fromEntries(keys.map(key=>[key,row[key]])),id:row.id,name:row.name,location:typeof row.location==='string'?row.location.slice(0,180):'',
    size:row.size,done:Math.max(0,Math.min(row.size,Number.isFinite(row.done)?row.done:0)),direction:row.direction,status:row.status,
    rate:Number.isFinite(row.rate)&&row.rate>0?row.rate:0,actions:Array.isArray(row.actions)?row.actions.filter(a=>canShow(row,a)):[],time:Number.isFinite(row.time)?row.time:0};
  if(['dm','group'].includes(scope)&&row.direction==='in'&&row.status==='preparing'){
    // Separate bounded local verification counters, without path/hash/identity.
    if(!Number.isSafeInteger(row.verifyTotal)||row.verifyTotal<0||row.verifyTotal!==result.done||
      !Number.isSafeInteger(row.verified)||row.verified<0||row.verified>row.verifyTotal)return null;
    result.verified=row.verified;result.verifyTotal=row.verifyTotal;result.rate=0;
  }
  return result;
}
function snapshot(service){
  if(!service.me||service.paused||service.strict)return [];
  const rows=[];
  for(const [scope,provider] of [['library',service.library],['dm',service.chats?.files],['lan',service.game?.files],['group',service.groups?.files]]){
    for(const entry of provider?.transferSnapshot?.()||[]){const row=safeRow(entry,scope);if(row)rows.push(row);}
  }
  // Keep current operations and still-shared LAN sources above past history.
  return rows.sort((a,b)=>rank(b)-rank(a)||b.time-a.time).slice(0,240);
}
function checkProfile(service,raw,keys){
  if(!service.me||service.paused||service.strict||raw.profileId!==service.me.id||raw.profileDevice!==service.me.device||!exactKeys(raw,['op','profileId','profileDevice',...keys]))throw invalid();
}
function transferStatus(service,raw){checkProfile(service,raw,[]);return snapshot(service);}
async function transferAction(service,raw){
  if(!Object.hasOwn(scopes,raw.scope)||!(actions.has(raw.action)||raw.scope==='lan'&&raw.action==='withdraw'))throw invalid();
  const keys=scopes[raw.scope];
  checkProfile(service,raw,['scope','id','action',...keys]);
  const row=snapshot(service).find(r=>r.scope===raw.scope&&r.id===raw.id&&keys.every(key=>r[key]===raw[key])&&r.actions.includes(raw.action));
  if(!row)throw invalid();
  const {scope,id,contact,room,group,channel}=row,action=raw.action,profileId=raw.profileId;
  if(scope==='library')return service.library.transferAction(id,action);
  if(scope==='dm')return service.chats.files.command({op:'chat-attachment',profileId,id:contact,messageId:id,action});
  if(scope==='lan')return service.game.files.command({op:'game-file',profileId,room,messageId:id,action});
  return service.groups.files.command(action,{group,channel,file:id});
}
module.exports={transferStatus,transferAction,snapshot,safeRow};
