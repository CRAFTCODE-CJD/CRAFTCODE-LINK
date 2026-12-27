'use strict';
// Use the authored DM view with a synthetic local history and no network.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||__dirname]}));
const root=path.resolve(__dirname,'../src/renderer');
const origin='https://link-missed.test';

async function ui(browser,language){
  const page=await browser.newPage({viewport:{width:1024,height:690}});
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  page.setDefaultTimeout(4000);
  await page.route('**/*',route=>{
    const url=new URL(route.request().url()),resource=url.pathname.slice(1);
    if(url.origin!==origin||!/^([a-z0-9-]+\.(mjs|css)|index\.html|l10n\/en\.json)$/.test(resource))return route.abort();
    const file=path.join(root,resource);
    if(resource==='index.html')return route.fulfill({contentType:'text/html',body:fs.readFileSync(file,'utf8').replace(/<script[^>]*><\/script>/g,'')});
    return route.fulfill({path:file});
  });
  await page.goto(origin+'/index.html');
  await page.evaluate(async lang=>{
    localStorage.setItem('craftcode.language',lang);
    const {privateChats}=await import('/private-chat.mjs');
    const $=id=>document.getElementById(id);
    const list=$('dmContext'),main=$('messagesPage');
    list.hidden=main.hidden=false;
    document.body.replaceChildren(list,main,$('navChats'),$('strictProxy'));
    Object.assign(document.body.style,{display:'grid',gridTemplate:'"context main" 1fr "nav nav" 38px / 260px minmax(0,1fr)',height:'100vh'});
    list.style.gridArea='context';$('navChats').style.gridArea='nav';$('strictProxy').hidden=true;
    const item={id:crypto.randomUUID(),time:Date.now(),text:'',direction:'in',unread:true,missedCall:true};
    const contact={id:'a'.repeat(64),state:'friend',name:'A',online:true,chat:{last:item,unread:1}};
    const data={me:{id:'b'.repeat(64),device:'c'.repeat(64)},friends:[contact]};
    const direct={raw:()=>data,active:()=>true,sync:async()=>chat.sync(true),bindContactContext(){}};
    const state={},calls=[],reads=[];
    const api={direct:async m=>{
      if(m.op==='chat-history')return {messages:[item]};
      if(m.op==='call')calls.push(m.id);
      if(m.op==='chat-read'){reads.push(m.ids);contact.chat.unread=0;item.unread=false;chat.sync(true);return {};}
    }};
    const chat=privateChats({$,direct,api,state,onError:e=>{throw e;}});
    chat.sync(true);
    const guard=document.createElement('dialog');document.body.append(guard);guard.showModal();
    window.fixture={calls,reads,guard,contact,state,chat};chat.select(contact.id);
  },language);
  const card=page.locator('.dm-missed-call'),action=page.locator('.dm-call-back');
  await card.waitFor();
  const title=language==='en'?'Missed call':'Пропущенный вызов';
  assert.equal(await page.locator('.dm-preview').textContent(),title);
  assert.equal(await card.locator('.link-chat-body').textContent(),title);
  assert.equal(await action.textContent(),language==='en'?'Call back':'Перезвонить');
  assert.equal(await page.locator('#dmBadge').textContent(),'1');
  assert.equal(await page.evaluate(()=>fixture.reads.length),0);
  await page.evaluate(()=>{fixture.guard.close();fixture.chat.focused();});
  await page.waitForFunction(()=>fixture.reads.length===1);
  assert.ok(await page.locator('#dmBadge').isHidden());
  await action.press('Enter');
  assert.deepEqual(await page.evaluate(()=>fixture.calls),['a'.repeat(64)]);
  await page.evaluate(()=>{fixture.contact.online=false;fixture.chat.sync(true);});
  assert.ok(await action.isDisabled());
  await page.evaluate(()=>{fixture.contact.online=true;fixture.state.session={role:'host'};fixture.chat.sync(true);});
  assert.ok(await action.isHidden());
  await page.evaluate(()=>{fixture.state.session=null;fixture.chat.sync(true);});
  await page.setViewportSize({width:600,height:500});
  assert.ok(await card.evaluate(node=>node.scrollWidth<=node.clientWidth&&node.querySelector('footer').getBoundingClientRect().left>=
    node.querySelector('.link-chat-body').getBoundingClientRect().right));
  assert.deepEqual(errors,[]);
  await page.close();
}
(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{for(const lang of ['ru','en'])await ui(browser,lang);}
  finally{await browser.close();}
  console.log('PASS missed calls · RU/EN · unread, keyboard, offline, busy and narrow view');
})().catch(err=>{console.error(err);process.exitCode=1;});
