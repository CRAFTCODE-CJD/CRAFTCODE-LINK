'use strict';
// Browser UX test. The complete app is used, only Electron and library IPC are fixtures.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');

module.exports=async function checkLibrary(page,lang,people){
  const ru=lang==='ru',label=(a,b)=>ru?a:b;
  page.setDefaultTimeout(7500);
  await page.evaluate(([me,author])=>{
    const standard={publisher:author,channel:'playtest',author:'Борис',online:true,art:[],version:'1.2',revision:2,
      friends:[],groups:[],genre:'Arcade',bytes:183222400,description:document.documentElement.lang==='en'?'Gather your team and reach the summit.':'Соберите команду и доберитесь до вершины.',changes:'New route',requirements:'Windows',controls:'WASD',players:'2–4'};
    const games=[
      {...standard,key:'a',title:'Skyline',genre:'Adventure',installed:true,installedVersion:'1.1',update:true,rollback:true,lastPlayed:Date.now()},
      {...standard,key:'b',title:'Winter Lights',online:false,groups:['team']},
      {...standard,key:'c',title:'Mosaic',favorite:true,channel:'release'},
      {...standard,key:'d',title:'Tide',channel:'release',installed:true,installedVersion:'1.2',sharing:true},
      {...standard,key:'e',title:'Drift',transfer:{status:'download',done:61440000,total:183222400,rate:2144000}}
    ].map(g=>({...g,gameId:g.key==='a'?'d':g.key==='d'?'a':g.key}));
    const roots=[{id:'one',path:'Disk A',free:8e9},{id:'two',path:'Disk B',free:12e9}];
    const state={active:true,me,games,roots,groups:[{id:'team',name:'Team'}],friends:[{id:author,name:'Борис'}]};
    window.operations=[];
    window.craftlink.library=async raw=>{
      const {op,key,profile}=raw;
      if(op==='list')return structuredClone(state);
      if(profile!==me)throw Error('Missing profile');
      window.operations.push(raw);
      const g=games.find(x=>x.key===key);
      if(op==='favorite')g.favorite=!g.favorite;
      if(op==='pause')g.transfer.status='paused';
      if(op==='resume')g.transfer.status='download';
      if(op==='estimate')return {required:200000000,download:4000000};
      if(op==='install'){g.installed=true;g.update=false;g.rootId=raw.rootId;g.installedVersion=g.version;}
      if(op==='art')return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1EAAAAASUVORK5CYII=';
      if(op==='verify')return {valid:true};
      if(op==='import')return {draft:'draft-a',files:[{path:'Demo.exe',size:1024}],executables:['Demo.exe'],bytes:1024,warnings:[]};
      if(op==='publish'){
        games.push({...standard,...raw.card,groups:raw.groups,friends:raw.friends,key:'mine',publisher:me,own:true,author:'Анна',rootId:'one'});
        return 'mine';
      }
      if(op==='revoke')g.revoked=true;
      return true;
    };
    window.pad={mapping:'standard',axes:[0,0],buttons:Array.from({length:16},()=>({pressed:false}))};
    Object.defineProperty(navigator,'getGamepads',{value:()=>[window.pad]});
  },people);
  if(process.env.LINK_RECORD_LIBRARY==='1')return require('./library-tutorial.cjs')(page);
  const shot=async label=>{
    if(!process.env.LINK_VISUAL_DIR)return;
    const dest=process.env.LINK_VISUAL_DIR;
    await fs.mkdir(dest,{recursive:true});await page.waitForTimeout(300);
    await page.screenshot({path:path.join(dest,'library-'+label+'-'+lang+'.png')});
    if(process.env.LINK_LIBRARY_README==='1'&&lang==='ru'&&['desktop','tv'].includes(label)){
      const session=await page.context().newCDPSession(page);
      const {data}=await session.send('Page.captureScreenshot',{format:'webp',quality:94});
      await session.detach();await fs.writeFile(path.resolve('docs/media/readme/library-'+label+'.webp'),Buffer.from(data,'base64'));
    }
  };
  await page.bringToFront();
  await page.click('#navLibrary');
  const lib=page.locator('#libraryPage');
  const b=(ru,en)=>lib.getByRole('button',{name:label(ru,en),exact:true}).first();
  const op=name=>page.evaluate(op=>window.operations.filter(item=>item.op===op),name);
  const dialog=lib.locator('dialog[open]').last();
  const next=()=>dialog.locator('[data-control=next]').click();
  await lib.locator('.lib-hero').waitFor();
  assert.equal(await lib.locator('.lib-cover').count(),4);
  await shot('desktop');
  for(const [width,height,theme] of [[800,600,'paper'],[980,640,'light'],[1440,820,'classic']]){
    await page.setViewportSize({width,height});
    await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
    await page.waitForTimeout(150);
    assert(await lib.evaluate(n=>n.scrollWidth<=n.clientWidth+1),'library overflow '+width);
    await shot('size-'+width);
  }
  await b('Большой экран','Big screen').click();
  await page.waitForFunction(()=>document.fullscreenElement?.id==='libraryPage');
  await shot('tv');
  const before=await page.evaluate(()=>document.activeElement?.outerHTML);
  await page.keyboard.press('ArrowRight');
  assert.notEqual(await page.evaluate(()=>document.activeElement?.outerHTML),before);
  await page.evaluate(()=>window.pad.buttons[12].pressed=true);
  await page.waitForFunction(()=>document.querySelector('.lib-hint').textContent.includes('A '));
  await page.evaluate(()=>window.pad.buttons[12].pressed=false);
  await lib.locator('.lib-tv-search').click();
  const sort=lib.locator('.lib-filters select').first();
  await sort.focus();
  for(const [index,value] of [[15,'name'],[14,'recent']]){
    await page.evaluate(index=>window.pad.buttons[index].pressed=true,index);
    await page.waitForFunction(value=>document.querySelector('.lib-filters select').value===value,value);
    await page.evaluate(index=>window.pad.buttons[index].pressed=false,index);
  }
  await b('Выйти из полноэкранного режима','Leave full screen').click();
  await page.waitForFunction(()=>!document.fullscreenElement);
  await lib.locator('.lib-filters input').fill('mosaic');
  assert.equal(await lib.locator('.lib-cover').count(),1);
  await lib.locator('.lib-filters input').fill('');
  await lib.locator('[data-control=downloads]').click();
  await b('Пауза','Pause').click();await b('Продолжить','Resume').click();
  assert.equal((await op('pause')).length,1);assert.equal((await op('resume')).length,1);
  await lib.locator('[data-control=home]').click();
  await b('Подробнее','Details').click();
  await b('Играть в текущую','Play current version').click();
  assert.equal((await op('launch')).length,0);
  await dialog.locator('[data-control=confirm]').click();
  assert.equal((await op('launch')).length,1);
  await b('Обновить','Update').click();
  await dialog.locator('.primary').click();
  await b('Играть','Play').waitFor();
  assert.equal((await op('install')).length,1);
  await b('Проверить файлы','Verify files').click();
  assert.equal((await op('verify')).length,1);
  await b('＋ Создать игру','＋ Create game').click();
  await next();
  assert(await dialog.locator('.lib-error').textContent());
  await dialog.locator('[name=title]').fill('Demo Quest');
  await dialog.locator('[name=version]').fill('0.2');
  await dialog.locator('[name=description]').fill('Game prototype');
  await b('Добавить изображение','Add image').click();await next();
  await b('Выбрать ZIP','Choose ZIP').click();
  await dialog.locator('[name=entry]').waitFor();await next();
  assert.equal(await dialog.locator('input:checked').count(),0);
  await dialog.locator('.lib-people input').first().check();
  await next();assert.equal((await op('publish')).length,0);
  await dialog.locator('.lib-check input:visible').check();await next();
  await lib.locator('.lib-hero h2').filter({hasText:'Demo Quest'}).first().waitFor();
  const [publish]=await op('publish');
  assert.deepEqual(publish.friends,[people[1]]);assert.equal(publish.entry,'Demo.exe');
  assert.equal(publish.card.art.length,1);assert.equal(publish.card.title,'Demo Quest');
  await b('Доступ к игре','Game access').click();
  assert(await dialog.locator('.lib-check input').first().isChecked());
  await dialog.locator('input[type=date]').fill('2099-12-01');
  await dialog.locator('.primary').click();
  await dialog.waitFor({state:'hidden'});
  const [audience]=await op('audience');
  assert.deepEqual(audience.friends,[people[1]]);assert(audience.until>Date.now());
  await b('Отозвать доступ','Revoke access').click();await dialog.locator('[data-control=confirm]').click();
  assert.equal((await op('revoke')).length,1);
  await page.click('#homeDirectory');assert(await lib.isHidden());
  console.log('PASS library '+lang+': workspace navigation, themes, fullscreen, simulated gamepad, transfer actions, launch consent, update, publish, revoke.');
};
