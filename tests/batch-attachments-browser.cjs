'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
const pick=require('./pick-attachments.cjs');

module.exports=async({host,guest,stores,tr,language})=>{
  const file=(name,i)=>({name,mimeType:'application/octet-stream',buffer:Buffer.alloc(41337+i,i)});
  const files=[file('Level-pack.zip',1),file('Краткая инструкция.pdf',2),file('Results.csv',3)];
  const draft=host.locator('#attachmentDraft'),rows=draft.locator('.draft-file');
  const card=name=>guest.locator('#chatMessages .chat-attachment').filter({hasText:name});
  await host.click('#chatAttach summary');
  await pick(host,'#chatFile',[...files.slice(0,2),file('to-remove.txt',4)],{send:false});
  assert.equal(await rows.count(),3);
  await rows.last().locator('button').press('Enter');
  await pick(host,'#attachmentDraftAdd',files[2],{send:false});
  assert.deepEqual(await rows.locator('bdi').allTextContents(),files.map(f=>f.name));
  assert.equal(await rows.locator('.chat-file-badge').count(),3);
  await host.fill('#attachmentCaption','Для проверки');
  await host.setViewportSize({width:800,height:560});
  await host.waitForTimeout(300);
  if(process.env.LINK_UI_QA_IMAGES){
    await fs.mkdir(process.env.LINK_UI_QA_IMAGES,{recursive:true});
    await draft.screenshot({path:path.join(process.env.LINK_UI_QA_IMAGES,'batch-'+language+'.png')});
  }
  assert(await draft.evaluate(node=>node.scrollWidth<=node.clientWidth+1&&node.scrollHeight<=node.clientHeight+1));
  await pick(host,'#attachmentDraftAdd',Array.from({length:10},(_,i)=>file(i+'.txt',6+i)),{send:false});
  assert.equal(await rows.count(),3);
  assert.match(await host.innerText('#attachmentDraftStatus'),/12/);
  await host.evaluate(()=>{
    const api=window.craftlink,offer=api.offerSelectedFile;
    window.calls=[];
    api.offerSelectedFile=async(...args)=>{
      calls.push(args[1].name);
      if(calls.length===1)await new Promise(resolve=>{window.unblock=resolve;});
      if(calls.length===2)throw Error('ENOENT');
      return offer(...args);
    };
  });
  await host.press('#attachmentCaption','Enter');
  await host.waitForFunction(()=>!!window.unblock);
  await host.click('#attachmentDraftCancel');
  await host.evaluate(()=>window.unblock());
  await rows.nth(2).waitFor({state:'detached'});
  assert.equal(await rows.count(),2);
  assert.equal(await host.inputValue('#attachmentCaption'),'');
  await card(files[0].name).getByText('Для проверки',{exact:true}).waitFor();
  await host.click('#attachmentDraftSend');
  await host.waitForFunction(()=>!document.querySelector('#attachmentDraftSend').disabled);
  assert.equal(await rows.count(),2);
  await host.click('#attachmentDraftSend');
  await draft.waitFor({state:'hidden'});
  assert.deepEqual(await host.evaluate(()=>calls),[files[0].name,files[1].name,files[1].name,files[2].name]);
  await card(files[2].name).waitFor();
  assert.equal(stores[1].completed.size,0);
  for(const [i,{name,buffer}] of files.entries()){
    const item=card(name);
    assert.equal(await item.count(),1);
    assert.equal(await item.locator('.attachment-caption').count(),i===0?1:0);
    await item.getByRole('button',{name:tr('Скачать')}).click();
    await item.getByText(tr('Сохранено'),{exact:true}).waitFor();
    const dest=[...stores[1].completed.values()].find(p=>path.basename(p)===name);
    assert(dest);assert.deepEqual(await fs.readFile(dest),buffer);
  }
  console.log('PASS',language,'multi-select, add/remove, limit, stop, retry, caption, no duplicates, 3 verified downloads');
};
