'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {setTimeout:delay}=require('node:timers/promises');
module.exports=async(a,b)=>{
  const choose=(client,value)=>client.app.evaluate((_,p)=>{globalThis.testChosenFile=p;},value);
  const btn=(client,name)=>client.page.locator('#libraryPage').getByRole('button',{name,exact:true}).first();
  const dlg=client=>client.page.locator('#libraryPage dialog[open]').last();
  const next=()=>dlg(a).locator('[data-control=next]').click();
  const list=c=>c.page.evaluate(()=>window.craftlink.library({op:'list'}));
  async function idle(version){
    for(let i=0;i<360;i++){
      const g=(await list(b)).games[0];
      if(g.transfer?.status==='failed')throw Error('Operation failed '+g.transfer.error);
      if(!g.transfer&&!g.running&&(!version||g.installedVersion===version))return;
      await delay(500);
    }
    throw Error('Game did not become idle');
  }
  const command=async(c,op,options={})=>{
    const data=await list(c);
    return c.page.evaluate(args=>window.craftlink.library(args),{profile:data.me,op,key:data.games[0]?.key,...options});
  };
  for(const client of [a,b]){
    const target=path.join(client.base,'library');await fs.mkdir(target);
    await choose(client,target);
    const root=await command(client,'add-root');assert(root.id);
    await client.page.click('#navLibrary');
  }
  await choose(a,process.env.LINK_QA_LIBRARY_ZIP);
  await a.page.waitForTimeout(1700);
  await btn(a,'＋ Создать игру').click();
  await dlg(a).locator('[name=title]').fill('Demo build');
  await dlg(a).locator('[name=version]').fill('1.0');
  const media=process.env.LINK_QA_TRAILER;
  if(media){
    await dlg(a).locator('input[type=file]').setInputFiles(media);
    await dlg(a).locator('.lib-video-draft video').waitFor();
    await a.page.waitForFunction(()=>!document.querySelector('.lib-publisher[aria-busy]'));
  }
  await next();
  await btn(a,'Выбрать ZIP').click();
  await dlg(a).locator('[name=entry],.lib-error:not(:empty)').first().waitFor({timeout:240000});
  if(!await dlg(a).locator('[name=entry]').count())throw Error(await dlg(a).locator('.lib-error').first().innerText());
  await next();await dlg(a).locator('.lib-people input').first().check();
  await next();await dlg(a).getByRole('checkbox',{name:/Я проверил состав/}).check();await next();
  await dlg(a).waitFor({state:'hidden',timeout:240000});
  console.log('PASS publisher selected ZIP, EXE and audience through library UI');
  await btn(b,'Установить').waitFor({timeout:45000});
  const published=(await list(a)).games[0];
  await a.page.locator('#quickPeople [data-person]').first().click();
  await a.page.fill('#dmInput','link-game://'+published.key+'/'+published.buildId);
  await a.page.press('#dmInput','Enter');
  await b.page.locator('#quickPeople [data-person]').first().click();
  await b.page.locator('#dmLog').getByRole('button',{name:'Открыть приглашение в игру'}).click();
  await b.page.locator('#libraryPage .lib-hero h2').filter({hasText:'Demo build'}).waitFor();
  assert(!(await list(b)).games[0].transfer);
  await a.page.click('#navLibrary');
  console.log('PASS invitation in private chat opened the game without automatic download');
  if(media){
    const movie=(await list(b)).games[0];
    assert.equal(movie.trailer.size,(await fs.stat(media)).size);
    await b.page.click('#libraryPage [data-control=film]');
    await b.page.waitForFunction(()=>document.querySelector('.lib-cinema video')?.getVideoPlaybackQuality().totalVideoFrames>0,null,{timeout:35000});
    await dlg(b).locator('.lib-close').click();
    const parts=[];
    for(let index=0;index<movie.trailer.count;index++)parts.push(await b.page.evaluate(async payload=>Array.from(await window.craftlink.library(payload)),{
      op:'video-block',profile:(await list(b)).me,key:movie.key,revision:movie.revision,index
    }));
    assert(Buffer.concat(parts.map(p=>Buffer.from(p))).equals(await fs.readFile(media)));
    assert(!(await list(b)).games[0].transfer);
    console.log('PASS on-demand trailer bytes, decoded frames, no build download');
  }
  await btn(b,'Установить').click({timeout:45000});
  await dlg(b).getByRole('button',{name:'Установить',exact:true}).click();
  await btn(b,'Играть').waitFor({timeout:600000});
  assert((await command(b,'verify')).valid);
  console.log('PASS installed and verified on second Electron client');
  const base=path.join(b.base,'library');
  const files=await fs.readdir(base,{recursive:true});
  const exe=files.find(name=>name.split(path.sep).includes('versions')&&/\.exe$/i.test(name));
  assert(exe);
  await fs.truncate(path.join(base,exe),128);
  assert.equal((await command(b,'verify')).valid,false);
  await command(b,'repair');
  await idle();
  assert((await command(b,'verify')).valid);
  console.log('PASS detected truncated installed EXE and repaired from verified blocks');
  if(process.env.LINK_QA_LIBRARY_LAUNCH==='1'){
    try{
      await btn(b,'Играть').click();await dlg(b).getByRole('button',{name:'Запустить',exact:true}).click();
      for(let i=0;i<120&&!await b.app.evaluate(()=>!!(globalThis.libraryChild||globalThis.launchError));i++)await delay(500);
      if(!await b.app.evaluate(()=>!!globalThis.libraryChild)){
        throw Error('Game did not spawn: '+JSON.stringify(await b.app.evaluate(()=>globalThis.launchError))+(await b.page.locator('#libraryPage .lib-error').allTextContents()).join(' '));
      }
      await delay(8000);
      assert.equal(await b.app.evaluate(()=>globalThis.libraryChild.exitCode),null,'game exit before eight seconds');
      assert((await list(b)).games[0].running);
      console.log('PASS confirmed game process still running 8 seconds after launch');
    }finally{
      await b.app.evaluate((_,base)=>{
        const child=globalThis.libraryChild;
        if(child&&child.exitCode===null&&child.spawnfile.replace(/^\\\\\?\\/,'').startsWith(base+String.fromCharCode(92)))child.kill();
      },b.base);
      await idle();
    }
  }
  await delay(2500);
  const game=(await list(a)).games[0];
  const draft=await command(a,'import',{folder:false,rootId:game.rootId});
  await command(a,'publish',{entry:draft.executables[0],draft:draft.draft,channel:game.channel,
    friends:game.friends,groups:[],until:0,card:{title:game.title,version:'1.1',changes:'Metadata',requirements:'Windows',description:'',art:[]}});
  await btn(b,'Обновить').waitFor({timeout:45000});
  if(media)assert.equal((await list(b)).games[0].trailer.size,(await fs.stat(media)).size);
  const rootId=(await list(b)).games[0].rootId;
  assert.equal((await command(b,'estimate',{rootId})).download,0);
  await command(b,'install',{rootId});
  await idle('1.1');
  assert((await command(b,'verify')).valid);
  await command(b,'rollback');assert.equal((await list(b)).games[0].installedVersion,'1.0');
  await command(b,'remove');assert(!(await list(b)).games[0].installed);
  console.log('PASS version notification, cached update, rollback and removal');
};
