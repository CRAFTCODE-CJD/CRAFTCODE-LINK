'use strict';
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict');

// Captures only the two isolated renderer pages. Nothing from the Windows desktop.
module.exports=function recorder(){
  const stages={
    room:['#playBtn','В своей комнате LINK нажмите «Играть вместе».','Choose Play together in your LINK room.'],
    intro:['#playChoose','Выберите игру. Устанавливать её другу не нужно.','Choose a game. Your friend does not need to install it.'],
    source:['#startShare','Выберите окно и звук. «Быстрый отклик» запрашивает до 60 кадров/с.','Choose the window and audio. Low latency requests up to 60 fps.'],
    offer:['#playOfferBtn','Выберите друга, место и управление. Нажмите «Предложить ход». В игре панель открывается по Shift + Ё.','Choose a friend, seat and controls. Select Offer a turn. In game, press Shift + Backquote to open the panel.'],
    watch:['#playWatch','Друг открывает приглашение и нажимает «Смотреть игру». Это только просмотр.','Your friend opens the invitation and selects Watch game. This does not grant control.'],
    'test-ps5':['#inputStyle','Откройте «Схему кнопок». Подсветка показывает нажатия, движение стиков и ход курков.','Open Button layout. Check highlighted buttons, sticks and trigger pressure.'],
    mapping:['#inputTo','Нажмите кнопку на схеме и выберите действие. У каждого профиля свои кнопки, мёртвые зоны и миниатюра.','Click a button on the diagram and choose an action. Profiles keep their own bindings, dead zones and overlay.'],
    'test-keyboard':['#inspectKeys','Для проверки клавиатуры нажмите несколько клавиш. Игра их не получит. Esc закроет проверку.','Test several keys at once. No test input reaches the game. Press Esc to close.'],
    pad:['#playPad','Для клавиш можно выбрать геймпад. Проверьте кнопки, раскладку и порог стика.','For keyboard controls, optionally choose a controller. Check the buttons, layout and stick threshold.'],
    accept:['#playAccept','Проверьте игру и кнопки. Можно отметить «Сразу на весь экран». Для начала нажмите «Взять управление».','Check the preview and controls. Optionally select Start in full screen. Choose Take control to begin.'],
    turn:['#playFullscreen','Ведущий возвращается в игру. Зелёная рамка показывает, что ход у гостя.','The host switches back to the game. A green border means it is the guest’s turn.'],
    full:['','F меняет режим экрана, Esc возвращает ход. Сверху видны качество и частота кадров, снизу — громкость.','F toggles full screen. Esc returns the turn. Check the incoming format at the top and adjust volume at the bottom.'],
    pause:['#playResume','P ставит ввод на паузу. Нажмите «Продолжить». При сворачивании игры место тоже сохраняется.','P pauses input. Select Resume. Minimizing the game also keeps your seat.'],
    end:['','Ctrl + Shift + F9 у ведущего останавливает управление. Показ продолжается.','The host can stop control with Ctrl + Shift + F9. Sharing continues.']
  };
  const photos=[];
  return {
    async shot(page,key){
      if(!stages[key])return;
      assert.equal(await page.locator('html').getAttribute('lang'),'ru');
      const [selector,ru,en]=stages[key];
      await page.waitForTimeout(330);
      const still=await page.screenshot({animations:'disabled'});
      let pointer=still;
      if(selector){
        const el=page.locator(selector);await el.waitFor();
        await el.evaluate(button=>{
          const rect=button.getBoundingClientRect(),ring=document.createElement('span');
          ring.id='tutorial-pointer';
          ring.style.cssText='position:fixed;pointer-events:none;z-index:30000;width:26px;height:26px;border-radius:50%;border:3px solid white;box-shadow:0 0 0 4px #11736d,0 0 0 9px #88ecda55;transform:translate(-50%,-50%);left:'+(rect.x+rect.width*.65)+'px;top:'+(rect.y+rect.height*.62)+'px';
          (button.closest('dialog')||document.body).append(ring);
        });
        pointer=await page.screenshot({animations:'disabled'});
        await page.evaluate(()=>document.querySelector('#tutorial-pointer')?.remove());
      }
      photos.push({key,ru,en,still,pointer});
    },
    async encode(){
      assert.deepEqual(photos.map(p=>p.key),Object.keys(stages));
      const dir=await fs.mkdtemp(path.join(os.tmpdir(),'link-play-guide-'));
      try{
        let index=0,posterFrame;
        const cues=[];
        for(const {key,ru,en,still,pointer} of photos){
          cues.push({frame:index,ru,en});
          if(key==='offer')posterFrame=index+2;
          const frames=['turn','end','offer','full','watch','source','pause'].includes(key)?19:14;
          for(let n=0;n<frames;n++){
            await fs.writeFile(path.join(dir,String(index++).padStart(5,'0')+'.png'),n<frames-4?still:pointer);
          }
        }
        await require('./tutorial-encode.cjs')({name:'play',dir,index,posterFrame,cues});
      }finally{
        assert.equal(path.dirname(dir),path.resolve(os.tmpdir()));
        assert(path.basename(dir).startsWith('link-play-guide-')&&!(await fs.lstat(dir)).isSymbolicLink());
        await fs.rm(dir,{recursive:true,force:true,maxRetries:3});
      }
    }
  };
};
