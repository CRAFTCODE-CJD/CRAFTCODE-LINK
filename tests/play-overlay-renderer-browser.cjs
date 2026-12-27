'use strict';
// Isolated Chromium keyboard/geometry checks. Use the real panel, CSS and
// modal implementation, with no Electron bridge, game or network access.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||__dirname]}));

async function check(browser,lang,width,height,reducedMotion){
  const page=await browser.newPage({viewport:{width,height},reducedMotion});
  const origin='http://127.0.0.1:49971',root=path.join(__dirname,'../src/renderer');
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin||!/^\/(index\.html|play-overlay\.mjs|[a-z-]+\.css)$/.test(url.pathname))return route.abort();
    const contentType=url.pathname.endsWith('.html')?'text/html; charset=utf-8':
      url.pathname.endsWith('.css')?'text/css':'text/javascript';
    const body=await fs.readFile(path.join(root,url.pathname.slice(1)),'utf8');
    return route.fulfill({contentType,body});
  });
  try{
    await page.goto(origin+'/index.html');
    await page.evaluate(async lang=>{
      const {roomOverlay}=await import('./play-overlay.mjs');
      const $=id=>document.getElementById(id),t=(ru,en)=>lang==='ru'?ru:en;
      const panel=$('playDialog'),surface=$('playSurface'),home=document.createElement('aside');
      const current=$('playCurrent'),heading=panel.querySelector('.play-top');
      panel.replaceChildren(heading,current);
      current.hidden=false;
      home.append(panel);
      document.body.replaceChildren($('playBtn'),$('playClose'),home,surface,document.createElement('textarea'));
      $('playBtn').hidden=false;$('playBtn').disabled=false;
      $('playContext').textContent=t('Игрок','Player')+' A'.repeat(30);
      current.querySelector('strong').textContent='P2';
      current.querySelector('p').textContent=t('Управление на паузе','Control paused');
      $('playReturn').textContent=t('Продолжить','Resume');
      $('playGiveBack').textContent=t('Вернуть ход','Return turn');
      surface.hidden=false;surface.focus();
      const state=window.demo={id:'original',resumes:0,exits:0};
      // The spectator player's document capture listener must not see the
      // Escape which closes this modal on top of a paused fullscreen game.
      document.addEventListener('keydown',e=>{
        if(e.key==='Escape'&&surface.hidden&&!$('demoChild')?.open)state.exits++;
      },true);
      const overlay=roomOverlay({$,t,enabled:()=>true,visible:()=>true,turn:()=>state.id,
        show(){panel.hidden=false;surface.hidden=true;},
        close(){overlay.unmount();panel.hidden=true;},
        resume(){state.resumes++;surface.hidden=false;surface.focus();}
      });
    },lang);
    const modal=page.locator('#playOverlay'),key=k=>page.keyboard.press(k);
    const focused=()=>page.evaluate(()=>document.activeElement?.id);
    await key('Shift+Backquote');
    await page.waitForSelector('#playOverlay:modal');
    assert.equal(await focused(),'playOverlayClose');
    assert.equal(await page.locator('#playOverlayClose').getAttribute('aria-label'),lang==='ru'?'Закрыть оверлей':'Close overlay');
    await key('Shift+Tab');assert.equal(await focused(),'playGiveBack');
    await key('Tab');assert.equal(await focused(),'playOverlayClose');
    await key('Tab');assert.equal(await focused(),'playReturn');
    await page.waitForTimeout(210);
    const geometry=await modal.evaluate(el=>{
      const r=el.getBoundingClientRect(),panel=el.querySelector('#playDialog');
      return {within:r.left>=0&&r.top>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1,
        scroll:panel.scrollWidth-panel.clientWidth,animation:getComputedStyle(el).animationName};
    });
    assert(geometry.within);assert(geometry.scroll<=1);
    if(reducedMotion==='reduce')assert.equal(geometry.animation,'none');
    await page.evaluate(()=>{
      document.documentElement.classList.add('reduce-motion');
      const child=document.createElement('dialog');
      child.id='demoChild';document.body.append(child);child.showModal();
    });
    await key('Escape');
    assert(!await page.locator('#demoChild').isVisible());
    assert(await modal.isVisible(),'nested dialog consumes Escape first');
    assert.equal(await modal.evaluate(el=>getComputedStyle(el).animationName),'none');
    await key('Escape');assert.equal(await focused(),'playSurface');
    assert.equal(await page.evaluate(()=>demo.resumes),1);
    assert.equal(await page.evaluate(()=>demo.exits),0);
    await page.keyboard.down('Space');
    await key('Shift+Backquote');
    await page.keyboard.down('Space');await page.keyboard.up('Space');
    assert(await modal.isVisible(),'a held game action must not activate the close button');
    await page.evaluate(()=>window.demo.id='replaced');
    await key('Shift+Backquote');
    assert(!await modal.isVisible());
    assert.equal(await page.evaluate(()=>demo.resumes),1,'a replaced turn must never resume');
    await page.focus('textarea');await key('Shift+Backquote');
    assert(!await modal.isVisible(),'typing must not open the panel');
    await page.focus('#playBtn');await key('Shift+Backquote');await key('Enter');
    assert(!await modal.isVisible());
    assert.equal(await focused(),'playBtn');
    assert.equal(await page.evaluate(()=>demo.resumes),1,'manual pause survives review');
    assert.equal(await page.locator('aside #playDialog[role=tabpanel]').count(),1);
    console.log('PASS guest overlay',lang,width,height,reducedMotion,geometry);
  }finally{await page.close();}
}
async function main(){
  const browser=await chromium.launch({channel:process.env.LINK_QA_BROWSER||undefined});
  try{
    await check(browser,'ru',1280,720,'no-preference');
    await check(browser,'en',420,340,'reduce');
    await check(browser,'ru',320,260,'reduce');
  }finally{await browser.close();}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
