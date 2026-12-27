import assert from 'node:assert/strict';

// Only called from the isolated, synthetic fullscreen game fixture.
// Repeated Playwright key-downs produce trusted Chromium auto-repeat events.
export async function checkSpace(guest,bridges,writes){
  const seats=()=>bridges.map(b=>b.snapshot().peers[0]);
  const initial=seats();
  assert.equal(initial.length,2);
  assert(initial.every(p=>p?.grant&&p.phase==='active'&&['actions','both'].includes(p.mode)));
  const sameTurn=()=>assert(seats().every((p,i)=>p.phase==='active'&&p.grant===initial[i].grant&&
    p.round===initial[i].round&&p.slot===initial[i].slot),'turn changed while holding Space');
  const before=await guest.evaluate(()=>{
    const surface=document.getElementById('playSurface');
    const scope=new AbortController(),capture={signal:scope.signal,capture:true};
    const counts={downs:0,repeats:0,releases:0,escaped:0,wrong:0,blur:0,clicks:0};
    window.addEventListener('keydown',e=>{
      if(!e.isTrusted||e.code!=='Space')return;
      if(e.target!==surface)counts.wrong++;
      if(e.repeat)counts.repeats++;else counts.downs++;
    },capture);
    window.addEventListener('keyup',e=>{
      if(e.isTrusted&&e.code==='Space')counts.releases++;
    },capture);
    for(const type of ['keydown','keyup'])document.addEventListener(type,e=>{
      if(e.isTrusted&&e.code==='Space')counts.escaped++;
    },{signal:scope.signal});
    surface.addEventListener('blur',()=>counts.blur++,capture);
    window.addEventListener('click',e=>{if(e.target.closest('button'))counts.clicks++;},capture);
    window.finishSpaceCheck=()=>{
      scope.abort();delete window.finishSpaceCheck;
      return {...counts,active:document.activeElement?.id,full:document.fullscreenElement?.id};
    };
    return stats();
  });
  const start=writes.length;
  let result;
  try{
    await guest.keyboard.down('Space');
    for(let i=0;i<120;i++){
      await guest.waitForTimeout(25);
      await guest.keyboard.down('Space');
      if(i%20===19)sameTurn();
    }
  }finally{
    await guest.keyboard.up('Space');
    result=await guest.evaluate(()=>window.finishSpaceCheck());
  }
  await guest.waitForTimeout(170);sameTurn();
  assert.deepEqual(result,{downs:1,repeats:120,releases:1,escaped:0,wrong:0,blur:0,clicks:0,active:'playSurface',full:'streamStage'});
  const mask=writes.slice(start).map(f=>f[0]);
  const edges=mask.filter((x,i)=>x!==(mask[i-1]??0));
  assert.deepEqual(edges,[64,0],'host saw one Space press and one release');
  assert(mask.filter(x=>x===64).length>20,'live held snapshots reached the host');
  const after=await guest.evaluate(()=>stats());
  assert(after.frames>before.frames&&after.bytes>before.bytes,'guest continued decoding video');
  console.log('PASS guest Space hold',result,'host transitions',edges,'frames',after.frames-before.frames);
}
