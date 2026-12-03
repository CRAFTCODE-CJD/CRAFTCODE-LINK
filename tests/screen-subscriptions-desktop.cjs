'use strict';
// Real WebRTC/Opus + decoded frame test for the opt-in screen demand protocol.
// Run with unbundled Electron; no app profile, no LAN adapter or WAN changes.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {testRuntime}=require('./electron-runtime.cjs');
let playwright;
try{playwright=require('playwright');}catch{playwright=require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES,'playwright'));}
const call=(page,method,...args)=>page.evaluate(({method,args})=>window.qa[method](...args),{method,args});
const host={id:'host',name:'Demo host',slot:0,micMuted:false,sharing:true,shareTitle:'Synthetic host'};
const first={id:'g1',name:'Demo first',slot:1,micMuted:false,sharing:true,shareTitle:'Synthetic first'};
const second={id:'g2',name:'Demo second',slot:2,micMuted:false,sharing:true,shareTitle:'Synthetic second'};
const slots=[host,first,second];
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check,label,ms=20000){const limit=Date.now()+ms;while(Date.now()<limit){const found=await check();if(found)return found;await delay(200);}throw Error('Timed out: '+label);}
const connection=(snap,source)=>snap.connections.find(c=>c.id===(snap.slot===0?source.id:'host'));
const counter=(snap,source,role)=>{
  const c=connection(snap,source),mid=role===3?c?.senders.find(s=>s.slot===source.slot&&s.role==='camera')?.mid:String(source.slot*3+role);
  const rows=c?.inbound.filter(s=>s.mid===mid)||[];
  return {bytes:rows.reduce((n,s)=>n+(s.bytes||0),0),frames:rows.reduce((n,s)=>n+(s.frames||0),0),samples:rows.reduce((n,s)=>n+(s.totalSamplesReceived||0),0)};
};
const sender=(snap,to,slot,role)=>snap.connections.find(c=>c.id===to)?.senders.find(s=>s.slot===slot&&s.role===['voice','screen','system','camera'][role])?.trackId;
const media=(snap,source)=>counter(snap,source,1).frames>2&&counter(snap,source,1).bytes>100&&counter(snap,source,2).bytes>100;
const voice=(snap,source)=>{const tone=snap.peaks[source.id+':voice'];return counter(snap,source,0).bytes>100&&!!tone&&tone.db>-65&&Math.abs(tone.hz-(220+source.slot*137))<30;};
function paused(before,after,source){for(const role of [1,2]){const a=counter(before,source,role),b=counter(after,source,role);assert.ok(b.bytes<=a.bytes,'No new bytes on a paused screen/system RTP sender');assert.ok(b.frames<=a.frames,'No new decoded frames while paused');}}
function advances(before,after,source,role){const a=counter(before,source,role),b=counter(after,source,role);assert.ok(b.bytes>a.bytes);if(role===1||role===3)assert.ok(b.frames>a.frames);else assert.ok(b.samples>a.samples);}

(async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'link-screen-qa-'));
 let app;
 try{
  app=await playwright._electron.launch({executablePath:testRuntime(),args:[path.join(__dirname,'screen-subscriptions-electron.cjs'),'--link-qa-hidden','--mute-audio'],env:{...process.env,LINK_QA_SCREEN_PROFILE:root},timeout:30000});
  await until(()=>app.windows().length===3,'test windows');
  const pages=new Map(app.windows().map(page=>[new URL(page.url()).searchParams.get('id'),page]));
  const h=pages.get('host'),a=pages.get('g1'),b=pages.get('g2');
  assert.ok(h&&a&&b);
  for(const page of pages.values())await page.waitForFunction(()=>window.qa?.ready);
  const snap=page=>call(page,'snapshot');
  const init=(page,who,roster,enabled=true)=>call(page,'init',roster,who.id,{screenSubscriptions:enabled});
  const roster2=[host,first];
  await init(h,host,roster2);await init(a,first,roster2);
  await call(a,'roster',roster2);await call(h,'roster',roster2);
  await until(async()=>{const [x,y]=await Promise.all([snap(h),snap(a)]);return voice(x,first)&&voice(y,host)&&x.connections[0]?.screenSubscriptions&&y.connections[0]?.screenSubscriptions;},'two independent voices, negotiated capability');
  let [x,y]=await Promise.all([snap(h),snap(a)]);
  assert.equal(sender(x,'g1',0,1),null);assert.equal(sender(x,'g1',0,2),null);
  assert.equal(sender(y,'host',1,1),null);assert.equal(sender(y,'host',1,2),null);
  for(const [sample,source] of [[x,first],[y,host]])for(const role of [1,2])assert.equal(counter(sample,source,role).bytes,0);
  console.log('PASS compatible peers start voice-only with no screen or system RTP');

  await call(h,'watchScreen','g1');await call(a,'watchScreen','host');
  await until(async()=>media(await snap(h),first)&&media(await snap(a),host),'mutual explicit viewers');
  [x,y]=await Promise.all([snap(h),snap(a)]);await delay(1600);
  let [afterX,afterY]=await Promise.all([snap(h),snap(a)]);
  for(const [before,after,source] of [[x,afterX,first],[y,afterY,host]])for(const role of [0,1,2])advances(before,after,source,role);
  console.log('PASS explicit views receive continuing audio bytes, decoded screen frames and unchanged voice');

  await call(h,'watchScreen',null);await call(a,'watchScreen',null);
  await until(async()=>{const [p,q]=await Promise.all([snap(h),snap(a)]);return sender(p,'g1',0,1)===null&&sender(p,'g1',0,2)===null&&sender(q,'host',1,1)===null&&sender(q,'host',1,2)===null;},'detach both video/system senders');
  await delay(1200);[x,y]=await Promise.all([snap(h),snap(a)]);await delay(1700);
  [afterX,afterY]=await Promise.all([snap(h),snap(a)]);paused(x,afterX,first);paused(y,afterY,host);advances(x,afterX,first,0);advances(y,afterY,host,0);
  console.log('PASS close-view detaches both senders; no new decoded video/system RTP while voice advances');

  await init(b,second,slots);await call(a,'roster',slots);await call(b,'roster',slots);await call(h,'roster',slots);
  await until(async()=>{const [p,q,r]=await Promise.all([snap(h),snap(a),snap(b)]);return voice(p,second)&&voice(q,second)&&voice(r,first)&&p.connections.every(c=>c.screenSubscriptions);},'third compatible viewer');
  await call(b,'watchScreen','g1');await until(async()=>media(await snap(b),first),'guest-to-guest explicit view');
  let [p,q,r]=await Promise.all([snap(h),snap(a),snap(b)]);
  assert.equal(sender(p,'g1',0,1),null);assert.equal(sender(p,'g2',0,1),null);
  assert.ok(sender(q,'host',1,1));assert.ok(sender(p,'g2',1,1));
  await call(b,'watchScreen','host');await until(async()=>media(await snap(b),host)&&(sender(await snap(a),'host',1,1)===null),'switch selected broadcast');
  await delay(1200);r=await snap(b);await delay(1600);const next=await snap(b);paused(r,next,first);advances(r,next,host,1);advances(r,next,host,2);advances(r,next,first,0);
  console.log('PASS different viewer selects only one source, former guest upload stops, host forwarding preserves voice');

  await call(b,'watchScreen',null);
  await call(a,'stopVideo');await call(a,'videoSource','camera');await call(a,'startVideo');
  await until(async()=>{const [p,q,r]=await Promise.all([snap(h),snap(a),snap(b)]);return !!sender(q,'host',1,3)&&sender(q,'host',1,1)===null&&sender(q,'host',1,2)===null&&!!sender(p,'g2',1,3)&&sender(p,'g2',1,2)===null&&counter(r,first,3).frames>2;},'camera without explicit viewing');
  await delay(1000);r=await snap(b);await delay(1500);const cam=await snap(b);advances(r,cam,first,3);advances(r,cam,first,0);paused(r,cam,first);
  console.log('PASS camera and microphone continue without a screen selection; system sender remains detached');
  await call(a,'stopVideo');await call(a,'videoSource','screen');await call(a,'startVideo');
  await until(async()=>{const x=await snap(a);return sender(x,'host',1,1)===null&&sender(x,'host',1,3)===null;},'camera returned to unsubscribed screen');

  // Legacy guest on a fresh endpoint. Host leaves the original compatible
  // sender behavior intact for this endpoint and requests guest-source upload
  // on behalf of the legacy viewer.
  await call(h,'roster',roster2);await call(a,'roster',roster2);await call(b,'close');
  await init(b,second,slots,false);await call(a,'roster',slots);await call(b,'roster',slots);await call(h,'roster',slots);
  try{
    await until(async()=>{const [hostSnap,bSnap]=await Promise.all([snap(h),snap(b)]);return hostSnap.connections.find(c=>c.id==='g2')?.screenSubscriptions===false&&media(bSnap,host)&&media(bSnap,first);},'legacy endpoint media');
  }catch(error){
    for(const page of [h,a,b]){
      const sample=await snap(page);
      console.error(JSON.stringify({id:sample.id,errors:sample.errors,connections:sample.connections.map(c=>({id:c.id,state:c.state,screenSubscriptions:c.screenSubscriptions,screenDemand:c.screenDemand,screenView:c.screenView,senderRoles:c.senders.filter(t=>t.trackId).map(t=>[t.slot,t.role]),inbound:c.inbound.map(r=>({mid:r.mid,bytes:r.bytes,frames:r.frames}))}))}));
    }
    throw error;
  }
  r=await snap(b);await delay(1600);const legacy=await snap(b);for(const source of [host,first])for(const role of [0,1,2])advances(r,legacy,source,role);
  assert.equal(sender(await snap(h),'g1',0,1),null);
  console.log('PASS mixed legacy endpoint still receives all screen/system media without a new control message');
  for(const page of pages.values())assert.deepEqual((await snap(page)).errors,[]);
  await Promise.all([...pages.values()].map(page=>call(page,'close')));
  console.log('PASS all isolated endpoints close cleanly');
 }finally{
  await app?.close();
  const resolved=await fs.realpath(root),parent=await fs.realpath(os.tmpdir());
  if(path.dirname(resolved)===parent&&path.basename(resolved).startsWith('link-screen-qa-'))await fs.rm(resolved,{recursive:true,force:true,maxRetries:3});
 }
})().catch(error=>{console.error(error.message);process.exitCode=1;});
