'use strict';
const assert=require('node:assert/strict');

// Only the diagnostic snapshot is simulated. The shipped renderer, keyboard
// actions, copy button and help article run unchanged; no Windows adapter opens.
module.exports=async function verifyGamePath(page,tr){
  await page.evaluate(()=>{
    const original=craftlink.direct,device='e'.repeat(64);
    window.qaPathResult={state:'idle'};window.qaPathCalls=0;
    craftlink.copyText=async text=>{window.qaCopiedPath=text;};
    craftlink.direct=async request=>{
      if(request.op==='game-check-path'){
        if(request.device!==device)throw Error('Wrong diagnostic target');
        window.qaPathCalls++;
        window.qaPathResult={state:'testing',device,total:5,sent:1,received:0};return true;
      }
      const result=await original(request);
      if(request.op==='state' && result.game.room){
        for(const p of result.game.room.roster)p.ready=true;
        result.game.room.roster.push({id:'d'.repeat(64),device,name:'Игрок',slot:2,ready:true,probePort:45879});
        result.game.network={phase:'ready',path:window.qaPathResult};
      }
      return result;
    };
  });
  await page.click('#navGame');await page.fill('#gameTitle','Вечерний матч');await page.press('#gameTitle','Enter');
  await page.locator('#gameChatTab').press('End');
  await page.locator('#gameTestPath').focus();await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.querySelector('#gameTestPath').disabled);
  assert.equal(await page.locator('#gameTarget').isDisabled(),true);
  assert.match(await page.locator('#gamePathResult').textContent(),/0\/5/);
  await page.evaluate(()=>{
    window.qaPathResult={state:'ok',device:'e'.repeat(64),total:5,sent:5,received:4,lossPct:20,ms:120,minMs:90,maxMs:150};
    roomFixture.refresh();
  });
  await page.waitForFunction(()=>!document.querySelector('#gameTestPath').disabled);
  const expected=tr('Средний отклик')+' 120'+tr(' мс')+' · '+tr('Ответов')+' 4/5 · '+tr('Потери')+' 20%';
  assert((await page.locator('#gamePathResult').textContent()).includes(expected));
  for(const width of [900,1280]){
    await page.setViewportSize({width,height:720});
    assert(await page.locator('#gamePath').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  }
  await page.locator('#gameCopyDiag').focus();await page.keyboard.press('Enter');
  await page.waitForFunction(()=>typeof window.qaCopiedPath==='string');
  assert((await page.evaluate(()=>window.qaCopiedPath)).includes(expected));
  assert.equal(await page.evaluate(()=>window.qaPathCalls),1);
  await page.click('#networkHelpBtn');await page.fill('#helpSearch',await page.locator('html').getAttribute('lang')==='en'?'five separate':'пять отдельных');
  assert(await page.locator('[data-help-topic=lan]').isVisible());
  await page.keyboard.press('Escape');
  console.log('PASS '+await page.locator('html').getAttribute('lang')+' five-probe LAN result UI, disabled duplicate action, keyboard, compact text, diagnostic copy and help; adapter NOT TESTED');
};
