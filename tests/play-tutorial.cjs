'use strict';
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict');

// Captures only the two isolated renderer pages. Nothing from the Windows desktop.
module.exports=function recorder(){
  const stages={
    room:['#playBtn','В комнате откройте вкладку «Играть вместе» рядом с чатом.','Select Play together next to Chat in your LINK room.'],
    assistance:['#helpPcWindow','«Помощь другу» → «Управление окном». Печать и поиск в строке Chrome разрешаются отдельно.','Help a friend → Control one window. Allow typing and Chrome address bar search separately.'],
    propose:['[data-action="gamePropose"]','Если игра на ПК гостя, он может нажать «Предложить свою игру».','If the guest has the game, they can choose Offer to host.'],
    hosting:['[data-action="gameApprove"]','Создатель комнаты выбирает «Передать роль». Прежние ходы завершатся.','The room creator chooses Hand over. Previous turns end.'],
    delegated:['[data-action="gameReturn"]','Новый ведущий сам выбирает окно. Здесь вернём роль и продолжим звонок.','The new host chooses a window. Here we hand back and stay on the call.'],
    request:['#playPlaces','Выберите управление и желаемое место. Нажмите «Попросить место P2».','Pick your controls and preferred seat. Select Request seat P2.'],
    intro:['#playChoose','Ведущий видит заявку под кнопкой «Выбрать окно». Нажмите её, чтобы начать настройку показа.','The host sees the request below Choose window. Select that button to set up sharing.'],
    overlay:['#playOverlayTitle','Нажмите Shift + Ё над Tab. Откроется та же вкладка поверх комнаты. Для возврата нажмите сочетание снова.','Press Shift + Backquote above Tab to open the same panel over your room. Press again to go back.'],
    source:['#startShare','Выберите окно игры или приложения и звук. «Быстрый отклик» запрашивает до 60 кадров/с.','Choose the game or app window and audio. Low latency requests up to 60 fps.'],
    options:['#playQuickSeats','Включите «Использовать выбор игроков». Предложите P2 или нажмите «Настроить вручную».','Enable Use player preferences. Offer P2 or select Adjust manually.'],
    counter:['#playSlot','Нажмите «Настроить». Если P2 не подходит, предложите, например, P3.','Select Review. If P2 is not suitable, try P3 instead.'],
    xinput:['#playXboxConsent','Для XInput нужен драйвер на ПК ведущего. Геймпад виден всей системе. Здесь выберем клавиши.','XInput requires a compatible driver on the host. The virtual controller is system-wide. Here we will use keys.'],
    hotseat:['#playMode input[value="pointer"]','Для игры по очереди выберите «Мышь». Гость вернёт ход по Ctrl + Shift + F8.','For turn-based play, choose Mouse. Your guest can press Ctrl + Shift + F8 to return the turn.'],
    offer:['#playOfferBtn','Проверьте управление и нажмите «Предложить место P3». В игре панель открывается по Shift + Ё.','Check the controls and select Offer seat P3. In game, press Shift + Backquote to open the panel.'],
    counterReply:['#playDecline','Гость может отклонить замену. В этом примере ведущий затем предлагает P2.','Guests can decline a different seat. Here the host then offers P2.'],
    watch:['#playWatch','Друг открывает приглашение и нажимает «Смотреть игру». Это только просмотр.','Your friend opens the invitation and selects Watch game. This does not grant control.'],
    'test-ps5':['#inputStyle','Откройте «Схему кнопок». Подсветка показывает нажатия, движение стиков и ход курков.','Open Button layout. Check highlighted buttons, sticks and trigger pressure.'],
    mapping:['#inputTo','Нажмите кнопку на схеме и выберите действие. У каждого профиля свои кнопки, мёртвые зоны и миниатюра.','Click a button on the diagram and choose an action. Profiles keep their own bindings, dead zones and overlay.'],
    'test-keyboard':['#inspectKeys','Для проверки клавиатуры нажмите несколько клавиш. Игра их не получит. Esc закроет проверку.','Test several keys at once. No test input reaches the game. Press Esc to close.'],
    pad:['#playPad','Для клавиш можно выбрать геймпад. Проверьте кнопки, раскладку и порог стика.','For keyboard controls, optionally choose a controller. Check the buttons, layout and stick threshold.'],
    accept:['#playAccept','Проверьте игру и кнопки. Можно отметить «Сразу на весь экран». Для начала нажмите «Взять управление».','Check the preview and controls. Optionally select Start in full screen. Choose Take control to begin.'],
    turn:['#playFullscreen','Ведущий возвращается в игру. Зелёная рамка показывает, что ход у гостя.','The host switches back to the game. A green border means it is the guest’s turn.'],
    full:['','F меняет режим экрана. Esc передаётся в игру. Чтобы вернуть ход, нажмите Ctrl + Shift + F8.','F toggles full screen. Esc goes to the game. To return your turn, press Ctrl + Shift + F8.'],
    streamAudio:['#playerMute','Динамик внизу отключает звук стрима только у вас. Разговор и управление сохраняются.','The speaker at the bottom mutes the stream for you only. Voice chat and controls stay active.'],
    inplay:['#playBarOverlay','Подведите мышь к верхнему краю игры. «Оверлей» или Shift + Ё откроет панель игроков.','Move to the top of the game. Select Overlay or press Shift + Backquote to open the player panel.'],
    roster:['#playOverlayClose','Откройте список участников по счётчику. Нажмите Esc, чтобы вернуться в игру.','Select the participant count to see the roster. Press Esc to return to the game.'],
    pause:['#playResume','P ставит ввод на паузу. Нажмите «Продолжить». При сворачивании игры место тоже сохраняется.','P pauses input. Select Resume. Minimizing the game also keeps your seat.'],
    end:['','Ctrl + Shift + F9 у ведущего останавливает управление. Показ продолжается.','The host can stop control with Ctrl + Shift + F9. Sharing continues.'],
    shared:['#turnToggle','Для пошаговой игры выберите «Играть по очереди».','For a hotseat game, choose Take turns.'],
    players:['.turn-player','Нажмите на имена друзей, которым разрешаете мышь и клавиши. Ещё одно нажатие отзовёт доступ.','Select the friends allowed to use the mouse and keys. Select a friend again to revoke access.'],
    take:['#playQuickTurn','Гость нажимает «Взять ход». Взять и вернуть ход можно и по Ctrl + Shift + F8.','Select Take turn. Ctrl + Shift + F8 takes or returns the turn.']
  };
  const photos=[];
  return {
    async shot(page,key){
      if(!stages[key])return;
      assert.equal(await page.locator('html').getAttribute('lang'),'ru');
      const [selector,ru,en]=stages[key];
      if(selector)await page.locator(selector).evaluate(el=>el.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'}));
      await page.waitForTimeout(330);
      const still=await page.screenshot({animations:'disabled'});
      let pointer=still;
      if(selector){
        const el=page.locator(selector);await el.waitFor();
        await el.evaluate(button=>{
          const rect=button.getBoundingClientRect(),ring=document.createElement('span');
          ring.id='tutorial-pointer';
          ring.style.cssText='position:fixed;pointer-events:none;z-index:30000;width:26px;height:26px;border-radius:50%;border:3px solid white;box-shadow:0 0 0 4px #11736d,0 0 0 9px #88ecda55;transform:translate(-50%,-50%);left:'+(rect.x+rect.width*.65)+'px;top:'+(rect.y+rect.height*.62)+'px';
          (button.closest('dialog')||document.fullscreenElement||document.body).append(ring);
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
          const frames=['turn','end','offer','full','streamAudio','watch','source','pause'].includes(key)?19:14;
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
