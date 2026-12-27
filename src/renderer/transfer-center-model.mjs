const active=new Set(['receiving','sending','paused','reconnecting','preparing']);
const complete=new Set(['sent','saved','published']);
const failed=new Set(['failed','cancelled','disk-full','update-required']);
const pending=new Set(['queued','offered','offline']);
const scopes=new Set(['dm','lan','group','room','library']);
const rank=row=>active.has(row.status)?2:row.scope==='lan'&&row.direction==='out'&&row.actions?.includes('withdraw')?1:0;
export const transferCategory=status=>active.has(status)?'active':complete.has(status)?'complete':failed.has(status)?'failed':pending.has(status)?'pending':null;
export function transferKey(row){return JSON.stringify([row.scope,row.contact||row.room||row.group||'',row.channel||'',row.id]);}
export function mergeTransfers(direct,room){
  const rows=new Map();
  for(const item of [...direct,...room]){
    if(!item||!scopes.has(item.scope)||!transferCategory(item.status)||typeof item.name!=='string'||!Number.isSafeInteger(item.size)||item.size<0)continue;
    rows.set(transferKey(item),item);
  }
  return [...rows.values()].sort((a,b)=>rank(b)-rank(a)||(b.time||0)-(a.time||0)).slice(0,240);
}
export function remainingSeconds(row){
  if(!['receiving','sending'].includes(row.status)||!Number.isFinite(row.rate)||row.rate<=0||row.done>=row.size)return null;
  return Math.ceil(Math.max(0,row.size-row.done)/row.rate);
}
export function formatRemaining(seconds){
  if(!Number.isFinite(seconds)||seconds<0)return '';
  const pad=value=>String(value).padStart(2,'0'),h=Math.floor(seconds/3600),m=Math.floor(seconds/60)%60,s=seconds%60;
  return (h?h+':':'')+(h?pad(m):m)+':'+pad(s);
}
export function actionRequest(row,action,profile){
  if(!profile?.id||!profile.device||!Array.isArray(row.actions)||!row.actions.includes(action))return null;
  const scope=row.scope,base={op:'transfer-action',profileId:profile.id,profileDevice:profile.device,scope,id:row.id,action};
  if(scope==='library')return base;
  if(scope==='dm')return {...base,contact:row.contact};
  if(scope==='lan')return {...base,room:row.room};
  if(scope==='group')return {...base,group:row.group,channel:row.channel};
  return null;
}
