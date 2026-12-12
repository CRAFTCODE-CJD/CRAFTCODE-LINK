'use strict';
const fs=require('node:fs/promises'),path=require('node:path');
const {createHash,randomBytes}=require('node:crypto');
const assert=require('node:assert/strict');
const {optIn,count}=require('./room-controls-desktop.cjs');
const digest=data=>createHash('sha256').update(data).digest('hex');
async function sample(page){
  return page.evaluate(async()=>{
    for(const pc of window.qaConnections){
      if(pc.connectionState!=='connected')continue;
      const inbound=[...(await pc.getStats()).values()].filter(r=>r.type==='inbound-rtp');
      const a=inbound.find(r=>r.kind==='audio'&&r.mid==='0'&&r.totalSamplesReceived>0);
      const v=inbound.find(r=>r.kind==='video'&&r.framesDecoded>0);
      const {analyser,buffer}=window.qaMicMeter;analyser.getFloatTimeDomainData(buffer);
      const rms=Math.sqrt(buffer.reduce((s,n)=>s+n*n,0)/buffer.length);
      if(a&&v)return {at:performance.now(),audio:a.bytesReceived,samples:a.totalSamplesReceived,
        rms,concealed:a.concealedSamples,video:v.bytesReceived,frames:v.framesDecoded,
        freezes:v.freezeCount||0,progress:document.querySelector('#transferCenter progress:not([hidden])')?.value||0};
    }
    return null;
  });
}
function compare(first,last){
  const result={};
  for(const key of Object.keys(first))result[key]=last[key]-first[key];
  for(const key of ['at','audio','samples','video','frames'])assert(result[key]>0,'no increase in '+key);
  delete result.rms;
  result.fps=Number((result.frames*1000/result.at).toFixed(2));
  return result;
}
async function libraryFixture(a,b){
  const command=(c,args)=>c.page.evaluate(args=>window.craftlink.library(args),args);
  const list=c=>command(c,{op:'list'});
  const choose=(c,folder)=>c.app.evaluate(({dialog},f)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[f]});
  },folder);
  const destination=path.join(b.base,'library');
  const roots=[];
  for(const c of [a,b]){
    const root=path.join(c.base,'library');await fs.mkdir(root);await choose(c,root);
    roots.push((await command(c,{op:'add-root',profile:(await list(c)).me})).id);
  }
  const source=path.join(a.base,'demo');await fs.mkdir(source);
  // Inert placeholder, never executed. Several unique blocks allow sampling
  // progress from the library's verified-block counter during the call.
  const files=new Map([['Demo.exe',Buffer.from('QA fixture')]]);
  for(let i=0;i<5;i++)files.set('assets-'+i+'.bin',randomBytes(2*1024**2+19));
  let bytes=0;
  for(const [name,data] of files){await fs.writeFile(path.join(source,name),data);bytes+=data.length;}
  await choose(a,source);
  const profile=(await list(a)).me,guest=(await list(b)).me;
  const draft=await command(a,{op:'import',profile,rootId:roots[0],folder:true});
  const key=await command(a,{op:'publish',profile,draft:draft.draft,channel:'playtest',entry:'Demo.exe',
    card:{title:'Demo',version:'1.0',changes:'',requirements:'Windows',description:'',art:[]},
    friends:[guest],groups:[],until:0});
  let published;
  for(let i=0;i<120&&!published;i++){
    await b.page.waitForTimeout(500);
    published=(await list(b)).games.find(g=>g.key===key&&g.online);
  }
  assert(published,'publisher did not appear');
  const install={profile:guest,key,rootId:roots[1]};
  assert.equal((await command(b,{op:'estimate',...install})).download,bytes);
  return async()=>{
    await command(b,{op:'install',...install});
    const readings=[];
    for(let i=0;i<200;i++){
      const game=(await list(b)).games.find(g=>g.key===key);
      if(game.installed&&!game.transfer)break;
      assert.notEqual(game.transfer?.status,'failed',game.transfer?.error);
      const r=await sample(b.page);assert(r,'media connection stopped');
      if(game.transfer?.status==='download'&&game.transfer.done>0&&game.transfer.done<bytes){
        r.progress=game.transfer.done;readings.push(r);
      }
      await b.page.waitForTimeout(500);
    }
    assert((await command(b,{op:'verify',profile:guest,key})).valid);
    const installed=(await fs.readdir(destination,{recursive:true})).filter(f=>f.split(path.sep).includes('versions'));
    for(const [name,data] of files){
      const found=installed.filter(file=>path.basename(file)===name);assert.equal(found.length,1);
      assert.equal(digest(await fs.readFile(path.join(destination,found[0]))),digest(data));
    }
    return {readings,bytes};
  };
}
async function personalFixture(a,b){
  const name='demo-payload.bin',source=path.join(a.base,name),bytes=randomBytes(4*1024**2+19);
  await fs.writeFile(source,bytes);
  await a.app.evaluate(({dialog},f)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[f]});},source);
  await a.page.click('#dmAttach summary');await a.page.click('#dmFile');
  await a.page.locator('#dmLog article').filter({hasText:name}).waitFor();
  return ()=>receivePersonal(b,name,bytes);
}
module.exports=async({a,b})=>{
  const library=process.env.LINK_QA_MEDIA_LIBRARY==='1';
  const receive=await (library?libraryFixture:personalFixture)(a,b);
  for(const page of [a.page,b.page])await optIn(page);
  await a.page.click('#navFriends');
  await a.page.locator('#workspaceContacts').getByRole('button',{name:'Позвонить',exact:true}).click();
  await b.page.click('#peerAccept');await count(a.page,2);await count(b.page,2);
  console.log('Voice',await require('./received-voice.cjs')(b.page,'0'));
  await a.page.click('#shareBtn');await a.page.locator('#sourcesGrid button').first().click();
  if(await a.page.locator('#withSystemAudio').isEnabled())await a.page.uncheck('#withSystemAudio');
  await a.page.click('#startShare');
  if(await b.page.locator('.tile-watch').first().isVisible())await b.page.locator('.tile-watch').first().click();
  let base;
  for(let i=0;i<60&&!base;i++){
    await b.page.waitForTimeout(300);
    base=await sample(b.page);
    if(!base&&await b.page.locator('.tile-watch').first().isVisible())await b.page.locator('.tile-watch').first().click();
  }
  assert(base,'No incoming voice and screen');
  await b.page.waitForTimeout(6000);
  const end=await sample(b.page);console.log('Initial media',base,end);
  const baseline=compare(base,end);
  const {readings,bytes}=await receive();
  assert(readings.length>=3,'need concurrent samples');
  const during=compare(readings[0],readings.at(-1));assert(during.progress>0);
  during.audible=readings.filter(r=>r.rms>.005).length;assert(during.audible>=3);
  await b.page.click('#leaveBtn');
  await b.page.locator('#leaveBtn').waitFor({state:'hidden'});
  if(await a.page.locator('#leaveBtn').isVisible())await a.page.click('#leaveBtn');
  if(await a.page.locator('#confirmYesBtn').isVisible())await a.page.click('#confirmYesBtn');
  await a.page.locator('#leaveBtn').waitFor({state:'hidden'});
  console.log('PASS concurrent transfer',JSON.stringify({library,baseline,during,bytes,checks:readings.length}));
};
async function receivePersonal(b,name,bytes){
  const downloads=path.join(b.base,'Downloads');assert.deepEqual(await fs.readdir(downloads),[]);
  await b.page.click('#transferRail');
  const row=b.page.locator('#transferCenter .transfer-row').filter({hasText:name});
  await row.getByRole('button',{name:'Скачать',exact:true}).click();
  await b.page.getByRole('button',{name:/Активные передачи · 1/}).click();
  const readings=[];
  const saved=b.page.locator('#transferCenter').getByRole('button',{name:/Завершённые · 1/});
  for(let i=0;i<200&&!await saved.isVisible();i++){
    const r=await sample(b.page);
    assert(r,'media connection stopped');
    if(r.progress>0&&r.progress<bytes.length)readings.push(r);
    await b.page.waitForTimeout(500);
  }
  await saved.waitFor();
  const files=(await fs.readdir(downloads,{recursive:true})).filter(f=>path.basename(f)===name);
  assert.equal(files.length,1);
  const received=await fs.readFile(path.join(downloads,files[0]));
  assert.equal(received.length,bytes.length);assert.equal(digest(received),digest(bytes));
  await b.page.keyboard.press('Escape');
  return {readings,bytes:received.length};
}
