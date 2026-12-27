'use strict';
// A synthetic document and decoys only. Playwright never exposes a Node
// binding to the page. Every request is fulfilled locally or aborted.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {randomBytes}=require('node:crypto');
const {chromium}=require(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES?
  path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES,'playwright'):'playwright');

const origin='https://link-assistance.test';
const decoy='<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'">'+
  '<title>LINK QA decoy</title><p>Unchanged</p><input value="Local field" autocomplete="off">';
function fixture(){
  // Same source as the unit tests. Browsers do not have util.types.isProxy.
  // Allow only the actual frozen records minted by this local test page.
  const source=name=>fs.readFileSync(path.join(__dirname,'../src/assistance',name+'.cjs'),'utf8');
  const model=`
    const Buffer={byteLength:value=>new TextEncoder().encode(value).length};
    const deps=new Map([
      ['node:crypto',{randomUUID:()=>crypto.randomUUID()}],
      ['node:util/types',{isProxy:value=>!snapshots.has(value)}]
    ]);
    const require=name=>{if(!deps.has(name))throw Error('unknown dependency');return deps.get(name);};
    const load=run=>{const module={exports:{}};run(module);return module.exports;};
    deps.set('./consent.cjs',load(module=>{${source('consent')}}));
    const {trainingDocument}=load(module=>{${source('document')}});
  `;
  assert(!/<\/script/i.test(model));
  return fs.readFileSync(path.join(__dirname,'assistance-page.html'),'utf8')
    .replaceAll('__NONCE__',randomBytes(18).toString('base64')).replace('/* MODEL */',()=>model);
}
async function run(){
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const context=await browser.newContext({serviceWorkers:'block',permissions:[]});
    context.setDefaultTimeout(4500);
    const errors=[],unexpected=[];
    context.on('weberror',issue=>errors.push(issue.error().message));
    await context.route('**/*',route=>{
      const req=route.request(),url=req.url();
      if(req.method()==='GET'&&req.resourceType()==='document'&&[origin+'/',origin+'/other'].includes(url))
        return route.fulfill({contentType:'text/html; charset=utf-8',body:url===origin+'/'?fixture():decoy});
      unexpected.push(req.resourceType());
      return route.abort();
    });
    async function prepare(page){
      const session=await context.newCDPSession(page);
      await session.send('Emulation.setFocusEmulationEnabled',{enabled:false});
      return (await session.send('Browser.getWindowForTarget')).windowId;
    }
    const owner=await context.newPage();
    await owner.goto(origin+'/');
    const hostWindow=await prepare(owner);
    assert.deepEqual(errors,[]);
    const result=owner.locator('#result'),click=id=>owner.locator('#'+id).click();
    const phase=async value=>{
      assert.equal(await result.getAttribute('data-phase'),value);
      assert.equal(await result.getAttribute('data-input'),'false');
    };
    const action=async(id,expected=true)=>{
      await click(id);assert.equal(await result.getAttribute('data-ok'),String(expected),id);
    };
    const sheet=async(edited=false)=>{
      assert.deepEqual(await owner.locator('#sheet p').allTextContents(),['LINK',edited?'Demo LINK':'','']);
      assert.equal(await owner.locator('#sheet [data-selected]').count(),Number(edited));
      const dot=owner.locator('#point');
      for(const [attr,value] of [['r',5],['cx',512],['cy',128]])
        assert.equal(await dot.getAttribute(attr),String(edited?value:0));
    };
    const fields=async()=>{
      assert.equal(await owner.locator('#field').inputValue(),'Local field');
      assert.equal(await owner.locator('#editor').textContent(),'Local editor');
      assert(await owner.locator('#secret').evaluate(e=>e.value===''));
    };
    const unchanged=async page=>{
      assert.equal(await page.locator('p').textContent(),'Unchanged');
      assert.equal(await page.locator('input').inputValue(),'Local field');
      assert.equal(await page.locator('script, svg, [data-selected]').count(),0);
    };
    const active=async page=>{
      await page.bringToFront();
      await page.waitForFunction(()=>document.hasFocus()&&!document.hidden);
    };
    const agree=async()=>{
      await action('request');await phase('awaiting-peer');
      await action('reply');await phase('awaiting-owner');
      await action('confirm');await phase('agreed');
    };
    const grant=async()=>{
      await agree();await action('edit');await sheet(true);
    };
    const revoked=async()=>{
      await phase('idle');await sheet();await fields();
      await action('edit',false);await phase('idle');await sheet();
    };
    await active(owner);
    const opened=context.waitForEvent('page');
    await click('popup');
    const other=await opened;
    await other.waitForURL(origin+'/other');
    assert.notEqual(await prepare(other),hostWindow);
    await unchanged(other);
    await active(owner);
    await action('edit',false);
    await action('request');await action('edit',false);
    await action('reply');await action('edit',false);
    await action('confirm');await action('edit');await sheet(true);
    await action('stop');await revoked();
    await agree();await action('stale',false);await sheet();await phase('agreed');
    await action('edit');await sheet(true);await action('withdraw');await revoked();
    await action('request');await action('withdraw');await revoked();
    await action('reply',false);await action('confirm',false);
    await grant();
    await owner.locator('#stop').press('Enter');
    await revoked();
    console.log('PASS | explicit consent, sheet-only edit and pointer, withdrawal, denial, stale grant');

    for(const id of ['field','secret','editor','outside']){
      await grant();await click(id);
      assert.equal(await result.getAttribute('data-reason'),'focusin');
      await revoked();await unchanged(other);
    }
    await grant();await click('open');await phase('idle');await sheet();
    assert(await owner.locator('dialog').isVisible());
    await click('close');await revoked();
    console.log('PASS | ordinary field, password, editor, unrelated control and modal cancel before any further command');

    const tab=await context.newPage();
    await tab.goto(origin+'/other');
    assert.equal(await prepare(tab),hostWindow);
    for(const step of ['request','reply','edit']){
      await active(owner);await action('request');
      if(step!=='request')await action('reply');
      if(step==='edit'){await action('confirm');await action('edit');await sheet(true);}
      await active(tab);
      await owner.waitForFunction(()=>!document.hasFocus()&&document.querySelector('#result').dataset.phase==='idle',null,{polling:50});
      assert.match(await result.getAttribute('data-reason'),/^(blur|visibilitychange)$/);
      await sheet();await unchanged(tab);await unchanged(other);
      await active(owner);
      await action('reply',false);await action('confirm',false);await revoked();
    }
    console.log('PASS | actual tab switch at each consent phase cancels immediately, no restoration on return');

    await grant();await action('leave');await owner.waitForURL(origin+'/#other');
    await revoked();await action('request',false);
    await owner.goBack();await owner.waitForURL(origin+'/');await revoked();
    await grant();await action('replace');await revoked();await action('request',false);
    await owner.reload();await active(owner);await revoked();
    await grant();await owner.goto(origin+'/other');await unchanged(owner);
    await owner.goBack();await owner.waitForURL(origin+'/');await revoked();
    await grant();await owner.reload();await revoked();
    await unchanged(tab);await unchanged(other);
    assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    console.log('PASS | fragment, replacement, navigation and reload require fresh consent, both decoys unchanged');
  }finally{await browser.close();}
}
run().catch(error=>{console.error(error);process.exitCode=1;});
