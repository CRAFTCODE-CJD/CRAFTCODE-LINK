'use strict';
// LINK_QA_BOARD=1 node tests/private-chat-desktop.cjs
// Two real LINK profiles, their call, private DHT and isolated board windows.
// One host OS cannot focus two independent apps at once. After a negative
// control with real native focus, model the two desktops' foreground state.
// Never display, focus or control a real desktop window.
const assert=require('node:assert/strict');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {setTimeout:delay}=require('node:timers/promises');
const voice=require('./received-voice.cjs');

async function emulateDesktop(client,boardURL){
  await client.app.evaluate(({app,BrowserWindow},{base,boardURL})=>{
    const windows=BrowserWindow.getAllWindows();
    const main=windows[0];
    if(process.env.LINK_QA_BOARD!=='1'||base!==process.env.LINK_CHAT_TEST_DATA||
       app.isPackaged||windows.length!==1||main.isVisible()||main.isFocused()||
       !main.webContents.getURL().endsWith('/renderer/index.html'))throw Error('Requires isolated hidden QA profile');
    const hidden=main.isVisible.bind(main);
    globalThis.qaBoardStage=[];
    let active=null;
    main.isVisible=()=>true;
    main.isFocused=main.webContents.isFocused=()=>!active;
    app.on('browser-window-created',(_,win)=>{
      globalThis.qaBoardStage.push('created');
      if(win.getParentWindow()!==main||win.isVisible())return;
      globalThis.qaBoardStage.push('child');
      win.once('closed',()=>globalThis.qaBoardStage.push('closed'));
      win.webContents.once('did-finish-load',()=>globalThis.qaBoardStage.push(win.webContents.getURL()===boardURL?'loaded':'wrong-url'));
      win.webContents.once('did-fail-load',(_,code)=>globalThis.qaBoardStage.push('load:'+code));
      const childVisible=win.isVisible.bind(win),wc=win.webContents;
      // show/focus are already no-ops in the parent test launcher. Keep
      // native windows hidden even if the application asks to show one.
      win.show=win.showInactive=win.focus=()=>{};
      win.isVisible=()=>wc.getURL()===boardURL;
      win.isFocused=wc.isFocused=()=>active===win;
      win.once('closed',()=>{
        if(active===win)active=null;
        delete globalThis.qaActivateBoard;
        delete globalThis.qaDropBoardFocus;
      });
      globalThis.qaActivateBoard=()=>{
        if(active||hidden()||childVisible()||wc.getURL()!==boardURL||
           wc.session===main.webContents.session||wc.session.isPersistent())
          throw Error('Board window isolation failed');
        active=win;
        win.emit('focus'); // simulated event only, never win.focus()
      };
      globalThis.qaDropBoardFocus=()=>{
        if(active!==win||hidden()||childVisible())throw Error('Focus model lost its window');
        active=null;
        win.emit('blur');
      };
    });
  },{base:client.base,boardURL});
}

const state=client=>client.page.evaluate(async()=>(await window.craftlink.helpBoard({op:'status'})).state);
async function waitState(client,value){
  await client.page.waitForFunction(async v=>(await window.craftlink.helpBoard({op:'status'})).state===v,value,{timeout:10000});
}

module.exports=async({a,b,root,errors})=>{
  const boardURL=pathToFileURL(path.join(root,'src/assistance/board.html')).href;
  const clients=[a,b];
  const name=c=>c===a?'Анна':'Борис';
  const tile=(c,peer)=>c.page.locator('.voice-tile').filter({has:c.page.locator('.voice-name',{hasText:name(peer)})});
  const audio=()=>Promise.all([voice(a.page,'3'),voice(b.page,'0')]);
  const allIdle=()=>Promise.all(clients.map(c=>waitState(c,'idle')));
  async function details(owner,helper){
    const target=tile(owner,helper);
    await target.click({button:'right'});
    await owner.page.click('#openHelpBoard');
    await owner.page.locator('#boardDialog[open] #boardContinue:enabled').waitFor();
    assert.equal(await owner.page.textContent('#boardFriend'),name(helper));
    assert.equal(await owner.page.textContent('#boardContinue'),'Пригласить на доску');
    assert(await owner.page.evaluate(()=>document.activeElement.id==='boardCancel'));
    await owner.page.keyboard.press('Tab');
    assert(await owner.page.evaluate(()=>document.activeElement.id==='boardContinue'));
    await owner.page.keyboard.press('Enter');
    await owner.page.locator('#boardDialog').waitFor({state:'hidden'});
  }
  async function sheet(client){
    const until=Date.now()+10000;
    let page;
    while(!(page=client.app.windows().find(p=>p.url()===boardURL))){
      if(Date.now()>=until){
        const flags=await client.app.evaluate(({BrowserWindow})=>({events:globalThis.qaBoardStage,count:BrowserWindow.getAllWindows().length}));
        assert.fail('Expected a local board window '+JSON.stringify({...flags,state:await state(client),pages:client.app.windows().length}));
      }
      await delay(50);
    }
    page.setDefaultTimeout(10000);
    page.on('pageerror',e=>errors.push(String(e)));
    const session=await page.context().newCDPSession(page);
    await session.send('Emulation.setFocusEmulationEnabled',{enabled:true});
    await page.waitForLoadState('load');
    assert(await page.evaluate(()=>!document.hidden&&document.hasFocus()&&!!window.linkBoard&&!window.craftlink&&!window.require));
    await client.app.evaluate(()=>globalThis.qaActivateBoard());
    return page;
  }
  async function invite(owner,helper){
    await details(owner,helper);
    const host=await sheet(owner);
    await helper.page.locator('#boardInvite').waitFor();
    assert.equal(await helper.page.textContent('#boardInviter'),name(owner));
    assert.equal(await state(helper),'incoming');
    assert.equal(helper.app.windows().length,1,'A remote invitation must not open a window');
    return host;
  }
  async function agree(owner,helper){
    const host=await invite(owner,helper);
    await helper.page.locator('#boardOpen').press('Enter');
    const guest=await sheet(helper);
    await guest.locator('#accept:enabled').waitFor();
    assert(await host.isHidden('#confirm')&&await host.isHidden('#work')&&await guest.isHidden('#work'));
    await guest.locator('#accept').press('Enter');
    await host.locator('#confirm:enabled').waitFor();
    assert(await guest.isHidden('#work')&&await host.isHidden('#work'),'Owner consent missing');
    await host.locator('#confirm').press('Enter');
    for(const page of [guest,host]){
      await page.locator('#work').waitFor();
      assert.equal(await page.textContent('#line1 bdi'),'');
      assert.equal(await page.textContent('#coordinates'),'');
    }
    assert(await host.isHidden('#editor')&&await host.isDisabled('#point'));
    await guest.locator('#line1').press('Enter');
    await guest.locator('#text:enabled').waitFor();
    await guest.fill('#text','Совместная заметка');
    await guest.press('#text','Enter');
    await host.waitForFunction(()=>document.querySelector('#line1 bdi').textContent==='Совместная заметка');
    await guest.waitForFunction(()=>document.querySelector('#line1 bdi').textContent==='Совместная заметка');
    await guest.locator('#point').press('ArrowRight');
    await guest.locator('#point').press('Enter');
    await host.waitForFunction(()=>document.querySelector('#coordinates').textContent==='528 × 128');
    return {host,guest};
  }

  await b.page.click('#navFriends');
  await a.page.click('#dmCall');
  await b.page.click('#peerAccept');
  for(const client of clients){
    await client.page.waitForFunction(()=>document.querySelector('#participantsCount').textContent==='2 / 8');
    assert.equal(await client.page.getAttribute('#micBtn','aria-pressed'),'false');
    await client.page.click('#micBtn');
  }
  const initial=await audio();
  await allIdle();
  for(const c of clients)await c.page.evaluate(()=>{window.initialBoardPeer=window.qaConnections.at(-1);});
  // No modeled native focus yet. Hidden main windows must not start a board.
  await details(a,b);
  await allIdle();
  for(const c of clients){
    assert.equal(c.app.windows().length,1);
    await emulateDesktop(c,boardURL);
  }
  console.log('PASS hidden parent refusal before emulating the two local desktops');
  const first=await invite(a,b);
  await Promise.all([first.waitForEvent('close'),b.page.locator('#boardDecline').press('Enter')]);
  await allIdle();
  console.log('PASS full call, no automatic board opening, invitation declined');
  for(const [owner,helper,reason] of [[a,b,'owner Escape'],[b,a,'helper Stop'],[a,b,'modeled loss of helper focus']]){
    const {host,guest}=await agree(owner,helper);
    for(const c of clients)await c.page.evaluate(async()=>{
      const current=await window.craftlink.helpBoard({op:'status'});
      if(current.state!=='open'||!current.ticket)throw Error('Expected an active board');
      window.previousBoardTicket=current.ticket;
    });
    // Both renderers are destroyed on keydown. Playwright may lose the
    // response to that final action before it can dispatch keyup. A closed
    // target is only expected if BOTH close events and ticket reset follow.
    if(reason==='helper Stop')await guest.locator('#stop').focus();
    const closed=Promise.all([host.waitForEvent('close'),guest.waitForEvent('close')]);
    const action=reason==='owner Escape'?host.keyboard.press('Escape'):
      reason==='helper Stop'?guest.keyboard.press('Enter'):
        helper.app.evaluate(()=>globalThis.qaDropBoardFocus());
    await Promise.all([closed,action.catch(error=>{
      if(!error.message.includes('Target page, context or browser has been closed'))throw error;
    })]);
    await allIdle();
    for(const c of clients)assert(await c.page.evaluate(async()=>{
      const {ticket}=await window.craftlink.helpBoard({op:'status'});
      return !!ticket&&ticket!==window.previousBoardTicket;
    }),'Both local tickets must rotate after revocation');
    console.log('PASS both consent gates, fresh board, typed text, marker and '+reason);
  }
  const final=await audio();
  for(const [i,c] of clients.entries()){
    assert.equal(c.app.windows().length,1);
    assert(await c.page.evaluate(()=>window.initialBoardPeer===window.qaConnections.at(-1)));
    assert(final[i][1].bytes>initial[i][1].bytes&&final[i][1].seconds>initial[i][1].seconds);
  }
  console.log('PASS original WebRTC peers, increasing decoded non-silent voice',JSON.stringify(final.map(([_,s])=>({bytes:s.bytes,seconds:s.seconds}))));
  await a.page.click('#leaveBtn');
  await a.page.click('#confirmYesBtn');
  for(const c of clients)await waitState(c,'unavailable');
};
