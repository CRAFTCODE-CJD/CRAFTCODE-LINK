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
      {...standard,key:'a',title:'Skyline',genre:'Adventure',installed:true,installedVersion:'1.1',installedBuildId:'a'.repeat(64),update:true,rollback:true,lastPlayed:Date.now()},
      {...standard,key:'b',title:'Winter Lights',online:false,groups:['team']},
      {...standard,key:'c',title:'Mosaic',favorite:true,channel:'release'},
      {...standard,key:'d',title:'Tide',channel:'release',installed:true,installedVersion:'1.2',sharing:true},
      {...standard,key:'e',title:'Drift',transfer:{status:'download',done:61440000,total:183222400,rate:2144000}}
    ].map(g=>({...g,gameId:g.key==='a'?'d':g.key==='d'?'a':g.key}));
    const roots=[{id:'one',path:'Disk A',free:8e9},{id:'two',path:'Disk B',free:12e9}];
    const state={active:true,me,games,roots,groups:[{id:'team',name:'Team'}],friends:[{id:author,name:'Борис'}]};
    window.longShelf=()=>{
      for(let i=0;i<42;i++)games.push({...standard,key:'demo'+i,title:'Long game '+i+' '+ 'Studio '.repeat(7),description:'Long description. '.repeat(18),author:'Long publisher name',genre:'Strategy and tactics',controls:'Keyboard and gamepad'});
      games[games.length-1].title='Last game '+ 'Title '.repeat(10);
    };
    window.operations=[];
    window.craftlink.library=async raw=>{
      const {op,key,profile}=raw;
      if(op==='list')return structuredClone(state);
      if(profile!==me)throw Error('Missing profile');
      window.operations.push(raw);
      const g=games.find(x=>x.key===key);
      if(op==='cache-size')return {bytes:212345678,games:2,skipped:1,token:'demo'};
      if(op==='cache-progress'&&raw.token==='demo')return {bytes:123456789};
      if(op==='stop-cache'&&raw.token==='demo'){window.endClean({bytes:123456789,games:1,skipped:0,stopped:true});return true;}
      if(op==='clear-cache'&&raw.token==='demo'){
        if(!window.endClean)return new Promise(resolve=>window.endClean=resolve);
        return {bytes:123456789,games:1,skipped:2};
      }
      if(op==='favorite')g.favorite=!g.favorite;
      if(op==='pause')g.transfer.status='paused';
      if(op==='resume')g.transfer.status='download';
      if(op==='estimate')return {required:200000000,download:4000000};
      if(op==='install'){g.installed=true;g.update=false;g.rootId=raw.rootId;g.installedVersion=g.version;}
      if(op==='art'){
        const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;
        const ctx=canvas.getContext('2d');
        const n=window.operations.filter(a=>a.op==='art').length;
        ctx.fillStyle=['#132957','#8f3853','#50458e'][n-1];ctx.fillRect(0,0,640,360);
        ctx.fillStyle='#ffcb74';ctx.beginPath();ctx.arc(n*145,142,88,0,Math.PI*2);ctx.fill();
        for(let i=0;i<32;i++){
          ctx.fillStyle=i%2?'#191937':'#302544';ctx.fillRect(i*20,234-68*Math.cos(.74*i+n),26,230);
        }
        return canvas.toDataURL('image/jpeg');
      }
      if(op==='video-block')return window.film;
      if(op==='verify')return {valid:true};
      if(op==='import')return {draft:'draft-a',files:[{path:'Demo.exe',size:1024}],executables:['Demo.exe'],bytes:1024,warnings:[]};
      if(op==='publish'){
        window.film=raw.trailer;
        games.push({...standard,...raw.card,trailer:raw.trailer?{size:raw.trailer.byteLength,count:1,mime:'video/mp4'}:null,groups:raw.groups,friends:raw.friends,key:'mine',publisher:me,own:true,author:'Анна',rootId:'one'});
        return 'mine';
      }
      if(op==='revoke')g.revoked=true;
      return true;
    };
    window.pad={id:'Xbox Demo',mapping:'standard',axes:[0,0],buttons:Array.from({length:16},()=>({pressed:false}))};
    Object.defineProperty(navigator,'getGamepads',{value:()=>[window.pad]});
  },people);
  await page.bringToFront();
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
  await page.click('#navLibrary');
  const lib=page.locator('#libraryPage');
  const b=(ru,en)=>lib.getByRole('button',{name:label(ru,en),exact:true}).first();
  const op=name=>page.evaluate(op=>window.operations.filter(item=>item.op===op).map(({trailer,...rest})=>rest),name);
  const dialog=lib.locator('dialog[open]').last();
  const next=()=>dialog.locator('[data-control=next]').click();
  await lib.locator('.lib-hero').waitFor();
  assert.equal(await lib.locator('.lib-cover').count(),4);
  await shot('desktop');
  await b('Хранилище и сеть','Storage & network').click();
  const scan=lib.locator('[data-control=cache-review]');
  await scan.focus();await page.keyboard.press('Enter');
  await dialog.locator('[data-control=confirm]').waitFor();
  await page.keyboard.press('Escape');
  assert.equal((await op('clear-cache')).length,0);
  await scan.click();
  await dialog.locator('[data-control=confirm]').click();
  await dialog.locator('progress[value="123456789"]').waitFor();
  await shot('cache-progress');
  await dialog.locator('[data-control=stop-cache]').press('Enter');
  await lib.locator('.lib-cache-review small').filter({hasText:/Остановлено|Stopped/}).waitFor();
  assert.equal((await op('stop-cache')).length,1);
  await scan.click();await dialog.locator('[data-control=confirm]').click();
  await lib.locator('.lib-cache-review small').filter({hasText:/^(Освобождено|Freed)/}).waitFor();
  assert.equal((await op('clear-cache')).length,2);
  await shot('cache');
  await page.keyboard.press('Escape');
  await lib.locator('[data-control="page:1"]').click();
  assert.equal(await lib.locator('.lib-hero h2').textContent(),'Winter Lights');
  await lib.locator('[data-control="page:-1"]').click();
  assert.equal(await lib.locator('.lib-hero h2').textContent(),'Skyline');
  const tilePlay=lib.locator('[data-control="play:d"]');
  await tilePlay.focus();await page.keyboard.press('Enter');
  assert.equal(await dialog.locator('.lib-launch-title').innerText(),'Tide');
  assert.deepEqual(await dialog.locator('.lib-launch-row bdi').allTextContents(),['1.2','Борис']);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.equal((await op('launch')).length,0,'Opening the shortcut does not launch a game');
  await lib.evaluate(node=>node.scrollTop=0);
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
  assert.equal(await lib.locator('.lib-pick:focus strong').innerText(),'Skyline');
  for(const [width,height] of [[800,600],[1920,1080],[2560,1440],[1440,820]]){
    await page.setViewportSize({width,height});
    await page.waitForTimeout(120);
    const fits=await lib.evaluate(n=>{
      const end=n.querySelector('.lib-spotlight .lib-line').getBoundingClientRect().bottom;
      return n.scrollWidth<=n.clientWidth+1&&end<=n.querySelector('.lib-hint').getBoundingClientRect().top;
    });
    if(width===800||width===2560)await shot('tv-'+width);
    assert(fits,'TV action row must be visible at '+width);
  }
  const before=await page.evaluate(()=>document.activeElement?.outerHTML);
  await page.keyboard.press('ArrowRight');
  assert.notEqual(await page.evaluate(()=>document.activeElement?.outerHTML),before);
  assert.equal(await lib.locator('.lib-hero h2').textContent(),'Winter Lights');
  await page.keyboard.press('ArrowDown');
  assert(await page.locator('.lib-spotlight button:focus').count());
  await page.keyboard.press('ArrowUp');
  assert.equal(await lib.locator('.lib-pick:focus strong').textContent(),'Winter Lights');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await lib.locator('.lib-specs').waitFor();
  assert.equal(await lib.locator('.lib-hero h2').textContent(),'Mosaic');
  await page.evaluate(()=>window.pad.buttons[1].pressed=true);
  await page.waitForFunction(()=>document.querySelector('.lib-pick:focus strong')?.textContent==='Mosaic');
  await page.evaluate(()=>window.pad.buttons[1].pressed=false);
  await shot('tv-selected');
  await page.evaluate(()=>window.pad.buttons[12].pressed=true);
  await page.waitForFunction(()=>document.activeElement?.closest('.lib-tabs')&&document.querySelector('.lib-hint').textContent.includes('A '));
  await page.evaluate(()=>window.pad.buttons[12].pressed=false);
  await page.waitForFunction(()=>document.querySelectorAll('.lib-hint svg.prompt-icon').length===6);
  await page.waitForTimeout(100);
  await page.evaluate(()=>{window.pad.id='DualSense';window.pad.buttons[12].pressed=true;});
  await page.waitForFunction(()=>document.querySelector('.lib-hint').textContent.includes('× '));
  await page.evaluate(()=>window.pad.buttons[12].pressed=false);
  await shot('tv-ps5');
  await page.keyboard.press('Shift');
  assert.match(await lib.locator('.lib-hint').textContent(),/Enter/);
  await page.evaluate(()=>{window.pad.id='Xbox Demo';});
  for(const [index,route] of [[5,'installed'],[4,'home']]){
    await page.evaluate(index=>window.pad.buttons[index].pressed=true,index);
    await lib.locator('.lib-tabs [data-control='+route+'][aria-pressed=true]').waitFor();
    await page.evaluate(index=>window.pad.buttons[index].pressed=false,index);
  }
  assert.equal(await lib.locator('.lib-pick:focus strong').textContent(),'Mosaic');
  await page.evaluate(()=>window.pad.buttons[2].pressed=true);
  await page.waitForFunction(()=>window.operations.some(o=>o.op==='favorite'&&o.key==='c'));
  await page.evaluate(()=>window.pad.buttons[2].pressed=false);
  await page.evaluate(()=>window.pad.buttons[3].pressed=true);
  await lib.locator('.lib-filters input').waitFor();
  await page.evaluate(()=>window.pad.buttons[3].pressed=false);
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
  assert.equal(await dialog.locator('.lib-launch-title').innerText(),'Skyline');
  assert.deepEqual(await dialog.locator('.lib-launch-row bdi').allTextContents(),['1.1','Борис']);
  assert.equal(await page.evaluate(()=>document.activeElement.textContent),label('Отмена','Cancel'));
  await shot('launch');
  await page.keyboard.press('Escape');
  await lib.locator('.lib-launch').waitFor({state:'detached'});
  assert.equal((await op('launch')).length,0);
  await b('Играть в текущую','Play current version').click();
  await dialog.locator('[data-control=confirm]').click();
  assert.equal((await op('launch')).length,1);
  assert.equal((await op('launch'))[0].buildId,'a'.repeat(64));
  assert.equal((await op('launch'))[0].version,'1.1');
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
  for(let i=0;i<3;i++)await b('Добавить изображение','Add image').click();
  const shots=dialog.locator('.lib-edit-shots img');
  const cover=await shots.nth(1).getAttribute('src');
  await shots.nth(1).click();assert.equal(await shots.first().getAttribute('src'),cover);
  await dialog.locator('input[type=file]').setInputFiles({name:'invalid.webm',mimeType:'video/webm',buffer:Buffer.from('bad')});
  await dialog.locator('.lib-error:not(:empty)').waitFor();
  await dialog.locator('input[type=file]').setInputFiles(path.resolve('src/renderer/assets/tutorials/chat.mp4'));
  await dialog.locator('.lib-video-draft video').waitFor();
  await dialog.locator('.lib-dialog-body').evaluate(n=>n.scrollTop=0);
  await shot('publisher');
  await next();
  await b('Выбрать ZIP','Choose ZIP').click();
  await dialog.locator('[name=entry]').waitFor();await next();
  assert.equal(await dialog.locator('input:checked').count(),0);
  await dialog.locator('.lib-people input').first().check();
  await next();assert.equal((await op('publish')).length,0);
  await dialog.locator('.lib-check input:visible').check();await next();
  await dialog.waitFor({state:'hidden'});
  await lib.locator('.lib-hero h2').filter({hasText:'Demo Quest'}).first().waitFor();
  const [publish]=await op('publish');
  assert.deepEqual(publish.friends,[people[1]]);assert.equal(publish.entry,'Demo.exe');
  assert.equal(publish.card.art.length,3);
  assert.equal((await op('video-block')).length,0);
  await lib.locator('[data-control=screenshot0]').click();
  await page.keyboard.press('ArrowRight');
  assert.equal(await dialog.locator('.lib-dialog-body img').getAttribute('src'),publish.card.art[1]);
  await page.keyboard.press('Escape');
  await lib.locator('[data-control=film]').click();
  await page.waitForFunction(()=>document.querySelector('.lib-cinema video')?.getVideoPlaybackQuality().totalVideoFrames>0);
  await page.keyboard.press('Escape');
  await page.waitForFunction(()=>!document.querySelector('.lib-cinema'));
  await shot('media');
  assert.equal(publish.card.title,'Demo Quest');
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
  await page.keyboard.press('Control+k');
  const jump=page.locator('.jump-dialog[open] .jump-query');
  await jump.fill('Mosaic');
  await page.locator('.jump-option[aria-selected=true]').filter({hasText:'Mosaic'}).waitFor();
  await jump.press('Enter');
  await lib.locator('.lib-specs').waitFor();
  assert.equal(await lib.locator('.lib-hero h2').textContent(),'Mosaic');
  assert.equal((await op('launch')).length,1,'Quick switch opens details without another launch');
  await page.evaluate(()=>window.longShelf());
  await page.click('#navLibrary');
  await b('Большой экран','Big screen').click();
  await lib.locator('.lib-pick').nth(46).waitFor({state:'attached'});
  await lib.locator('.lib-pick').first().focus();
  await page.keyboard.press('End');
  await page.waitForFunction(()=>document.querySelector('.lib-pick:focus strong')?.textContent.startsWith('Last game'));
  await page.setViewportSize({width:800,height:600});
  await page.keyboard.press('Home');await page.keyboard.press('End');
  await page.waitForTimeout(300);
  const endFits=await lib.evaluate(n=>{
    const end=n.querySelector('.lib-spotlight .lib-line').getBoundingClientRect().bottom;
    const active=n.querySelector('.lib-pick:focus').getBoundingClientRect();
    return [active.left>0&&active.right<innerWidth,end,n.querySelector('.lib-hint').getBoundingClientRect().top,n.scrollWidth<=n.clientWidth+1];
  });
  await shot('long-shelf');
  assert(endFits[0]&&endFits[1]<=endFits[2]&&endFits[3],'Long game shelf '+endFits);
  await page.keyboard.press('Home');
  assert.equal(await lib.locator('.lib-pick:focus strong').innerText(),'Skyline');
  console.log('PASS library '+lang+': workspace navigation, themes, fullscreen, simulated gamepad, transfer actions, launch consent, update, publish, revoke.');
};
