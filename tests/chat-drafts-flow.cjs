'use strict';
const assert=require('node:assert/strict');

// Delay only the native send response. All navigation, inputs and forms use the desktop renderer.
module.exports=async function verifyDrafts(page){
  await page.evaluate(()=>{
    const original=craftlink.direct;
    const friends=['A','B'].map((name,i)=>({id:String(i+3).repeat(64),name,state:'friend',online:true,chat:{supported:true,files:true}}));
    const group={id:'team',name:'Team',role:'owner',online:true,members:[],channels:friends.map(f=>({id:f.name,name:f.name,type:'text'}))};
    const fixture=window.draftQA={sends:[],settle:null};
    fixture.checks=[];fixture.cancellations=[];
    fixture.update=(job,done=false)=>roomFixture.emit({...job,type:'file-check',done});
    craftlink.offerSelectedFile=(_target,file,_caption,draft)=>new Promise((resolve,reject)=>{
      const job={id:crypto.randomUUID(),draft,name:file.name,total:20*1024**3,offset:5*1024**3};
      fixture.checks.push(job);
      fixture.finishFile=sent=>{
        fixture.update(job,true);
        if(sent)resolve(true);else reject(new Error('File check canceled.'));
      };
      if(fixture.checking)fixture.update(job);
    });
    craftlink.cancelFileCheck=async id=>{fixture.cancellations.push(id);return true;};
    craftlink.direct=async r=>{
      if(r.op==='group-open')return group;
      if(r.op==='group-file-list'||r.op==='group-shared-with')return [];
      if(fixture.history&&r.id===friends[0].id){
        const row=index=>({id:'msg-'+index,text:'History '+index,direction:'in',time:Date.UTC(2026,1,1,0,index)});
        if(r.op==='chat-search')return {matches:[row(0)],nextBefore:null};
        if(r.op==='chat-history'){
          if(r.before||r.around)return {messages:[row(0)],hasLater:true,found:true};
          return {messages:Array.from({length:50},(_,i)=>row(i+1)),hasMore:true};
        }
      }
      if(r.op==='chat-history'||r.op==='group-history')return {messages:[]};
      if(r.op==='chat-send'||r.op==='group-send'){
        fixture.sends.push({id:r.clientId||r.nonce,recipient:r.channel||r.id,text:r.text});
        return new Promise((resolve,reject)=>{fixture.settle=success=>{
          fixture.settle=null;
          if(success)resolve(true);else reject(Error('fixture: acknowledgement lost'));
        };});
      }
      const result=await original(r);
      if(r.op==='state'){result.friends=friends;result.groups={items:[group],invites:[],transfers:[]};}
      return result;
    };
    roomFixture.refresh();
  });
  for(const variant of ['dm','group']){
    const personal=variant==='dm',input=page.locator(personal?'#dmInput':'#groupInput');
    const send=page.locator(personal?'#dmSend':'#groupSend');
    if(!personal)await page.click('#navGroups');
    const select=async name=>{
      const id=(name==='A'?'3':'4').repeat(64);
      const button=personal?page.locator('#quickPeople [data-person="'+id+'"]:visible, #dmList [data-person="'+id+'"]:visible'):page.locator('[data-group-channel="'+name+'"]');
      await button.click();
      await page.waitForFunction(({personal,name})=>personal?
        document.querySelector('#dmTitle').textContent===name&&!document.querySelector('#dmInput').disabled:
        document.querySelector('#groupChannelName').textContent==='# '+name,{personal,name});
    };
    const submitted=()=>page.evaluate(()=>draftQA.sends.slice());
    const settle=success=>page.evaluate(success=>draftQA.settle(success),success);
    const ready=()=>page.waitForFunction(personal=>!document.querySelector(personal?'#dmSend':'#groupSend').disabled,personal);
    if(personal){
      await page.evaluate(()=>draftQA.history=true);await select('A');
      await page.locator('#dmLog article').last().getByText('History 50',{exact:true}).waitFor();
      const jump=page.locator('#dmForm .chat-to-bottom');
      await page.locator('#dmScroll').evaluate(el=>el.scrollTop=0);
      await jump.click();await jump.waitFor({state:'hidden'});
      assert(await input.evaluate(el=>document.activeElement===el));
      await page.click('#dmEarlier');
      await page.locator('#dmLog').getByText('History 0',{exact:true}).waitFor();
      assert.equal(await jump.isVisible(),false);
      await page.click('#dmLatest');
      await page.locator('#dmEarlier').waitFor();
      await input.press('Control+f');await page.fill('#dmFindQuery','History 0');
      await page.press('#dmFindQuery','Enter');await page.click('#dmFindResults button');
      await page.locator('#dmLog article.dm-search-hit').getByText('History 0',{exact:true}).waitFor();
      await page.evaluate(()=>draftQA.history=false);await page.click('#dmLatest');
      await page.locator('#dmLog article').waitFor({state:'hidden'});
    }
    await select('A');
    await input.fill('A unsent');
    await select('B');assert.equal(await input.inputValue(),'');
    await input.fill('B unsent');
    await select('A');assert.equal(await input.inputValue(),'A unsent');
    await input.press('Enter');const first=(await submitted()).at(-1);
    assert.equal(first.recipient,personal?'3'.repeat(64):'A');
    await select('B');assert.equal(await input.inputValue(),'B unsent');assert(await send.isEnabled());
    await select('A');assert(await send.isDisabled());
    const count=(await submitted()).length;
    await input.press('Enter');assert.equal((await submitted()).length,count);
    await select('B');await settle(true);
    await select('A');assert.equal(await input.inputValue(),'','a completed send must not reappear');
    await input.fill('one');await input.press('Enter');
    await input.fill('temporary');await input.fill('one'); // A fresh draft with identical content.
    await select('B');await settle(true);
    await select('A');assert.equal(await input.inputValue(),'one');await ready();
    await input.press('Enter');const failed=(await submitted()).at(-1);
    await select('B');await settle(false);await select('A');
    assert.equal(await input.inputValue(),'one');await ready();
    await input.press('Enter');const retry=(await submitted()).at(-1);
    assert.equal(retry.id,failed.id,'a retry after lost acknowledgement must be idempotent');
    await settle(true);
    await page.waitForFunction(personal=>!document.querySelector(personal?'#dmInput':'#groupInput').value,personal);
    await select('B');assert.equal(await input.inputValue(),'B unsent');
    await input.press('Enter');await select('A');await input.fill('private to this profile');
    await page.evaluate(()=>roomFixture.changeOwner(crypto.randomUUID()));
    await select('A');assert.equal(await input.inputValue(),'','no draft follows a profile switch');
    await select('B');assert.equal(await input.inputValue(),'');
    await input.fill('new profile');await settle(true);assert.equal(await input.inputValue(),'new profile');
    const drop=name=>input.evaluate((node,name)=>{
      const dataTransfer=new DataTransfer();
      dataTransfer.items.add(new File(['fixture'],name));
      node.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer}));
    },name);
    await drop('old-file.txt');await page.click('#attachmentDraftSend');
    await page.evaluate(()=>roomFixture.changeOwner(crypto.randomUUID()));
    await page.locator('#attachmentDraft').waitFor({state:'hidden'});
    await select('A');await input.fill('new attachment caption');await drop('new-file.txt');
    // Initial progress can arrive after switching. The former offer is
    // canceled once, and must not take control of this new draft.
    await page.evaluate(()=>{
      const previous=draftQA.checks.at(-1);
      draftQA.update(previous);draftQA.update(previous);
      draftQA.finishFile(true);
    });
    assert(await page.evaluate(()=>draftQA.cancellations.filter(id=>id===draftQA.checks.at(-1).id).length===1));
    assert.equal(await page.inputValue('#attachmentCaption'),'new attachment caption');
    assert(await page.locator('#attachmentDraftItems').getByText('new-file.txt',{exact:true}).isVisible());
    await page.click('#attachmentDraftCancel');
    await page.evaluate(()=>{draftQA.checking=true;draftQA.checks=[];draftQA.cancellations=[];});
    await input.evaluate(node=>{
      const dataTransfer=new DataTransfer();
      for(const name of ['part1.bin','part2.bin','part3.bin'])dataTransfer.items.add(new File(['fixture'],name));
      node.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer}));
    });
    const panel=page.locator('#attachmentDraftProgress');
    await page.click('#attachmentDraftSend');
    await panel.getByText('25%',{exact:false}).waitFor();
    assert.equal(await panel.locator('progress').evaluate(el=>el.position),.25);
    await page.evaluate(()=>{
      const sample=performance.now()+2000;
      Object.defineProperty(performance,'now',{configurable:true,value:()=>sample});
      try{draftQA.update({...draftQA.checks[0],offset:10*1024**3});}
      finally{delete performance.now;}
    });
    assert.equal(await panel.locator('progress').evaluate(el=>el.position),.5);
    assert.match(await panel.innerText(),/≈ \d+:\d{2}/);
    if(personal)await page.keyboard.press('Escape');
    else await page.click('#attachmentDraftCancel');
    await page.waitForFunction(()=>draftQA.cancellations.length===1,null,{timeout:3000});
    assert(await page.locator('#attachmentDraftCancel').isDisabled());
    await page.evaluate(()=>draftQA.finishFile(false));
    await panel.waitFor({state:'hidden'});
    assert(await page.locator('#attachmentDraft').isVisible());
    assert.equal(await page.inputValue('#attachmentCaption'),'new attachment caption');
    assert.equal(await page.locator('#attachmentDraftItems .draft-file').count(),3);
    assert.deepEqual(await page.evaluate(()=>draftQA.checks.map(job=>job.name)),['part1.bin']);
    await page.click('#attachmentDraftSend');
    await page.evaluate(()=>draftQA.finishFile(true));
    await page.waitForFunction(()=>draftQA.checks.length===3);
    assert(await page.evaluate(()=>new Set(draftQA.checks.map(job=>job.draft)).size===3));
    assert.equal(await page.locator('#attachmentDraftItems .draft-file').count(),2);
    await page.evaluate(()=>{draftQA.update(draftQA.checks[0],true);});
    assert(await panel.isVisible());
    await page.evaluate(()=>roomFixture.changeOwner(crypto.randomUUID()));
    await page.locator('#attachmentDraft').waitFor({state:'hidden'});
    assert(await page.evaluate(()=>draftQA.cancellations.at(-1)===draftQA.checks.at(-1).id));
    await page.evaluate(()=>{draftQA.checking=false;draftQA.finishFile(false);});
    await select('A');
    await input.focus();
    await page.evaluate(()=>{
      draftQA.native=Array.from({length:4},(_,i)=>({id:crypto.randomUUID(),draft:null,total:256*1024**3,
        offset:8*1024**3,name:'file-'+i+'-'+('a'.repeat(150))+'.zip'}));
      draftQA.native.forEach(job=>draftQA.update(job));
    });
    const tray=page.locator('#fileChecks');
    assert.equal(await tray.locator('progress').count(),4);
    assert(await input.evaluate(el=>document.activeElement===el));
    assert(await tray.evaluate(el=>el.scrollWidth===el.clientWidth));
    const a=await input.boundingBox(),b=await tray.boundingBox();
    assert(a&&b&&b.x+b.width<=a.x,'checks must not cover the chat input');
    await tray.locator('button').last().press('Enter');
    assert(await page.evaluate(()=>draftQA.cancellations.at(-1)===draftQA.native.at(-1).id));
    await page.evaluate(()=>draftQA.native.forEach(job=>draftQA.update(job,true)));
    assert(await tray.isHidden());
  }
  console.log('PASS attachment checks in DM/group: picker tray, keyboard, batch retry, draft/profile isolation and cancellation.');
  console.log('PASS desktop personal and group drafts: history, search, scroll, navigation, late completion, duplicate suppression, edits, retry identity and attachment isolation on profile switch.');
};
