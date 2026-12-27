'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
const checkStorageCleanup=require('./storage-controls-desktop.cjs');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

module.exports=async({a,b,single=false})=>{
  const output=path.resolve(process.env.LINK_VISUAL_DIR||'out/qa/help');
  await fs.mkdir(output,{recursive:true});
  const capture=async(client,file)=>{
    // The Windows compositor can transiently lose a hidden-window surface.
    // Retry only that specific capture error, then use the same isolated
    // Playwright page's screenshot. Never capture the desktop or user windows.
    for(let attempt=0;attempt<2;attempt++){
      try{
        const data=await client.app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].capturePage(undefined,{stayHidden:true})).toPNG().toString('base64'));
        await fs.writeFile(file,Buffer.from(data,'base64'));return;
      }catch(error){if(!String(error?.message||error).includes('UnknownVizError'))throw error;await pause(120);}
    }
    await client.page.screenshot({path:file,timeout:5000,animations:'disabled'});
  };
  async function screenshot(client,name){await capture(client,path.join(output,name+'.png'));await pause(350);await capture(client,path.join(output,name+'.png'));}
  async function checkPreviewSettings(client,english){
    const page=client.page;
    await page.click('#settingsBtn');await page.click('#settingsDialog [data-pane=stream]');
    const tester=page.locator('#openInputLab');
    assert.equal(await tester.innerText(),english?'Test controls':'Проверка управления');
    await tester.focus();await page.keyboard.press('Enter');
    await page.waitForSelector('#inputLab[open] .pad-figure');
    await page.click('#inspectKeys');
    await page.keyboard.down('KeyW');
    assert.equal(await page.locator('#inputCurrent').innerText(),english?'W':'W / Ц');
    await page.keyboard.up('KeyW');await page.keyboard.press('Escape');
    await page.waitForSelector('#inputLab',{state:'hidden'});
    assert.ok(await page.locator('#settingsDialog').isVisible());
    await page.waitForSelector('#inputDrawing *',{state:'detached',timeout:2000});
    if(process.platform==='win32'){
      const button=page.locator('#restartPlayback');
      await button.waitFor({state:'visible'});
      assert.equal(await button.innerText(),english?'Restart for gaming':'Перезапустить для игры');
      assert.ok(await button.isEnabled());
      const preference=page.locator('#preferPlayback');
      assert(!await preference.isChecked());
      assert.equal(await page.innerText('#preferPlaybackTitle'),english?'Enable game video reception on startup':'Включать игровой приём при запуске LINK');
      for(const wanted of [true,false]){
        await preference.focus();await page.keyboard.press('Space');
        await page.waitForFunction(async wanted=>{
          const g=await window.craftlink.graphicsStatus(),p=document.querySelector('#preferPlayback');
          return !p.disabled&&p.checked===wanted&&g.preferEarly===wanted&&!g.early;
        },wanted);
      }
      // Exercise the real renderer and IPC. Intercept exit and the child launch
      // so this isolated profile can never spawn a non-test instance.
      await client.app.evaluate(({app})=>{
        const {quit,relaunch}=app;
        globalThis.playbackRestart={restore(){Object.assign(app,{quit,relaunch});}};
        app.relaunch=options=>{globalThis.playbackRestart.args=options.args;};
        app.quit=()=>{globalThis.playbackRestart.exit=true;};
      });
      try{
        await button.focus();await page.keyboard.press('Enter');
        await page.waitForTimeout(300);
        const result=await client.app.evaluate(()=>({exit:globalThis.playbackRestart.exit,args:globalThis.playbackRestart.args}));
        assert(result.exit&&result.args.includes('--force-fieldtrials=WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:16/'));
        const profile=client===a?'alice':'boris';
        assert.deepEqual(result.args.filter(arg=>arg.startsWith('--craftlink-profile=')),['--craftlink-profile='+profile]);
      }finally{await client.app.evaluate(()=>{globalThis.playbackRestart.restore();delete globalThis.playbackRestart;});}
    }
    const select=page.locator('#localScreenPreview');await select.scrollIntoViewIfNeeded();
    assert.equal(await select.inputValue(),'auto');
    assert.deepEqual(await select.locator('option').allTextContents(),english?
      ['Auto · only while focused','Always in the visible room','Off']:
      ['Авто · только в активном окне','Всегда в видимой комнате','Выключен']);
    // The native Windows select popup is not guaranteed to receive key
    // events in a hidden Electron window. Prove real Tab focus separately;
    // if arrow selection cannot be emulated, exercise the ordinary change
    // event and persistence without claiming native keyboard selection.
    await page.locator('#settingsDialog [data-pane=stream]').focus();
    let tabbed=false;
    for(let i=0;i<32;i++){
      await page.keyboard.press('Tab');if(await select.evaluate(el=>document.activeElement===el)){tabbed=true;break;}
    }
    assert(tabbed,'local preview selector must be reachable through Tab navigation');
    await page.keyboard.press('ArrowDown');await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
    const keyboardSelected=await select.inputValue()==='off';
    if(!keyboardSelected){
      await page.keyboard.press('Escape');
      if(!await page.locator('#settingsDialog').evaluate(el=>el.open)){
        await page.click('#settingsBtn');await page.click('#settingsDialog [data-pane=stream]');
      }
      await select.selectOption('off');
      console.log('LIMITED hidden native select option keyboard emulation; Tab focus and ordinary selection/persistence verified',english?'EN':'RU');
    }
    assert.equal(await select.inputValue(),'off');
    assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('craftlink.settings.v1')).localScreenPreview),'off');
    await page.click('#closeSettingsDialog');await page.reload();await page.click('#settingsBtn');await page.click('#settingsDialog [data-pane=stream]');
    assert.equal(await select.inputValue(),'off');
    await select.selectOption('auto');assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('craftlink.settings.v1')).localScreenPreview),'auto');
    await page.click('#closeSettingsDialog');
    console.log('PASS local preview choices, Tab focus, actual change and reload persistence',english?'EN':'RU','keyboard selection',keyboardSelected?'verified':'not emulated');
  }
  async function checkOutputLimits(client,english){
    const page=client.page;
    await page.click('#settingsBtn');await page.click('#settingsDialog [data-pane=voice]');
    const title=page.locator('#outputCeilingHeading');
    await title.scrollIntoViewIfNeeded();
    assert.equal(await title.innerText(),english?'Incoming audio ceiling':'Ограничение входящей громкости');
    assert.equal(await page.locator('#voiceOutputCeiling').inputValue(),'-9');
    assert.equal(await page.locator('#streamOutputCeiling').inputValue(),'-3');
    await page.selectOption('#voiceOutputCeiling','-18');await page.selectOption('#streamOutputCeiling','-12');
    const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem('craftlink.outputCeilings.v1')));
    assert.deepEqual(saved,{voice:-18,system:-12});
    await screenshot(client,english?'output-ceilings-en':'output-ceilings-ru');
    await page.click('#closeSettingsDialog');await page.reload();
    await page.click('#settingsBtn');await page.click('#settingsDialog [data-pane=voice]');
    assert.equal(await page.locator('#voiceOutputCeiling').inputValue(),'-18');
    assert.equal(await page.locator('#streamOutputCeiling').inputValue(),'-12');
    await page.locator('#resetOutputCeilings').focus();await page.keyboard.press('Enter');
    assert.equal(await page.locator('#voiceOutputCeiling').inputValue(),'-9');
    assert.equal(await page.locator('#streamOutputCeiling').inputValue(),'-3');
    await page.click('#closeSettingsDialog');
    const measured=await page.evaluate(async()=>{
      const {protectedOutput}=await import('./audio.mjs');
      const results=[];
      for(const [role,db] of [['voice',-9],['voice',-18],['system',-3],['system',-12]]){
        const context=new OfflineAudioContext(1,48000,48000),source=context.createBufferSource();
        const buffer=context.createBuffer(1,48000,48000),samples=buffer.getChannelData(0);
        for(let i=0;i<samples.length;i++)samples[i]=2*Math.sin(i*2*Math.PI*880/48000);
        source.buffer=buffer;const limiter=protectedOutput(context,context.destination,role);limiter.setCeiling(db);
        source.connect(limiter.input);source.start();
        const rendered=(await context.startRendering()).getChannelData(0);
        let peak=0;for(const sample of rendered)peak=Math.max(peak,Math.abs(sample));
        results.push({role,db,peak});
      }
      return results;
    });
    for(const {db,peak} of measured)assert(peak>0&&peak<=10**(db/20)+.0001,`digital peak ${peak} at ${db} dBFS`);
    assert(measured[1].peak<measured[0].peak&&measured[3].peak<measured[2].peak);
    console.log('PASS actual WebAudio digital ceilings, independent local settings, persistence and keyboard reset',JSON.stringify(measured));
  }
  if(single){
    // Low-memory release check: one isolated profile, ordinary language
    // picker, real installed tutorial assets, no two-client demo recording.
    // The full two-profile demonstration scenario remains the default.
    const page=a.page;
    await page.click('#navFriends');assert(await page.locator('#firstSteps').isVisible());
    await page.click('#welcomeSkip');await page.click('#firstStepsOpen');
    for(let i=1;i<=3;i++){
      assert.equal(await page.locator('#guideStep').innerText(),i+' / 3');
      assert.equal(await page.evaluate(()=>document.activeElement.id),'guideTitle');
      await page.locator('#guideNext').focus();await page.keyboard.press('Enter');
    }
    assert(await page.locator('#firstSteps').isHidden());
    await page.waitForFunction(()=>document.activeElement.id==='bookQuery');
    await page.reload();await page.click('#navFriends');assert(await page.locator('#firstSteps').isHidden());
    for(const english of [false,true]){
      if(english){
        await page.click('#settingsBtn');await page.click('#settingsDialog [data-pane=profile]');
        await page.selectOption('#displayLanguage','en');await page.waitForFunction(()=>document.documentElement.lang==='en');
      }
      const language=english?'en':'ru';
      await page.locator('#networkHelpBtn').focus();await page.keyboard.press('Enter');
      assert(await page.locator('#networkDialog').evaluate(el=>el.open));
      if(english)assert(!/[А-Яа-я]/u.test(await page.locator('#helpArticles').innerText()));
      await checkDiscoveryHelp(a,english?'Retry connection on both PCs':'«Обновить связь» на обоих ПК');
      const searches=english?[
        ['Waiting for media','discovery','does not repeatedly reconnect'],['Preview my screen','screen','Always in the visible room'],
        ['publisher-signed','releases'],['Verifying saved portion','attachments'],['Delete unfinished downloads','storage'],['Search older messages','messages','Ctrl+F'],
      ]:[
        ['Ждём медиаданные','discovery','не начинает постоянные переподключения'],['Предпросмотр своего экрана','screen','Всегда в видимой комнате'],
        ['подписанные сведения','releases'],['Проверка сохранённой части','attachments'],['Удалить незавершённые загрузки','storage'],['Искать дальше','messages','Ctrl+F'],
      ];
      searches.push(...(english?[
        ['Missed call','messages','Call back'],['Insert quote','messages'],['Prioritize files','attachments','256 GiB'],['Help board','calls'],
        ['Cancel file check','attachments','Withdraw access'],['Game connection','play','encoder target bitrate'],['separate connection metrics','diagnostics']
      ]:[
        ['Пропущенный вызов','messages','Перезвонить'],['Вставить цитату','messages'],['Приоритет файлов','attachments','256 ГиБ'],['Общий лимит скорости','attachments','12 файлов'],['Доска помощи','calls'],
        ['Отменить проверку','attachments','Отозвать доступ'],['Соединение игры','play','целевой битрейт кодировщика'],['отдельного видеосоединения','diagnostics']
      ]));
      searches.push(...(english?[
        ['Share control','calls','Allow typing until paused'],['Backspace','play','search button'],['Chrome address bar','play','Ctrl + K']
      ]:[
        ['Дать управление','calls','Разрешить печать до паузы'],['Backspace','play','кнопку поиска'],['адресной строке Chrome','play','Ctrl + K']
      ]));
      for(const [query,topic,phrase] of searches){await page.fill('#helpSearch',query);const item=page.locator(`[data-help-topic=${topic}]`);assert(await item.isVisible());if(phrase)assert((await item.innerText()).includes(phrase));}
      await page.fill('#helpSearch','no-such-topic-0732');assert(await page.locator('#helpNothing').isVisible());await page.fill('#helpSearch','');
      await screenshot(a,'help-single-'+language);
      for(const width of [900,1100,1440]){await page.setViewportSize({width,height:800});assert(await page.locator('#networkDialog').evaluate(dialog=>dialog.scrollWidth<=dialog.clientWidth+1));}
      await page.emulateMedia({reducedMotion:'reduce'});await page.click('#helpExamplesTitle');
      assert(await page.locator('#helpVideo').evaluate(video=>video.paused&&!video.autoplay));
      for(const name of ['chat','call','lan','group','library','play']){
        await page.click('[data-clip='+name+']');
        const playback=await page.locator('#helpVideo').evaluate(async video=>{
          await video.play();await new Promise(resolve=>setTimeout(resolve,900));
          const result={width:video.videoWidth,time:video.currentTime,frames:video.getVideoPlaybackQuality().totalVideoFrames,duration:video.duration};video.pause();return result;
        });
        assert(playback.width>0&&playback.frames>0&&playback.time>0,'installed tutorial must decode');
        await checkCaptions(page,name,language);console.log('PASS installed tutorial decoded',language,name,JSON.stringify(playback));
      }
      await page.locator('#helpVideo').evaluate(video=>video.play());await page.click('#helpExamplesTitle');await page.waitForFunction(()=>document.querySelector('#helpVideo').paused);
      await page.locator('#helpTutorial').focus();await page.keyboard.press('Enter');await page.keyboard.press('Escape');
      await page.waitForFunction(()=>document.activeElement.id==='helpTutorial');
      await page.keyboard.press('Escape');assert(!await page.locator('#networkDialog').evaluate(el=>el.open));
      await checkOutputLimits(a,english);await checkPreviewSettings(a,english);await checkStorageCleanup(a,english);
      console.log('PASS Help searches, responsive layout, keyboard focus/dismissal, local settings and native cleanup consent',language);
    }
    assert(!['ready','starting'].includes((await page.evaluate(()=>window.craftlink.direct({op:'state'}))).game.network.phase));
    console.log('PASS single isolated profile Help RU/EN, all local videos and captions in both languages, preview/output settings and persisted first-run; two-profile demonstrations were not run in this mode.');
    return;
  }
  for(const client of [a,b]){
    await client.page.click('#navFriends');
    assert(await client.page.locator('#firstSteps').isVisible());
    assert(!await client.page.locator('#linkGuide').evaluate(el=>el.open));
    await client.page.click('#welcomeSkip');
  }
  await screenshot(a,'first-steps');
  await a.page.click('#firstStepsOpen');
  for(let i=1;i<=3;i++){
    assert.equal(await a.page.locator('#guideStep').innerText(),i+' / 3');
    assert.equal(await a.page.evaluate(()=>document.activeElement.id),'guideTitle');
    if(i===1)await screenshot(a,'guide-ru');
    await a.page.click('#guideNext');
  }
  assert(await a.page.locator('#firstSteps').isHidden());
  await a.page.waitForFunction(()=>document.activeElement.id==='bookQuery');
  await b.page.click('#firstStepsSkip');await b.page.reload();
  await b.page.click('#navFriends');assert(await b.page.locator('#firstSteps').isHidden());
  await a.page.click('#networkHelpBtn');await a.page.click('#helpTutorial');
  await a.page.keyboard.press('Escape');assert(!await a.page.locator('#linkGuide').evaluate(el=>el.open));
  async function checkDiscoveryHelp(client, expected) {
    await client.page.fill('#helpSearch','VPN');
    const article=client.page.locator('[data-help-topic=discovery]');
    assert(await article.isVisible());
    const articleText=await article.innerText();
    assert(articleText.includes(expected));
    assert(articleText.includes('28'));
    assert(articleText.includes(expected.includes('ПК')?'Резервное подключение':'Fallback connection'));
    assert(articleText.includes(expected.includes('ПК')?'Хронология связи':'Connection timeline'));
    assert(articleText.includes(expected.includes('ПК')?'важных компонентов установки':'critical installation components'));
    assert(articleText.includes(expected.includes('ПК')?'таблицы сетевых маршрутов':'IP route table changes'));
    assert(articleText.includes(expected.includes('ПК')?'не меняет настройки VPN и маршрутов':'does not change VPN or routing settings'));
    assert(articleText.includes(expected.includes('ПК')?'не переключает действующий медиамаршрут сам по себе':'does not switch the active media path on its own'));
    assert(articleText.includes(expected.includes('ПК')?'в обычном режиме отключён':'disabled in ordinary mode'));
    assert(articleText.includes(expected.includes('ПК')?'Ждём медиаданные':'Waiting for media'));
    assert(articleText.includes(expected.includes('ПК')?'Часть медиа восстановлена':'Some media restored'));
    assert(articleText.includes(expected.includes('ПК')?'не начинает постоянные переподключения':'does not repeatedly reconnect'));
    assert(articleText.includes(expected.includes('ПК')?'не включает камеру, микрофон':'does not activate a camera, microphone'));
    await client.page.click('#helpConnectivity');
    const diagnostics=client.page.locator('#connectionFriendHelp');
    await diagnostics.locator('summary').click();
    const diagnosis=await diagnostics.innerText();
    assert(diagnosis.includes(expected));
    assert(diagnosis.includes(expected.includes('ПК')?'обычные комнаты LINK':'ordinary LINK rooms'));
    assert(diagnosis.includes(expected.includes('ПК')?'Хронология связи':'Connection timeline'));
    await client.page.click('#helpHome');
  }
  await checkDiscoveryHelp(a,'«Обновить связь» на обоих ПК');
  await a.page.fill('#helpSearch','отменить заявку');
  assert(await a.page.locator('[data-help-topic=contacts]').isVisible());
  assert.match(await a.page.locator('[data-help-topic=contacts]').innerText(),/Shift\+F10/);
  await a.page.fill('#helpSearch','частоту кадров источника');
  assert(await a.page.locator('[data-help-topic=screen]').isVisible());
  assert((await a.page.locator('[data-help-topic=screen]').innerText()).includes('≤'));
  await a.page.fill('#helpSearch','хрипит');
  assert(await a.page.locator('[data-help-topic=screen]').isVisible());
  assert.match(await a.page.locator('[data-help-topic=screen]').innerText(),/отдачи относится к ПК/);
  await a.page.fill('#helpSearch','отдельный предел видео');
  assert(await a.page.locator('[data-help-topic=screen]').isVisible());
  assert.match(await a.page.locator('[data-help-topic=screen]').innerText(),/не вводят отдельный предел видео/);
  await a.page.fill('#helpSearch','WASAPI');
  assert(await a.page.locator('[data-help-topic=screen]').isVisible());
  assert.match(await a.page.locator('[data-help-topic=screen]').innerText(),/настройки Windows менять не нужно/);
  await a.page.fill('#helpSearch','кадровый конвейер');
  assert(await a.page.locator('[data-help-topic=screen]').isVisible());
  await a.page.fill('#helpSearch','согласованных кодеков WebRTC');
  assert(await a.page.locator('[data-help-topic=screen]').isVisible());
  await a.page.fill('#helpSearch','временное ограничение битрейта');
  assert(await a.page.locator('[data-help-topic=screen]').isVisible());
  await a.page.fill('#helpSearch','сворачиваете LINK');
  assert(await a.page.locator('[data-help-topic=screen]').isVisible());
  await a.page.fill('#helpSearch','Предпросмотр своего экрана');
  assert(await a.page.locator('[data-help-topic=screen]').isVisible());
  assert.match(await a.page.locator('[data-help-topic=screen]').innerText(),/Всегда в видимой комнате/);
  await a.page.fill('#helpSearch','подписанные сведения');
  assert(await a.page.locator('[data-help-topic=releases]').isVisible());
  await a.page.fill('#helpSearch','несколько частей файла');
  assert(await a.page.locator('[data-help-topic=attachments]').isVisible());
  await a.page.fill('#helpSearch','Проверка сохранённой части');
  assert(await a.page.locator('[data-help-topic=attachments]').isVisible());
  await a.page.fill('#helpSearch','Удалить незавершённые загрузки');
  assert(await a.page.locator('[data-help-topic=storage]').isVisible());
  await a.page.fill('#helpSearch','восстановить программу');
  assert(await a.page.getByText('Чтобы исправить установку,', {exact:false}).isVisible());
  await a.page.fill('#helpSearch','видеокруж');
  assert(await a.page.locator('[data-help-topic=attachments]').isVisible());
  assert(await a.page.locator('[data-help-topic=groups]').isHidden());
  await a.page.fill('#helpSearch','Искать дальше');
  assert(await a.page.locator('[data-help-topic=messages]').isVisible());
  assert((await a.page.locator('[data-help-topic=messages]').innerText()).includes('Ctrl+F'));
  await a.page.fill('#helpSearch','цитату');
  assert(await a.page.locator('[data-help-topic=messages]').isVisible());
  assert.match(await a.page.locator('[data-help-topic=messages]').innerText(),/«Ответить»/);
  await a.page.fill('#helpSearch','Передачи файлов');
  assert(await a.page.locator('[data-help-topic=attachments]').isVisible());
  await a.page.fill('#helpSearch','незавершённая часть');
  assert.match(await a.page.locator('[data-help-topic=attachments]').innerText(),/до 1,5 МиБ может скачаться снова/);
  await a.page.fill('#helpSearch','no-such-topic-0714');assert(await a.page.locator('#helpNothing').isVisible());
  await a.page.fill('#helpSearch','');await a.page.click('#closeNetworkDialog');
  await a.page.click('#networkHelpBtn');assert.equal(await a.page.locator('#helpSearch').inputValue(),'');
  await screenshot(a,'help-ru');await a.page.click('#closeNetworkDialog');
  await checkOutputLimits(a,false);
  await checkPreviewSettings(a,false);
  await checkStorageCleanup(a,false);
  for(const client of [a,b]){
    await client.page.evaluate(()=>{
      const pc=window.RTCPeerConnection;
      window.RTCPeerConnection=class extends pc{
        constructor(opts){super({...opts,iceServers:[]});}
        setConfiguration(opts){return super.setConfiguration({...opts,iceServers:[]});}
      };
    });
  }
  async function point(client,selector){
    await client.page.locator(selector).first().scrollIntoViewIfNeeded();
    await client.page.locator(selector).first().evaluate(el=>{
      let ring=document.querySelector('#tutorial-pointer');
      if(!ring){ring=document.createElement('div');ring.id='tutorial-pointer';}
      (el.closest('#attachmentDraft:modal')||document.body).append(ring);
      const rect=el.getBoundingClientRect();
      ring.style.cssText='position:fixed;pointer-events:none;z-index:99999;width:30px;height:30px;border:3px solid #fff;border-radius:50%;box-shadow:0 0 0 5px #76dbc077;transform:translate(-50%,-50%);left:'+(rect.x+Math.min(rect.width/2,80))+'px;top:'+(rect.y+rect.height/2)+'px';
    });
    await pause(650);
  }
  async function click(client,selector){await point(client,selector);await client.page.locator(selector).first().click();}
  async function record(name,client,actions){
    const selection=(process.env.LINK_RECORD_TUTORIALS||'').split(',');
    if(!selection.includes('1')&&!selection.includes(name)){await actions(()=>{},()=>{},()=>{});return;}
    const dir=await fs.mkdtemp(path.join(output,'.frames-'+name+'-'));
    try{
      await captureTutorial(dir,name,client,actions);
    }finally{
      await fs.rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:200});
    }
  }
  async function captureTutorial(dir,name,client,actions){
    let running=true,index=0,posterFrame,screen=client;
    const cues=[];
    await capture(client,path.join(dir,'00000.png'));await pause(350);
    let captureError;
    const loop=(async()=>{try{while(running){const started=Date.now();await capture(screen,path.join(dir,String(index++).padStart(5,'0')+'.png'));await pause(Math.max(0,250-(Date.now()-started)));}}catch(error){captureError=error;running=false;}})();
    // Pick a settled frame after the menu/dialog arrival animation.
    try{await actions(()=>{posterFrame=index+2;},other=>{screen=other;console.log('Camera cut',name,index/4);},(ru,en)=>{
      const frame=cues.length?index:0;
      assert(!cues.length||frame>cues.at(-1).frame,'caption markers must be ordered');
      cues.push({frame,ru,en});
    });}finally{running=false;await loop;}
    if(captureError)throw captureError;
    await require('./tutorial-encode.cjs')({name,dir,index,posterFrame,cues});
  }
  await a.page.click('#navFriends');
  await record('chat',a,async(markPoster,show,cue)=>{
    cue('Откройте друга в списке — появится личный чат.','Open a friend from the list to start a direct chat.');
    await pause(1500);await click(a,'#workspaceContacts .open-person-chat');await pause(2000);
    cue('Введите текст внизу чата и нажмите Enter, чтобы отправить.','Type in the message field at the bottom and press Enter to send.');
    await point(a,'#dmInput');await a.page.locator('#dmInput').pressSequentially('Привет! Соберёмся вечером?',{delay:70});await pause(700);
    await a.page.press('#dmInput','Enter');await pause(2000);
    cue('Правый клик по сообщению открывает доступные действия.','Right-click a message to open its available actions.');
    await point(a,'#dmLog article');await a.page.locator('#dmLog article').first().click({button:'right'});await pause(2500);
    cue('Выберите «Ответить», напишите текст и отправьте.','Choose Reply, type your answer and send it.');
    await a.page.getByRole('menuitem',{name:'Ответить',exact:true}).click();
    await a.page.locator('#dmReplyDraft').waitFor({state:'visible'});
    await a.page.fill('#dmInput','Да, встречаемся!');await pause(1400);await a.page.press('#dmInput','Enter');
    await a.page.locator('#dmLog .has-reply').getByText('Да, встречаемся!').waitFor();await pause(1800);
    cue('Лупа или Ctrl+F открывает поиск по локальной истории чата.','The magnifying glass or Ctrl+F opens search in the local chat history.');
    await click(a,'#dmFind');await a.page.fill('#dmFindQuery','вечером');await pause(900);await click(a,'#dmFindSubmit');
    const match=a.page.locator('#dmFindResults button').filter({hasText:'Соберёмся вечером?'});await match.waitFor();markPoster();await pause(2000);
    cue('Выберите результат, чтобы перейти к сообщению.','Choose the result to jump to the message.');
    await point(a,'#dmFindResults button');await match.click();await pause(1800);
    cue('Скрепкой можно выбрать до 12 файлов за раз.','Use the paperclip to choose up to 12 files at once.');
    const notes=path.join(a.base,'План встречи.txt'),table=path.join(a.base,'Расписание.csv');
    await fs.writeFile(notes,'Подготовить карту и проверить звук.');
    await fs.writeFile(table,'Время,Занятие\n19:00,Проверка звука\n');
    await click(a,'#dmAttach summary');await point(a,'#dmFile');await pause(1050);
    await require('./pick-attachments.cjs')(a.page,'#dmFile',[notes,table],{send:false});
    cue('Проверьте список. Через «Добавить ещё» можно выбрать файлы из другой папки.','Review the list. Use Add more to pick files from another folder.');
    await point(a,'#attachmentDraftAdd');await pause(2800);
    cue('Подпись появится у первого файла. Нажмите «Отправить».','The caption goes with the first file. Select Send.');
    await a.page.fill('#attachmentCaption','На вечер');await point(a,'#attachmentDraftSend');markPoster();await pause(2000);
    await a.page.click('#attachmentDraftSend');await a.page.locator('#attachmentDraft').waitFor({state:'hidden'});
    await a.page.locator('#dmLog').getByText('Расписание.csv',{exact:true}).waitFor();await pause(2000);
    cue('Друг выбирает, какие файлы скачать.','Your friend chooses which files to download.');
    await pause(1800);
  });
  // The highlight belongs to the current step. Retire it before the UI
  // moves, including camera cuts between the two demonstration profiles.
  const clearPoint=client=>client.page.evaluate(()=>document.querySelector('#tutorial-pointer')?.remove());
  async function activate(client,selector){
    await point(client,selector);
    await clearPoint(client);
    await client.page.locator(selector).first().click();
  }
  await clearPoint(a);
  await record('call',a,async(markPoster,show,cue)=>{
    cue('Нажмите значок телефона в личном чате. До ответа звонок можно отменить.','Select the phone icon in a direct chat. You can cancel before your friend answers.');
    await pause(1000);await activate(a,'#dmCall');await b.page.locator('#peerAccept').waitFor();await pause(1500);
    cue('Борис может принять или отклонить звонок Анны.','Boris can accept or decline Anna’s call.');
    show(b);await point(b,'#peerAccept');markPoster();await pause(2000);
    cue('После ответа оба собеседника входят в комнату.','Both friends join the room when Boris answers.');
    await clearPoint(b);await b.page.click('#peerAccept');await a.page.waitForFunction(()=>document.querySelector('#participantsCount').textContent==='2 / 8');show(a);
    await a.page.locator('#chatFind').waitFor();await pause(2000);
    cue('Кнопка «Пригласить» открывает список друзей в сети.','Select Invite to see which friends are online.');
    await point(a,'#roomInviteShortcut');await pause(3100);
    cue('На вкладке «Трансляция» можно заранее настроить качество показа.','Open Stream to adjust quality before sharing.');
    await activate(a,'#studioTab');await a.page.waitForSelector('#studioDock #qualitySelect');
    await point(a,'#qualitySelect');await pause(2400);
    cue('Нажмите «Чат», чтобы вернуться к сообщениям комнаты.','Select Chat to return to the room messages.');
    await activate(a,'#chatHeading');await a.page.waitForSelector('#roomChat:visible');await pause(1800);
    cue('Анна переходит в личный чат. Разговор продолжается.','Anna switches to the direct chat. The call stays connected.');
    await activate(a,'#roomConversation');await pause(1500);await a.page.fill('#dmInput','Я здесь, связь не прерывается.');await a.page.press('#dmInput','Enter');await pause(1500);
    cue('Чтобы вернуться к звонку, выберите «Комната».','To return to the call, select Room.');
    await activate(a,'#navRoom');await pause(2000);
  });
  await a.page.click('#leaveBtn');await a.page.click('#confirmYesBtn');
  for(const client of [a,b])await client.page.click('#navGame');
  await record('lan',a,async(markPoster,show,cue)=>{
    cue('В разделе «Игровая LAN» введите название сети.','Open Game LAN and name your network.');
    await pause(1000);await point(a,'#gameTitle');await a.page.fill('#gameTitle','Вечерний матч');await pause(1000);
    cue('Нажмите «Создать», затем «Пригласить» рядом с именем друга.','Select Create, then Invite next to your friend’s name.');
    await activate(a,'#gameCreate button');await pause(1500);await activate(a,'#gameSendInvite');
    const accept=b.page.locator('#gameInvites').getByRole('button',{name:'Принять',exact:true});
    await accept.waitFor();show(b);cue('Друг выбирает «Принять», чтобы войти в комнату.','Your friend selects Accept to join the room.');
    await point(b,'#gameInvites button:text-is("Принять")');await pause(1600);await clearPoint(b);await accept.click();
    await a.page.waitForFunction(()=>document.querySelector('#gameCount').textContent==='2');show(a);await a.page.locator('#gameFind').waitFor();await pause(2000);
    cue('Договоритесь в чате. Игровая сеть ещё выключена.','Arrange the match in chat. The game network is still off.');
    await point(a,'#gameMessage');await clearPoint(a);await a.page.fill('#gameMessage','Кто создаёт матч?');await a.page.press('#gameMessage','Enter');
    await b.page.fill('#gameMessage','Я создам.');await b.page.press('#gameMessage','Enter');await a.page.locator('#gameHistory').getByText('Я создам.',{exact:true}).waitFor();markPoster();await pause(3500);
    cue('«Только чат» показывает статус сети. Для игры включите сеть на каждом ПК.','Select Chat only to check the network. To play, enable it on each PC.');
    await activate(a,'#gameQuickStatus');await pause(3600);
  });
  await a.page.click('#navFriends');await a.page.click('#groupCreate');
  await a.page.fill('#groupField-name','Вечерняя мастерская');await a.page.click('#groupEditSubmit');
  await a.page.locator('#groupInput:enabled').waitFor();
  await a.page.fill('#groupInput','Встречаемся в голосовом после восьми.');
  await a.page.press('#groupInput','Enter');
  await a.page.locator('#groupLog').getByText('Встречаемся в голосовом после восьми.',{exact:true}).waitFor();
  await a.page.click('#navFriends');
  const demoGroup='#spaceList button';
  await record('group',a,async(markPoster,show,cue)=>{
    cue('Откройте группу слева. Личные сообщения остаются рядом с её каналами.','Open the group in the left rail. Direct messages remain alongside its channels.');
    await pause(1000);await click(a,demoGroup);await a.page.locator('#groupInput:enabled').waitFor();
    cue('Нажмите заголовок списка каналов, чтобы свернуть его. Текущий канал останется виден.','Select a channel category to collapse it. The current channel stays visible.');
    await click(a,'.channel-fold[data-category=text]');await pause(1600);
    await click(a,'.channel-fold[data-category=text]');await pause(900);
    cue('В «Действиях группы» откройте «Оформление группы», выберите тему и сохраните.','In Group actions open Group appearance, choose a theme and save.');
    await pause(1500);await click(a,'#groupOptions');
    const appearance=a.page.locator('#groupManage').getByRole('button',{name:'Оформление группы',exact:true});
    await appearance.click();await point(a,'#groupTheme');await a.page.selectOption('#groupTheme','terracotta');
    await pause(1500);await click(a,'#groupAppearanceSave');await a.page.locator('#groupAppearance').waitFor({state:'hidden'});
    if(await a.page.locator('#groupManage').isVisible())await a.page.click('#groupManageClose');
    await a.page.locator('html[data-theme=terracotta] #groupInput').waitFor();
    await point(a,'#groupChannels [aria-current=true]');markPoster();await pause(1350);
    cue('Нажмите на друга слева. В личном чате снова действует ваше оформление.','Choose a friend on the left. The direct chat restores your personal appearance.');
    await click(a,'#quickPeople button');await a.page.locator('#dmTitle').filter({hasText:'Борис'}).waitFor();
    await pause(1500);cue('Значок группы вернёт вас в прежний канал.','The group icon returns you to the previous channel.');
    await click(a,demoGroup);await a.page.locator('#groupInput:enabled').waitFor();await pause(1500);
  });
  for(const client of [a,b]){
    assert(!['ready','starting'].includes((await client.page.evaluate(()=>window.craftlink.direct({op:'state'}))).game.network.phase));
    await clearPoint(client);
  }
  // The host closes the demo LAN before the second profile tries to
  // relaunch. A live game session correctly blocks graphics changes.
  await a.page.click('#navGame');
  await a.page.click('#gameLeave');
  await a.page.click('#confirmYesBtn');
  for(const client of [a,b])await client.page.waitForFunction(async()=>
    (await window.craftlink.direct({op:'state'})).game.room===null);
  console.log('PASS demo LAN closed on both profiles before playback restart.');
  // Real local media must decode, not only return a successful file URL.
  async function checkCaptions(page,name,language){
    await page.waitForFunction(({name,language})=>{
      const video=document.querySelector('#helpVideo'),track=video.textTracks[0];
      return video.currentSrc.endsWith('/'+name+'.mp4') && Number.isFinite(video.duration) &&
        track?.language===language && track.cues?.length>0;
    },{name,language},{timeout:6000});
    const times=await page.locator('#helpVideo').evaluate(video=>{
      const cues=Array.from(video.textTracks[0].cues);
      return {duration:video.duration,end:cues.at(-1).endTime,first:cues[0].startTime};
    });
    assert.equal(times.first,0);
    assert(Math.abs(times.end-times.duration)<=0.25,'captions must cover the example: '+name+' '+language);
  }
  await a.page.click('#networkHelpBtn');await a.page.click('#helpExamplesTitle');
  for(const name of ['chat','call','lan','group','library','play']){
    await a.page.click('[data-clip='+name+']');
    const playback=await a.page.locator('#helpVideo').evaluate(async video=>{
      await video.play();await new Promise(resolve=>setTimeout(resolve,900));
      const result={width:video.videoWidth,time:video.currentTime,frames:video.getVideoPlaybackQuality().totalVideoFrames,duration:video.duration};
      video.pause();return result;
    });
    assert(playback.width>0 && playback.frames>0 && playback.time>0,'tutorial must decode '+JSON.stringify(playback));
    await checkCaptions(a.page,name,'ru');
    console.log('PASS tutorial decoded',name,JSON.stringify(playback));
  }
  await screenshot(a,'tutorial-lan');
  await a.page.locator('#helpVideo').evaluate(video=>video.play());await a.page.click('#helpExamplesTitle');await a.page.waitForFunction(()=>document.querySelector('#helpVideo').paused);
  await a.page.click('#helpExamplesTitle');await a.page.locator('#helpVideo').evaluate(video=>video.play());
  await a.page.click('#helpTutorial');assert(await a.page.locator('#helpVideo').evaluate(video=>video.paused));
  await a.page.keyboard.press('Escape');await a.page.waitForFunction(()=>document.activeElement.id==='helpTutorial');
  await a.page.click('#closeNetworkDialog');
  // Use the ordinary language selector so native confirmations and the
  // renderer share the same locale (a localStorage-only change does not).
  await b.page.click('#settingsBtn');await b.page.click('#settingsDialog [data-pane=profile]');
  await b.page.selectOption('#displayLanguage','en');
  await b.page.waitForFunction(()=>document.documentElement.lang==='en');
  await b.page.click('#networkHelpBtn');assert.equal(await b.page.locator('#helpTutorial').innerText(),'First steps');
  assert(!/[А-Яа-я]/u.test(await b.page.locator('#helpArticles').innerText()));
  await b.page.click('#helpTutorial');await screenshot(b,'guide-en');await b.page.click('#guideSkip');
  await checkDiscoveryHelp(b,'Retry connection on both PCs');
  await b.page.fill('#helpSearch','cancel request');
  assert(await b.page.locator('[data-help-topic=contacts]').isVisible());
  assert.match(await b.page.locator('[data-help-topic=contacts]').innerText(),/outgoing queue/);
  await b.page.fill('#helpSearch','source and outgoing frame rates');
  assert(await b.page.locator('[data-help-topic=screen]').isVisible());
  assert((await b.page.locator('[data-help-topic=screen]').innerText()).includes('≤'));
  await b.page.fill('#helpSearch','crackles');
  assert(await b.page.locator('[data-help-topic=screen]').isVisible());
  assert.match(await b.page.locator('[data-help-topic=screen]').innerText(),/PC that generated the report/);
  await b.page.fill('#helpSearch','separate video ceiling');
  assert(await b.page.locator('[data-help-topic=screen]').isVisible());
  assert.match(await b.page.locator('[data-help-topic=screen]').innerText(),/do not impose a separate video ceiling/);
  await b.page.fill('#helpSearch','MMCSS');
  assert(await b.page.locator('[data-help-topic=screen]').isVisible());
  assert.match(await b.page.locator('[data-help-topic=screen]').innerText(),/no Windows settings need changing/);
  await b.page.fill('#helpSearch','visible player’s presentation estimate');
  assert(await b.page.locator('[data-help-topic=screen]').isVisible());
  await b.page.fill('#helpSearch','negotiated WebRTC codecs');
  assert(await b.page.locator('[data-help-topic=screen]').isVisible());
  await b.page.fill('#helpSearch','temporary bitrate limit');
  assert(await b.page.locator('[data-help-topic=screen]').isVisible());
  await b.page.fill('#helpSearch','minimize LINK');
  assert(await b.page.locator('[data-help-topic=screen]').isVisible());
  await b.page.fill('#helpSearch','Preview my screen');
  assert(await b.page.locator('[data-help-topic=screen]').isVisible());
  assert.match(await b.page.locator('[data-help-topic=screen]').innerText(),/Always in the visible room/);
  await b.page.fill('#helpSearch','publisher-signed');
  assert(await b.page.locator('[data-help-topic=releases]').isVisible());
  await b.page.fill('#helpSearch','several file parts');
  assert(await b.page.locator('[data-help-topic=attachments]').isVisible());
  await b.page.fill('#helpSearch','Verifying saved portion');
  assert(await b.page.locator('[data-help-topic=attachments]').isVisible());
  await b.page.fill('#helpSearch','Delete unfinished downloads');
  assert(await b.page.locator('[data-help-topic=storage]').isVisible());
  await b.page.fill('#helpSearch','repair application');
  assert(await b.page.getByText('To repair LINK,', {exact:false}).isVisible());
  await b.page.fill('#helpSearch','Search older messages');
  assert(await b.page.locator('[data-help-topic=messages]').isVisible());
  assert((await b.page.locator('[data-help-topic=messages]').innerText()).includes('Ctrl+F'));
  await b.page.fill('#helpSearch','quotation');
  assert(await b.page.locator('[data-help-topic=messages]').isVisible());
  await b.page.fill('#helpSearch','File transfers');
  assert(await b.page.locator('[data-help-topic=attachments]').isVisible());
  await b.page.fill('#helpSearch','unfinished part');
  assert.match(await b.page.locator('[data-help-topic=attachments]').innerText(),/up to 1.5 MiB may be downloaded again/);
  await b.page.fill('#helpSearch','download');assert(await b.page.locator('[data-help-topic=storage]').isVisible());
  await b.page.fill('#helpSearch','');await screenshot(b,'help-en');
  for(const width of [900,1100,1440]){
    await b.page.setViewportSize({width,height:800});
    const fits=await b.page.locator('#networkDialog').evaluate(dialog=>dialog.scrollWidth<=dialog.clientWidth+1);
    assert(fits,'help overflow at '+width);
  }
  await b.page.emulateMedia({reducedMotion:'reduce'});await b.page.click('#helpExamplesTitle');
  assert(await b.page.locator('#helpVideo').evaluate(video=>video.paused && !video.autoplay));
  for(const name of ['chat','call','lan','group','library','play']){
    await b.page.click('[data-clip='+name+']');
    const playback=await b.page.locator('#helpVideo').evaluate(async video=>{
      await video.play();await new Promise(resolve=>setTimeout(resolve,900));
      const result={width:video.videoWidth,time:video.currentTime,frames:video.getVideoPlaybackQuality().totalVideoFrames,duration:video.duration};video.pause();return result;
    });
    assert(playback.width>0&&playback.frames>0&&playback.time>0,'English tutorial must decode');
    await checkCaptions(b.page,name,'en');
    console.log('PASS English tutorial decoded',name,JSON.stringify(playback));
  }
  await b.page.click('#closeNetworkDialog');
  await checkOutputLimits(b,true);
  await checkPreviewSettings(b,true);
  await checkStorageCleanup(b,true);
  console.log('PASS first-run guide is optional, per-profile and persistent; Help search, RU/EN, keyboard dismissal, responsive dialog, manual-only tutorials, no live network adapter.');
};
