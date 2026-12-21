'use strict';
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict');

module.exports=async function record(page){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'link-library-tutorial-'));
  const name='library',cues=[];
  let index=0,posterFrame;
  const cue=(ru,en)=>cues.push({ru,en,frame:index});
  const capture=async frames=>{
    const data=await page.screenshot({animations:'disabled'});
    for(let i=0;i<frames;i++)await fs.writeFile(path.join(dir,String(index++).padStart(5,'0')+'.png'),data);
  };
  async function click(selector){
    const target=page.locator(selector).first();
    await target.scrollIntoViewIfNeeded();
    await target.evaluate(b=>{
      const r=b.getBoundingClientRect();
      const ring=document.createElement('div');ring.id='tutorial-pointer';
      ring.style.cssText='position:fixed;pointer-events:none;z-index:99999;width:30px;height:30px;border:3px solid #fff;border-radius:50%;box-shadow:0 0 0 5px #76dbc077;transform:translate(-50%,-50%);left:'+(r.x+Math.min(r.width/2,80))+'px;top:'+(r.y+r.height/2)+'px';
      (b.closest('dialog')||document.fullscreenElement||document.body).append(ring);
    });
    await capture(3);await page.evaluate(()=>document.querySelector('#tutorial-pointer')?.remove());
    await target.click();await page.waitForTimeout(280);
  }
  try{
    assert.equal(await page.evaluate(()=>document.documentElement.lang),'ru');
    await page.setViewportSize({width:1280,height:720});
    cue('Выберите «Игры» в меню LINK. Это пример на демонстрационных данных.','Choose Games in LINK. This example uses demo data.');
    await click('#navLibrary');await page.waitForSelector('.lib-hero');await capture(8);
    cue('Откройте «Большой экран». Листайте игры стрелками. Нажмите ↓ для перехода к действиям.','Open Big screen. Browse games with the arrows and press ↓ to reach the actions.');
    await click('.lib-expand');await page.waitForSelector('.lib-picker');await capture(5);
    await page.keyboard.press('ArrowRight');await page.waitForTimeout(430);await capture(6);
    await page.keyboard.press('ArrowDown');await capture(6);await click('.lib-expand');
    await page.waitForFunction(()=>!document.fullscreenElement);
    cue('В разделе «От друзей» откройте приглашение.','Select From friends and open an invitation.');
    await click('.lib-tabs [data-control=invites]');await capture(5);await click('[data-game=c]');await capture(6);
    cue('Проверьте автора и версию игры. Нажмите «Установить».','Check the publisher and game version, then select Install.');
    await capture(6);await click('.lib-hero .primary');await capture(4);
    cue('Выберите папку библиотеки. Сверьте нужное место со свободным.','Choose a library folder and check available disk space.');
    await page.selectOption('dialog[open] [name=rootId]','two');await capture(12);
    cue('Подтвердите установку. Для загрузки нужен источник в сети.','Confirm installation. A source must be online to download.');
    await click('dialog[open] .primary');await page.waitForSelector('.lib-manage [data-control=verify]');await capture(9);
    posterFrame=index-2;
    cue('В карточке можно проверить файлы или перенести игру.','Use the game page to verify files or move the game.');
    await click('.lib-manage [data-control=verify]');await capture(10);
    cue('Нажмите «Играть». Сверьте версию и автора. Подтверждайте запуск, только если доверяете источнику.','Select Play. Check the version and publisher. Only launch the game if you trust the source.');
    await click('.lib-hero .primary');await page.waitForSelector('.lib-launch-note');await capture(20);
    assert(!await page.evaluate(()=>window.operations.some(op=>op.op==='launch')));
    await page.keyboard.press('Escape');
    await page.locator('.lib-launch').waitFor({state:'detached'});
    cue('Для своего плейтеста нажмите «Создать игру». Укажите название и версию.','For your own playtest, choose Create game and enter a title and version.');
    await click('.lib-head button:nth-of-type(2)');
    await page.fill('.lib-publisher [name=title]','Skyline');
    await page.fill('.lib-publisher [name=version]','1.2');
    await capture(11);
    cue('Первое изображение станет обложкой, второе фоном. Нажмите миниатюру, чтобы сменить обложку.','The first image is the cover and the second is the background. Select a thumbnail to change the cover.');
    await click('.lib-assets button:first-child');await capture(4);
    await click('.lib-assets button:first-child');await capture(4);
    await click('.lib-edit-shots .lib-shot:nth-child(2) button:first-child');await capture(9);
    posterFrame=index-2;
    cue('Через «Добавить видео» выберите MP4 или WebM до 64 МиБ. Проверьте видео до публикации.','Use Add video for one MP4 or WebM up to 64 MiB. Preview it before publishing.');
    await page.setInputFiles('.lib-publisher input[type=file]',path.resolve('src/renderer/assets/tutorials/chat.mp4'));
    await page.waitForSelector('.lib-video-draft video');
    await page.locator('.lib-video-draft').scrollIntoViewIfNeeded();
    await page.waitForTimeout(650);await capture(18);
    cue('Добавьте сборку, выберите получателей и проверьте доступ. Оставьте LINK в сети для загрузки.','Add the build, select recipients and review access. Keep LINK online for downloads.');
    await click('.lib-publisher [data-control=next]');await capture(17);
    await require('./tutorial-encode.cjs')({name,dir,index,posterFrame,cues});
  }finally{
    if(path.dirname(dir)!==path.resolve(os.tmpdir())||!path.basename(dir).startsWith('link-library-tutorial-'))throw Error('Unexpected capture path');
    await fs.rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:200});
  }
};
