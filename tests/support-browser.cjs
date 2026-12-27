'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');

module.exports=async function support(page,lang){
  page.setDefaultTimeout(7500);
  const shot=async(id,label)=>{
    const dialog=page.locator('#'+id);
    assert(await dialog.evaluate(el=>el.clientWidth+1>=el.scrollWidth));
    if(process.env.LINK_VISUAL_DIR){
      await fs.mkdir(process.env.LINK_VISUAL_DIR,{recursive:true});
      await dialog.screenshot({path:path.join(process.env.LINK_VISUAL_DIR,label+'-'+lang+'.png'),animations:'disabled'});
    }
  };
  await page.bringToFront();
  await page.setViewportSize({width:1280,height:840});
  await page.click('#networkHelpBtn');
  await shot('networkDialog','help');
  await page.locator('#helpJumps button').nth(4).click();
  assert(await page.locator('[data-help-topic=library]').evaluate(el=>el.open));
  await page.fill('#helpSearch',lang==='ru'?'трейлер':'trailer');
  assert(await page.locator('#helpJumps').isHidden());
  assert(await page.locator('[data-help-topic=library]').isVisible());
  await page.press('#helpSearch','Enter');
  assert(await page.locator('#helpTopics .help-hit mark').count());
  await page.keyboard.press('Shift+Enter');
  await shot('networkDialog','help-results');
  for(const width of [540,800,1280]){
    await page.setViewportSize({width,height:width===1280?840:590});
    await page.press('#helpSearch','F3');
    assert(await page.evaluate(()=>{
      const top=id=>document.querySelector(id).getBoundingClientRect();
      const bounds=top('#networkDialog'),hit=top('.help-hit'),close=top('#closeNetworkDialog');
      return close.top>=bounds.top&&close.bottom<=bounds.bottom&&hit.top>=top('#helpSearch').bottom-1&&hit.top<bounds.bottom&&
        document.querySelector('#helpTopics').scrollWidth<=document.querySelector('#helpTopics').clientWidth+1;
    }),'search result, scrollable content and close button should fit at '+width);
    if(width===540)await shot('networkDialog','help-small');
  }
  await page.keyboard.press('Escape');
  assert.equal(await page.inputValue('#helpSearch'),'');
  await page.fill('#helpSearch',lang==='ru'?'до двух минут':'up to two minutes');
  await page.press('#helpSearch','Enter');
  assert(await page.locator('[data-help-topic=play]').isVisible());
  assert(await page.locator('[data-help-topic=play] mark').count());
  await page.keyboard.press('Escape');
  await page.click('#helpExamplesTitle');
  await page.locator('[data-clip=play]').press('Enter');
  const played=await page.locator('#helpVideo').evaluate(async video=>{
    if(!video.paused||video.autoplay)return false;
    await video.play();
    await new Promise(resolve=>setTimeout(resolve,700));
    video.pause();
    return video.videoWidth>0&&video.currentTime>0&&video.getVideoPlaybackQuality().totalVideoFrames>0;
  });
  assert(played,'Play together tutorial must decode');
  await page.click('#helpConnectivity');await shot('networkDialog','diagnostics');
  await page.click('#helpHome');
  await page.locator('#helpJumps button').nth(5).click();
  await page.click('[data-help-topic=lan] .help-watch');
  assert.equal(await page.getAttribute('#helpVideos [aria-pressed=true]','data-clip'),'lan');
  assert(await page.locator('#helpVideo').evaluate(el=>el.paused));
  await page.click('#helpOpenUpdates');
  await page.locator('#updatesDialog').waitFor();
  await page.evaluate(async()=>{
    const {updateControls}=await import('./update-controls.mjs');
    window.checkRequests=[];
    const ui=updateControls(id=>document.getElementById(id),{releases:async({op})=>{window.checkRequests.push(op);return null;}},String);
    window.testRelease=phase=>ui.draw({installed:'0.8.0',version:'0.8.1',phase,automatic:true,
      supported:true,networkAllowed:true,bytes:134217728,received:67108864,bytesPerSecond:2097152});
  });
  for(const phase of ['available','downloading','waiting','ready']){
    await page.evaluate(phase=>window.testRelease(phase),phase);
    await shot('updatesDialog','update-'+phase);
  }
  await page.setViewportSize({width:800,height:580});
  await shot('updatesDialog','update-small');
  await page.keyboard.press('Escape');
  await page.locator('#updatesDialog').waitFor({state:'hidden'});
  assert(await page.locator('#networkDialog').isVisible());
  await page.keyboard.press('Escape');
  await page.click('#settingsBtn');
  await page.click('[data-pane=support]');
  await shot('settingsDialog','support-small');
  await page.setViewportSize({width:1320,height:840});
  await shot('settingsDialog','support');
  assert((await page.textContent('#supportVersion')).includes('0.8.1'));
  await page.evaluate(()=>window.testRelease('idle'));
  assert.equal(await page.textContent('#supportVersion'),'0.8.0');
  await page.click('#supportUpdates');
  await page.locator('#updatesDialog').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.checkRequests),[]);
  await page.click('#githubCheck');
  assert.deepEqual(await page.evaluate(()=>window.checkRequests),['check']);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'supportUpdates');
  await page.click('#supportNetwork');
  await page.locator('#helpNetwork').waitFor();
  await page.keyboard.press('Escape');
  await page.fill('#settingsSearch',lang==='ru'?'диагностика':'diagnostics');
  await page.press('#settingsSearch','Enter');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'diagnosticTab');
  assert(await page.locator('#pref-diagnostics').isVisible());
  // This fixture has no recorder at boot. Verify the unavailable state and
  // recovery, then exercise the keyboard without touching a real user folder.
  await page.locator('#diagnosticRetry').waitFor();
  await page.evaluate(()=>{
    const snapshot={phase:'idle',eventCount:0,bytes:0,markers:0,elapsedMs:0,freeBytes:85*1024**3};
    window.craftlink.diagnostics=async ({op})=>{
      if(op==='start')Object.assign(snapshot,{phase:'recording',bytes:72362,eventCount:215,elapsedMs:25211});
      if(op==='marker')snapshot.markers++;
      if(op==='stop')Object.assign(snapshot,{phase:'ready',canExport:true,canClear:true});
      return {...snapshot};
    };
  });
  await page.press('#diagnosticRetry','Enter');
  await page.locator('#diagnosticStart').waitFor();
  await shot('settingsDialog','recorder-idle');
  await page.press('#diagnosticStart','Enter');
  await page.locator('#diagnosticMarker').waitFor();
  await page.press('#diagnosticMarker','Enter');
  await page.waitForFunction(()=>document.getElementById('diagnosticMarkers').textContent==='1');
  await shot('settingsDialog','recorder-active');
  await page.setViewportSize({width:800,height:580});
  await shot('settingsDialog','recorder-small');
  await page.press('#diagnosticStop','Enter');
  await page.locator('#diagnosticExport').waitFor();
  await page.press('#diagnosticClear','Enter');
  await page.locator('#confirmNoBtn').waitFor();
  await page.keyboard.press('Escape');
  assert(await page.locator('#diagnosticExport').isVisible());
  await page.setViewportSize({width:1320,height:840});
  await shot('settingsDialog','recorder-ready');
  await page.fill('#settingsSearch',lang==='ru'?'диагностика связи':'connection diagnostics');
  await page.press('#settingsSearch','Enter');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'supportNetwork');
  await page.click('#supportHelp');await page.locator('#helpTopics').waitFor();
  await page.keyboard.press('Escape');await page.keyboard.press('Escape');
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.click('#networkHelpBtn');
  await page.hover('#helpTutorial');
  assert(!await page.locator('#helpTutorial').evaluate(el=>getComputedStyle(el).animationName.includes('link-sheen')));
  console.log('PASS Help, article shortcuts, update states and reduced motion '+lang);
};
