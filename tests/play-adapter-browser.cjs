'use strict';
// Real renderer, isolated profile, local tutorials and a fake native bridge.
// No installers, Windows Settings, system inputs or network calls.
const assert=require('node:assert/strict');
const path=require('node:path');
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||__dirname]}));
const root=path.resolve(__dirname,'../src/renderer'),origin='https://controller.test';

async function exercise(browser,lang){
  const page=await browser.newPage({viewport:{width:1250,height:840},reducedMotion:'reduce'});
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  page.setDefaultTimeout(6500);
  await page.route('**/*',route=>{
    const url=new URL(route.request().url()),resource=url.pathname.slice(1);
    if(url.origin!==origin||!/^(?:[a-z0-9-]+\.(?:mjs|css|html)|(?:l10n|vendor|assets|assets\/tutorials)\/[a-z\d.-]+)$/i.test(resource))return route.abort();
    return route.fulfill({path:path.join(root,resource)});
  });
  await page.addInitScript(lang=>{
    localStorage.setItem('craftcode.language',lang);
    const me={id:'a'.repeat(64),device:'b'.repeat(64),name:'Alex'};
    const host={id:'host',name:me.name,slot:0,micMuted:true,sharing:false};
    const guest={...host,id:'guest',name:'Sam',slot:1};
    const game={room:null,network:{phase:'off'}};
    let emit;
    window.fixture={calls:[],reply:{state:'missing',viiper:'missing',usbip:'missing'},
      progress:(bytes,total)=>emit({type:'play-adapter-progress',bytes,total})};
    window.craftlink={
      onEvent:fn=>{emit=fn;},
      async direct({op,title}){
        if(op==='host')emit({type:'direct-host',info:{selfId:'host',hostId:'host',role:'host',direct:true,peers:[host,guest]}});
        if(op==='game-create')game.room={id:'demo',title,host:true,roster:[{...me,slot:1}],messages:[]};
        if(op==='game-leave')game.room=null;
        return {me,game:structuredClone(game),nics:[],friends:[],near:[],requests:[],audience:{mode:'friends',ids:[]}};
      },
      async environment(){const setup=location.search==='?setup';return {platform:'win32',osRelease:'10.0.22631',gamepadKit:setup,setupGamepad:setup};},
      async graphicsStatus(){return {automatic:true,applied:true,encode:'enabled'};},
      async internet(){},async files(){return 'demo';},async setTrayState(){},async leaveRoom(){},async setPresence(){},
      async sendSignal(){},
      async sources(){return [{id:'window:1:0',name:'Test game',type:'window',verifiedWindow:true,thumbnail:''}];},
      async selectSource(){return {token:'demo'};},
      async play({op}){
        if(op==='share')emit({type:'play-status',snapshot:{sharing:true,peers:[{peer:'guest',channel:'demo',xbox:true}]}});
        if(op==='seats')return 'turn';
        if(op==='controllerCheck')return fixture.probe||{state:'xbox-missing'};
        if(op==='offer')throw Error('Unexpected game control request');
        return true;
      },
      async playAdapter(action){
        fixture.calls.push(action);
        if(action==='cancel'){fixture.finish();return;}
        if(fixture.delay)await new Promise(resolve=>fixture.finish=resolve);
        if(!fixture.reply)throw Error('private installer details');
        return fixture.reply;
      }
    };
    navigator.mediaDevices.getDisplayMedia=async()=>{
      const canvas=document.createElement('canvas'),context=canvas.getContext('2d');
      canvas.width=640;canvas.height=360;
      const stream=canvas.captureStream(20);
      const timer=setInterval(()=>stream.active?context.fillRect(0,0,640,360):clearInterval(timer),50);
      return stream;
    };
  },lang);
  const ru=lang==='ru';
  const calls=()=>page.evaluate(()=>fixture.calls);
  const reply=state=>page.evaluate(state=>fixture.reply=state,state);
  const verify=async(state,action='Check')=>{
    await reply(state);await page.press('#adapter'+action,'Enter');
    await page.locator('#adapterStatus[data-state="'+(state?.state||'error')+'"]').waitFor();
    assert.equal((await calls()).at(-1),action.toLowerCase());
  };
  const shot=async label=>{
    const dialog=page.locator('#settingsDialog');
    assert(await dialog.evaluate(el=>[el,el.querySelector('.pref-content'),el.querySelector('#pref-controllers')].every(n=>n.scrollWidth<=n.clientWidth+1)));
    if(process.env.LINK_VISUAL_DIR)await dialog.screenshot({path:path.join(process.env.LINK_VISUAL_DIR,'controllers-'+lang+'-'+label+'.png')});
  };
  await page.goto(origin+'/index.html?setup');
  await page.locator('#adapterInstall').waitFor();
  assert.deepEqual(await calls(),['check']);
  assert.match(await page.innerText('#adapterWarning'),/VIIPER/);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'adapterCheck');
  await page.goto(origin+'/index.html');
  await page.waitForFunction(()=>document.querySelector('#profileLabel')?.textContent==='Alex');
  await page.press('#settingsBtn','Enter');
  assert.deepEqual(await calls(),[]);
  await page.fill('#settingsSearch','XInput');await page.press('#settingsSearch','Enter');
  await page.locator('#adapterInstall').waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement.id),'adapterCheck');
  assert.deepEqual(await calls(),['check']);
  assert.equal(await page.textContent('#adapterInstall'),ru?'Включить XInput':'Enable XInput');
  assert((await page.innerText('#adapterWarning')).includes('USB'));
  if(!ru)assert(!/[А-Яа-я]/u.test(await page.innerText('#pref-controllers')));
  await shot('missing');
  await page.evaluate(()=>{
    const pads=fixture.pads=[0,1].map(index=>({id:'Xbox '+index,index,connected:true,mapping:'standard',
      buttons:Array.from({length:17},(_,i)=>({pressed:i===0,value:i===6 ? .75 : 0})),axes:[0,0,.7,-.5]}));
    fixture.pulses=[];fixture.resets=0;
    pads[1].vibrationActuator={effects:['dual-rumble'],
      playEffect(type,opts){fixture.pulses.push([type,opts.duration]);return new Promise(resolve=>fixture.endPulse=resolve);},
      reset(){fixture.resets++;fixture.endPulse('preempted');}};
    navigator.getGamepads=()=>pads;
    document.querySelector('#localPadToggle').click();
  });
  assert(await page.isHidden('#localPadTest'));
  await page.press('#localPadToggle','Enter');
  assert.equal(await page.inputValue('#localPadDevice'),'');
  await page.selectOption('#localPadDevice','0');
  assert(await page.isDisabled('#localPadRumble'));
  await page.selectOption('#localPadDevice','1');
  await page.locator('#localPadFigure [data-button="0"][data-on]').waitFor();
  await page.locator('#localPadFigure [data-move]').waitFor();
  assert.match(await page.innerText('#localPadValues'),/LT 75%/);
  await page.evaluate(()=>document.querySelector('#localPadRumble').click());
  assert.deepEqual(await page.evaluate(()=>fixture.pulses),[]);
  await shot('tester');
  await page.press('#localPadRumble','Enter');
  assert.deepEqual(await page.evaluate(()=>fixture.pulses),[['dual-rumble',300]]);
  await page.evaluate(()=>window.dispatchEvent(new Event('blur')));
  assert(await page.isHidden('#localPadTest'));
  assert.equal(await page.evaluate(()=>fixture.resets),1);
  await page.press('#localPadToggle','Enter');
  assert.equal(await page.inputValue('#localPadDevice'),'');
  await page.selectOption('#localPadDevice','1');
  await page.evaluate(()=>{fixture.pads.pop();});
  await page.locator('#localPadEnded').waitFor();
  assert(await page.isHidden('#localPadTest'));
  await page.press('#localPadToggle','Enter');await page.click('[data-pane=voice]');
  assert.equal(await page.getAttribute('#localPadToggle','aria-expanded'),'false');
  await page.click('[data-pane=controllers]');await page.locator('#adapterInstall').waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement.id),'adapterCheck');
  assert.deepEqual(await calls(),['check','check']);
  const missing={state:'missing',viiper:'missing',usbip:'missing'};
  const ready={state:'ready',viiper:'ready',usbip:'ready',free:10};
  const compatible={...ready,mode:'compatible',power:'enabled'};
  const automatic={...ready,mode:'automatic',power:'sleeping'};
  const damaged={state:'untrusted',viiper:'untrusted',usbip:'ready'};
  await verify({state:'cancelled'},'Install');
  await verify({...missing,state:'download'},'Install');
  await page.evaluate(()=>{fixture.delay=true;});
  await reply({...missing,state:'cancelled'});await page.press('#adapterInstall','Enter');
  await page.waitForFunction(()=>fixture.finish);
  await page.evaluate(()=>{document.querySelector('#adapterCheck').click();document.querySelector('#adapterInstall').click();});
  assert.deepEqual(await calls(),['check','check','install','install','install']);
  await page.evaluate(()=>fixture.progress(3,2));assert(await page.isHidden('#adapterDownload'));
  await page.evaluate(()=>fixture.progress(1048576,4194304));
  assert.match(await page.innerText('#adapterProgress'),/25%.*1.*4/);
  await page.press('#adapterCancel','Enter');
  await page.locator('#adapterStatus[data-state=cancelled]').waitFor();
  assert.equal((await calls()).at(-1),'cancel');
  await page.evaluate(()=>{fixture.finish=null;fixture.progress(1,2);});
  assert(await page.isHidden('#adapterDownload'));
  await reply(ready);await page.press('#adapterInstall','Enter');
  await page.waitForFunction(()=>fixture.finish);
  await page.evaluate(()=>fixture.progress(4194304,4194304));
  assert(await page.isHidden('#adapterCancel'));
  assert.match(await page.innerText('#adapterProgress'),/100%/);
  await page.evaluate(()=>{fixture.delay=false;fixture.finish();});
  await page.locator('#adapterRemove').waitFor();
  assert.match(await page.innerText('#adapterSlots'),/2.*4/);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'adapterCheck');
  assert(await page.isHidden('#adapterMode'),'legacy checks have no driver mode controls');
  await shot('ready');
  for(const width of [800,540]){
    await page.setViewportSize({width,height:580});await shot(width);
  }
  await page.setViewportSize({width:1250,height:840});
  await verify(compatible);
  assert.equal(await page.getAttribute('#adapterCompatible','aria-pressed'),'true');
  assert(await page.isEnabled('#adapterAutomatic'));
  assert.equal(await page.textContent('#adapterAutomatic'),ru?'Автоматический':'Automatic');
  assert.equal(await page.textContent('#adapterCompatible'),ru?'Совместимый':'Compatible');
  assert.match(await page.innerText('#adapterModeHint'),/администратора|administrator/);
  const checks=await calls();
  await page.evaluate(()=>document.querySelector('#adapterAutomatic').click());
  assert.deepEqual(await calls(),checks,'opening the panel and synthetic clicks cannot launch setup');
  await shot('compatible');
  await verify({state:'cancelled'},'Automatic');
  assert.equal(await page.getAttribute('#adapterCompatible','aria-pressed'),'true');
  await verify(automatic,'Automatic');
  assert.equal(await page.getAttribute('#adapterAutomatic','aria-pressed'),'true');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'adapterCheck');
  assert(await page.isHidden('#adapterRemove')&&await page.isHidden('#adapterApps'));
  assert.match(await page.innerText('#adapterPower'),/не включает|does not wake/);
  const beforeRead=(await calls()).length;
  await verify(automatic);
  assert.deepEqual((await calls()).slice(beforeRead),['check']);
  await shot('sleeping');
  await verify({state:'cancelled'},'Compatible');
  assert.equal(await page.getAttribute('#adapterAutomatic','aria-pressed'),'true');
  assert(await page.isHidden('#adapterRemove'));
  for(const power of ['enabled','busy','blocked']){
    await verify({...automatic,power});
    assert.equal(await page.getAttribute('#adapterPower','data-power'),power);
    assert(await page.isEnabled('#adapterCompatible'));
    assert(await page.isHidden('#adapterRemove'));
  }
  await verify(compatible,'Compatible');
  assert(await page.isEnabled('#adapterRemove'));
  assert.equal(await page.evaluate(()=>document.activeElement.id),'adapterCheck');
  for(const power of ['busy','blocked','unsupported']){
    await verify({...compatible,power});
    assert(await page.isDisabled('#adapterAutomatic'));
    assert.equal(await page.getAttribute('#adapterPower','data-power'),power);
  }
  await verify({...compatible,...missing,power:'blocked'});
  assert(await page.isHidden('#adapterInstall')&&await page.isHidden('#adapterRepair'));
  for(const state of ['error','busy','untrusted']){
    await verify(compatible);await verify({...ready,state},'Automatic');
    assert(await page.isHidden('#adapterMode'));
    assert(await page.isEnabled('#adapterCheck'));
  }
  await page.setViewportSize({width:540,height:580});
  await verify(compatible);await shot('compact-mode');
  await page.setViewportSize({width:1250,height:840});
  await page.keyboard.press('Escape');
  await page.click('#navGame');await page.fill('#gameTitle','Demo');await page.press('#gameTitle','Enter');
  await page.locator('#gameLeave').waitFor();
  await page.click('#settingsBtn');await page.click('[data-pane=controllers]');
  await page.locator('#adapterInLan').waitFor();
  for(const id of ['Automatic','Remove','Apps'])assert(await page.isDisabled('#adapter'+id));
  await verify(automatic);assert(await page.isDisabled('#adapterCompatible'));
  await page.keyboard.press('Escape');await page.click('#gameLeave');await page.locator('#gameLobby').waitFor();
  await page.click('#navFriends');await page.click('#settingsBtn');await page.click('[data-pane=controllers]');
  await page.locator('#adapterCompatible:enabled').waitFor();
  await verify({...ready,free:0});
  assert.match(await page.innerText('#adapterSlots'),/заняты|in use/);
  await verify({...ready,free:16});
  assert(await page.isHidden('#adapterSlots'));
  assert(await page.isHidden('#adapterRepair'));
  await verify(damaged);
  await verify({...ready,state:'restart'},'Repair');
  assert(await page.isHidden('#adapterRepair'));
  await verify({...ready,usbip:'untrusted',state:'untrusted'});
  assert(await page.isHidden('#adapterRepair'));assert(await page.isVisible('#adapterApps'));
  await verify({...ready,state:'apps'},'Apps');
  await verify(ready);
  await verify({...missing,usbip:'ready',state:'removed'},'Remove');
  assert(await page.isVisible('#adapterApps')&&await page.isVisible('#adapterInstall'));
  for(const state of ['protected','busy','setup','blocked','privilege','offline'])await verify({state});
  await verify(null);
  assert(!(await page.innerText('#pref-controllers')).includes('private installer details'));
  await verify({state:'unsupported'});
  assert(await page.isDisabled('#adapterCheck'));
  await page.evaluate(()=>{fixture.pads.length=0;});
  await page.press('#localPadToggle','Enter');
  assert(await page.isVisible('#localPadTest')&&await page.isDisabled('#localPadDevice'));
  assert(await page.isDisabled('#localPadRumble'));
  await page.keyboard.press('Escape');
  await page.locator('#localPadToggle[aria-expanded=false]').waitFor({state:'attached'});

  await page.press('#networkHelpBtn','Enter');
  await page.fill('#helpSearch','usbip-win2');await page.press('#helpSearch','Enter');
  const article=await page.innerText('[data-help-topic=play]');
  assert(article.includes(ru?'Удалить VIIPER':'Remove VIIPER'));
  assert(article.includes('Visual C++')&&article.includes(ru?'планировщик заданий':'Task Scheduler'));
  assert(article.includes(ru?'Режим работы драйвера':'Driver mode'));
  assert(article.includes(ru?'Совместимый':'Compatible')&&article.includes(ru?'Автоматический':'Automatic'));
  await page.keyboard.press('Escape');await page.click('#helpExamplesTitle');
  for(const name of ['chat','call','lan','group','library','play']){
    await page.click('[data-clip='+name+']');
    await page.locator('#helpVideo').evaluate(async video=>{await video.play();});
    await page.waitForFunction(lang=>{
      const video=document.querySelector('#helpVideo'),track=video.textTracks[0];
      return video.currentTime>0&&video.getVideoPlaybackQuality().totalVideoFrames>0&&track?.language===lang&&track?.cues.length;
    },lang);
  }
  await page.press('#helpTutorial','Enter');
  for(let n=1;n<=3;n++){
    assert.equal(await page.innerText('#guideStep'),n+' / 3');
    await page.press('#guideNext','Enter');
  }
  await page.keyboard.press('Escape');
  await reply(missing);await page.click('#linkHost');await page.waitForSelector('#leaveBtn:visible');
  await page.click('#playBtn');await page.click('#playChoose');
  await page.click('#sourcesGrid .source-card:enabled');await page.click('#startShare');
  await page.check('#playMode input[value=xbox]');
  await page.locator('#playXboxSettings').waitFor();
  assert(await page.isDisabled('#playOfferBtn'));
  const before=await calls();
  await page.press('#playXboxSettings','Enter');
  await page.locator('#adapterInCall').waitFor();
  assert.deepEqual(await calls(),[...before,'check']);
  assert(await page.isDisabled('#adapterInstall'));assert(await page.isEnabled('#adapterCheck'));
  await verify(damaged);
  for(const id of ['Repair','Remove','Apps'])assert(await page.isDisabled('#adapter'+id));
  await verify(compatible);assert(await page.isDisabled('#adapterAutomatic'));
  await verify(automatic);assert(await page.isDisabled('#adapterCompatible'));
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'playXboxSettings');
  await page.evaluate(()=>fixture.probe={state:'ready',free:14});
  await page.press('#playXboxRetry','Enter');
  await page.locator('#playXboxConsent').waitFor();
  assert(await page.isHidden('#playXboxSettings')&&await page.isDisabled('#playOfferBtn'));
  await page.press('#playXboxKeys','Enter');
  assert(await page.isChecked('#playMode input[value=actions]'));
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS',lang,'controller settings, simulated gamepads and vibration, driver modes, Play together fallback, keyboard, call and LAN locks, first steps, help, six local videos and caption tracks');
}
(async()=>{
  const browser=await chromium.launch({channel:process.env.LINK_QA_BROWSER||'chrome',headless:true,args:['--mute-audio','--use-fake-device-for-media-stream']});
  try{for(const lang of ['ru','en'])await exercise(browser,lang);}
  finally{await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
