'use strict';
// In-memory, local-only renderer fixture. No Electron, real accounts or downloads.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||__dirname]}));
const {ChatBandwidth}=require('../src/files/chat-bandwidth.cjs');

async function check(browser,lang,width,height){
  const page=await browser.newPage({viewport:{width,height},reducedMotion:'reduce'});
  page.setDefaultTimeout(5000);
  const origin='http://127.0.0.1:49970',root=path.join(__dirname,'../src/renderer');
  const budget=new ChatBandwidth(),calls=[];
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin||!/^\/(index\.html|l10n\/en\.json|transfer-(center|center-model|progress)\.mjs|locale\.mjs|[a-z-]+\.css)$/.test(url.pathname))return route.abort();
    const contentType={'.html':'text/html; charset=utf-8','.css':'text/css','.mjs':'text/javascript','.json':'application/json'}[path.extname(url.pathname)];
    const body=await fs.readFile(path.join(root,url.pathname.slice(1)),'utf8');
    return route.fulfill({contentType,body});
  });
  try{
    await page.exposeFunction('setLimit',value=>{calls.push(value);return budget.set(value);});
    async function open(){
      await page.goto(origin+'/index.html');
      await page.evaluate(async lang=>{
        localStorage.setItem('craftcode.language',lang);
        const {createTransferCenter}=await import('./transfer-center.mjs');
        const settings=JSON.parse(localStorage.getItem('test')||'{}');
        const {localizeStatic}=await import('./locale.mjs');localizeStatic(document);
        document.body.replaceChildren(document.getElementById('networkHelpBtn'),document.getElementById('storageSpeed'));
        const api={setFilePriority:async value=>value,setChatFileLimit:window.setLimit};
        createTransferCenter({api,direct:{active:()=>false},settings,strict:()=>false,state:{},
          saveSettings(){localStorage.setItem('test',JSON.stringify(settings));},
          error(e){throw e;},accountIdentity:()=>''});
      },lang);
      await page.click('#transferRail');
      await page.waitForSelector('#chatFileLimit:not([aria-busy])');
    }
    await open();
    const limit=page.locator('#transferCenter').getByRole('combobox',{name:lang==='ru'?'Общий лимит скорости':'Shared speed limit'});
    assert.equal(await limit.inputValue(),'0');
    assert.equal(await limit.locator('option:checked').innerText(),lang==='ru'?'Без лимита':'Unlimited');
    await page.keyboard.press('Tab');await page.keyboard.press('Tab');
    assert.ok(await limit.evaluate(el=>el===document.activeElement));
    await page.keyboard.press('Space');await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('test')||'{}').chatFileLimit===1);
    assert.equal(budget.limit,1);
    assert.equal(await limit.locator('option:checked').innerText(),lang==='ru'?'1 МиБ/с':'1 MiB/s');
    await page.keyboard.press('Escape');
    assert.equal(await page.inputValue('#storageFileLimit'),'1');
    await page.selectOption('#storageFileLimit','5');
    await page.waitForFunction(()=>document.getElementById('chatFileLimit').value==='5');
    assert.equal(budget.limit,5);
    await open();
    assert.equal(await limit.inputValue(),'5');
    const rows=await page.locator('#transferCenter, .transfer-limit, #chatFileLimit').evaluateAll(nodes=>nodes.map(el=>({
      left:el.getBoundingClientRect().left,right:el.getBoundingClientRect().right,overflow:el.scrollWidth-el.clientWidth
    })));
    assert.ok(rows.every(r=>r.left>=0&&r.right<=width&&r.overflow<=1),JSON.stringify(rows));
    await page.click('#preferFiles');
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('test')).preferFiles===true);
    assert.equal(budget.limit,5);
    const pending=budget.wait(1024*1024);
    await limit.selectOption('0');
    await pending;
    assert.equal(budget.limit,0);
    assert.deepEqual(calls,[0,1,5,5,0]);
    console.log('PASS chat file limit',lang,width,height,'keyboard, persistence, priority, live change');
  }finally{await page.close();}
}
async function main(){
  const browser=await chromium.launch({channel:process.env.LINK_QA_BROWSER||undefined});
  try{
    await check(browser,'ru',1280,720);
    await check(browser,'en',420,340);
    await check(browser,'ru',320,320);
  }finally{await browser.close();}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
