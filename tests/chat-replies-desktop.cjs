'use strict';
const assert=require('node:assert/strict');

module.exports=async({a,b})=>{
  for(const client of [a,b])await client.app.evaluate(({BrowserWindow})=>{
    const win=BrowserWindow.getAllWindows()[0];win.isVisible=win.isFocused=()=>true;
  });
  const original='Встречаемся в восемь?',response='Да, буду вовремя',again='Увидимся';
  const row=(c,text)=>c.page.locator('#dmLog article').filter({has:c.page.locator('.link-chat-body',{hasText:text})});
  const action=c=>c.page.locator('.chat-context-menu:popover-open').getByRole('menuitem',{name:'Ответить',exact:true});
  await b.page.click('#navChats');await b.page.locator('#dmList .dm-entry').click();
  await a.page.fill('#dmInput',original);await a.page.press('#dmInput','Enter');
  await row(b,original).waitFor();
  await row(b,original).click({button:'right'});await action(b).click();
  const draft=b.page.locator('#dmReplyDraft');await draft.waitFor();
  assert.match(await draft.innerText(),/Анна/);assert.match(await draft.innerText(),/Встречаемся/);
  assert(await b.page.locator('#dmVoice').isDisabled());assert(await b.page.locator('#dmFile').isDisabled());
  await b.page.fill('#dmInput','Черновик');await b.page.press('#dmInput','Escape');
  await draft.waitFor({state:'hidden'});assert.equal(await b.page.locator('#dmInput').inputValue(),'Черновик');
  await row(b,original).focus();await b.page.keyboard.press('Shift+F10');await action(b).click();
  await b.page.fill('#dmInput',response);await b.page.press('#dmInput','Enter');
  await draft.waitFor({state:'hidden'});await row(a,response).waitFor();
  const aQuote=row(a,response).locator('.dm-reply-quote'),bQuote=row(b,response).locator('.dm-reply-quote');
  assert.equal(await aQuote.locator('.dm-reply-author').textContent(),'Вы');
  assert.equal(await bQuote.locator('.dm-reply-author').textContent(),'Анна');
  assert.equal(await aQuote.locator('.dm-reply-excerpt').textContent(),original);
  await aQuote.click();await a.page.locator('#dmLog article.dm-search-hit').waitFor();
  assert(await row(a,original).evaluate(el=>document.activeElement===el));
  await a.page.setViewportSize({width:740,height:560});
  assert(await aQuote.evaluate(el=>el.clientWidth<=el.closest('article').clientWidth&&el.scrollWidth===el.clientWidth));
  await row(a,response).click({button:'right'});await action(a).click();
  await a.page.locator('#dmReplyDraft').waitFor();
  await a.page.getByRole('button',{name:'Отменить ответ'}).click();
  await a.page.locator('#dmReplyDraft').waitFor({state:'hidden'});
  await row(a,response).click({button:'right'});await action(a).click();
  await a.page.fill('#dmInput',again);await a.page.press('#dmInput','Enter');
  await row(b,again).waitFor();
  assert.equal(await row(b,again).locator('.dm-reply-excerpt').textContent(),response);
  // Clearing one device must not clear the other and must erase its own draft.
  await row(b,again).click({button:'right'});await action(b).click();await draft.waitFor();
  await b.page.click('#dmActions summary');await b.page.click('#dmClear');await b.page.click('#confirmYesBtn');
  await draft.waitFor({state:'hidden'});await b.page.waitForFunction(()=>!document.querySelector('#dmLog article'));
  assert.equal(await a.page.locator('#dmLog article.has-reply').count(),2);
  console.log('PASS real DM replies in both directions; right-click, keyboard context, cancel, draft and attachment state, jump/focus, narrow layout and local clear.');
};
