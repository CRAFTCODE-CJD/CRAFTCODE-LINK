'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');

// Use the production renderer and a locally decoded 82-second audio attachment.
module.exports=async page=>{
  const output=process.env.LINK_VISUAL_DIR;
  if(output)await fs.mkdir(output,{recursive:true});
  for(const language of ['ru','en']){
    await page.evaluate(language=>localStorage.setItem('craftcode.language',language),language);await page.reload();
    await page.evaluate(async()=>{
      const theme=document.createElement('link');theme.rel='stylesheet';theme.href='styles.css';document.head.prepend(theme);
      document.body.style.cssText='display:block;margin:0;padding:20px;background:#111820;overflow:auto;color:#e8f1f5;font-family:Arial,sans-serif';
      document.body.innerHTML='<section id="fixture" style="width:560px;max-width:100%;margin:auto"><div id="dmLog"></div><form hidden><input><button></button></form></section>';
      const {createChatView}=await import('./chat-view.mjs'),{chatAttachments}=await import('./chat-attachments.mjs');
      const rate=8000,count=rate*82,bytes=new ArrayBuffer(44+count*2),view=new DataView(bytes);
      const word=(at,s)=>[...s].forEach((c,i)=>view.setUint8(at+i,c.charCodeAt(0)));
      word(0,'RIFF');view.setUint32(4,bytes.byteLength-8,true);word(8,'WAVEfmt ');view.setUint32(16,16,true);
      view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,rate,true);view.setUint32(28,rate*2,true);
      view.setUint16(32,2,true);view.setUint16(34,16,true);word(36,'data');view.setUint32(40,count*2,true);
      for(let i=0;i<count;i++)view.setInt16(44+i*2,Math.sin(i*Math.PI/20)*9000*(i%rate/rate),true);
      window.roomVoiceBytes=bytes;
      window.layoutPlayed=0;
      const attachments=chatAttachments({scope:()=>({current:()=>true,async doFile(action){
        if(action==='preview')return {bytes,type:'audio/wav'};
        if(action==='played'){window.layoutPlayed++;return true;}
      }}),refresh:async()=>{},onError:error=>{throw error;}});
      const messages=[
        {id:'short',text:'@npi1',own:true,status:'read'},
        {id:'reply',text:'Хорошо',author:'Анна'},
        {id:'lines',text:'Первая строка\nВторая строка',own:true,status:'delivered'},
        {id:'url',text:'https://example.org/'+('a-long-part-of-the-link/').repeat(5),own:true,status:'pending'},
        {id:'long',text:'Текст сообщения с длинной последней строкой и понятным временем отправки. '.repeat(3),author:'Анна'},
        {id:'voice',text:'Voice.wav',author:'Анна',own:false,attachment:{name:'Voice.wav',size:bytes.byteLength,clip:'voice',state:'saved'}},
        {id:'voiceOwn',text:'Voice.wav',own:true,status:'read',attachment:{name:'Voice.wav',size:bytes.byteLength,clip:'voice',state:'saved'}}
      ].map(m=>({...m,time:Date.UTC(2026,10,11,12,31)}));
      const log=document.querySelector('#dmLog');
      window.layoutChat=createChatView({log,scroll:document.documentElement,input:document.querySelector('input'),form:document.querySelector('form'),send:document.querySelector('button'),onSend:async()=>true,
        decorate:attachments.decorate,updateRow:attachments.updateRow,rowVersion:m=>m.attachment?.state||''});
      window.layoutChat.replace(messages);
    });
    await page.locator('[data-id=voice] .voice-wave').waitFor();
    await page.locator('[data-id=voiceOwn] .voice-wave').waitFor();
    assert.match(await page.locator('[data-id=voice] .clip-preview-label').innerText(),/^1:22 · /);
    assert.equal(await page.locator('[data-id=voice] .clip-unplayed').count(),1);
    for(const [name,width,font] of [['normal',560,14],['narrow',280,14],['large-text',280,24]]){
      await page.evaluate(({width,font})=>{
        document.querySelector('#fixture').style.width=width+'px';document.documentElement.style.setProperty('--chat-text-size',font+'px');
      },{width,font});
      await page.emulateMedia({reducedMotion:'reduce'});
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      const result=await page.evaluate(()=>{
        const overlaps=[],overflow=[];
        for(const card of document.querySelectorAll('#dmLog article')){
          const meta=card.querySelector('.link-chat-meta').getBoundingClientRect(),bounds=card.getBoundingClientRect();
          if(card.scrollWidth>card.clientWidth+1)overflow.push(card.dataset.id);
          if(!card.classList.contains('text-message'))continue;
          const walker=document.createTreeWalker(card.querySelector('.link-chat-body'),NodeFilter.SHOW_TEXT);
          while(walker.nextNode()){
            const range=document.createRange();range.selectNodeContents(walker.currentNode);
            for(const text of range.getClientRects())if(text.width&&text.left<meta.right-1&&text.right>meta.left+1&&text.top<meta.bottom-1&&text.bottom>meta.top+1)overlaps.push({id:card.dataset.id,text:text.toJSON(),meta:meta.toJSON()});
          }
          if(meta.left<bounds.left||meta.right>bounds.right)overflow.push(card.dataset.id+' time');
        }
        return {overlaps,overflow,shortHeight:document.querySelector('[data-id=short]').getBoundingClientRect().height};
      });
      if(output)await page.locator('#fixture').screenshot({path:path.join(output,'chat-layout-'+language+'-'+name+'.png')});
      assert.deepEqual(result.overlaps,[],language+' '+name+' text/time overlap');
      assert.deepEqual(result.overflow,[],language+' '+name+' overflow');
      if(font===14)assert(result.shortHeight<36,'short message stays on one text/time line');
    }
    assert.equal(await page.locator('.message-actions-open').count(),0);
    const card=page.locator('[data-id=short]');
    await card.press('Shift+F10');await page.getByRole('menuitem').first().waitFor();await page.keyboard.press('Escape');
    await card.click({button:'right'});await page.getByRole('menuitem').first().waitFor();await page.keyboard.press('Escape');
    await page.evaluate(()=>{document.querySelector('#fixture').style.width='560px';document.documentElement.style.setProperty('--chat-text-size','14px');});
    await page.locator('[data-id=voice] [data-action=preview]').click();
    await page.waitForFunction(()=>window.layoutPlayed===1);
    await page.waitForFunction(()=>document.querySelector('[data-id=voice] audio')?.currentTime>0);
    assert.equal(await page.locator('[data-id=voice] .clip-unplayed').count(),0);
    await page.locator('[data-id=voice] .clip-seek').press('End');
    assert(await page.locator('[data-id=voice] audio').evaluate(p=>p.currentTime>81));
    const close=page.locator('[data-id=voice] [data-action=preview]');
    for(const width of [560,280]){
      await page.evaluate(width=>{document.querySelector('#fixture').style.width=width+'px';},width);
      await close.focus();
      const position=await close.evaluate(button=>{
        const card=button.closest('article'),box=button.getBoundingClientRect(),bounds=card.getBoundingClientRect();
        const time=card.querySelector('.link-chat-meta').getBoundingClientRect();
        return {opacity:getComputedStyle(button).opacity,top:box.top-bounds.top,separate:box.right<=bounds.right&&box.bottom<time.top};
      });
      assert.equal(position.opacity,'1');assert(position.top>=0&&position.top<4&&position.separate);
      const alignment=await page.locator('[data-attachment-kind=voice]').evaluateAll(cards=>cards.map(card=>{
        const left=card.querySelector('.chat-media-preview .clip-time')||card.querySelector('.clip-preview-label');
        const right=card.querySelector('.link-chat-time');
        const textBounds=el=>{const range=document.createRange();range.selectNode(el.firstChild);return range.getBoundingClientRect();};
        const a=textBounds(left),b=textBounds(right);
        return {id:card.dataset.id,left:a.toJSON(),right:b.toJSON(),aligned:Math.abs(a.bottom-b.bottom)<1&&a.right<b.left};
      }));
      assert(alignment.every(item=>item.aligned),JSON.stringify(alignment));
      if(output)await page.locator('#fixture').screenshot({path:path.join(output,'chat-voice-close-'+language+'-'+width+'.png')});
    }
    await close.press('Enter');
    assert.equal(await page.locator('[data-id=voice] .clip-unplayed').count(),0);
    await page.locator('[data-id=voiceOwn] [data-action=preview]').click();
    await page.waitForFunction(()=>document.querySelector('[data-id=voiceOwn] audio')?.currentTime>0);
    assert.equal(await page.evaluate(()=>window.layoutPlayed),1,'own playback does not mark an incoming clip');
    const own=page.locator('[data-id=voiceOwn]');
    const baseline=await own.evaluate(card=>{
      const text=element=>{const r=document.createRange();r.selectNode(element.firstChild);return r.getBoundingClientRect();};
      const left=text(card.querySelector('.clip-time')),right=text(card.querySelector('.link-chat-time'));
      const close=card.querySelector('[aria-expanded=true]').getBoundingClientRect(),speed=card.querySelector('.clip-speed').getBoundingClientRect();
      return Math.abs(left.bottom-right.bottom)<1&&left.right<right.left&&speed.right<=close.left;
    });
    assert(baseline,'own playback, speed, timestamp and receipt fit the narrow row');
    if(output)await page.locator('#fixture').screenshot({path:path.join(output,'chat-voice-own-'+language+'.png')});
    await own.locator('[data-action=preview]').press('Enter');
    if(output)await page.locator('#fixture').screenshot({path:path.join(output,'chat-layout-'+language+'-played.png')});
    await checkOtherChats(page,language);
    await checkPhotos(page,language);
  }
  console.log('PASS compact chat RU/EN: text/time same-line, long/link/multiline, 280px, 24px font, keyboard menu, decoded 82-second waveform, duration/size and local played marker.');
};

async function checkOtherChats(page,language){
  await page.evaluate(async()=>{
    const {createChatView}=await import('./chat-view.mjs');
    const {RoomFiles}=await import('./room-files.mjs');
    const fixture=document.querySelector('#fixture');
    fixture.style.width='250px';
    fixture.innerHTML='<div id="roomChat"><div id="chatMessages"></div></div><div id="groupLog"></div><div id="gameHistory"></div><form hidden><input><button></button></form>';
    for(const href of ['workspace.css','profile-appearance.css','group-feed.css']){
      const sheet=document.createElement('link');sheet.rel='stylesheet';sheet.href=href;
      await new Promise((resolve,reject)=>{
        sheet.onload=resolve;sheet.onerror=reject;
        if(href==='workspace.css')document.querySelector('link[href="chat-view.css"]').before(sheet);else document.head.append(sheet);
      });
    }
    document.documentElement.dataset.theme='light';
    const inputs={input:fixture.querySelector('input'),form:fixture.querySelector('form'),send:fixture.querySelector('button'),onSend:async()=>true};
    const name='match-'+('file'.repeat(24))+'.zip';
    const roomChat=createChatView({...inputs,log:document.getElementById('chatMessages'),dayDividers:true,maxMessages:1});
    window.layoutRoom=roomChat;
    const shelf=new RoomFiles({selfId:'host',role:'host'},async ({op})=>{
      if(op==='preview')return {type:'audio/wav',bytes:window.roomVoiceBytes};
    });
    window.layoutShelf=shelf;
    const voice={id:'voice',author:'host',name:'Voice.wav',clip:'voice',size:window.roomVoiceBytes.byteLength,seenAt:Date.now()};
    shelf.entries.set(voice.id,voice);shelf.local.add(voice.id);shelf.render(document.getElementById('chatMessages'),roomChat);
    const file={id:'zip',name,size:1024};
    const group=createChatView({...inputs,log:document.getElementById('groupLog'),decorate(card){
      const button=document.createElement('button');button.type='button';button.className='button button-secondary';
      button.dataset.action='channel-file';button.textContent=name;button.onclick=()=>window.channelOpened=true;card.append(button);
    }});
    group.append({id:'file',file,time:Date.now(),author:'Host'});
    const lan=createChatView({...inputs,log:document.getElementById('gameHistory')});
    lan.append({id:'long',text:name,time:Date.now(),author:'Guest'});
  });
  const voice=page.locator('#chatMessages article');
  await voice.locator('.voice-wave').waitFor();
  const alignment=()=>voice.evaluate(card=>{
    const label=card.querySelector('.clip-time')||card.querySelector('.clip-preview-label');
    const text=el=>{const r=document.createRange();r.selectNode(el.firstChild);return r.getBoundingClientRect();};
    const a=text(label),b=text(card.querySelector('time'));
    return {heightDifference:a.bottom-b.bottom,overlap:a.right-b.left};
  });
  const preview=voice.locator('button[aria-expanded]');
  for(const playing of [false,true]){
    if(playing){await preview.click();await page.waitForFunction(()=>document.querySelector('#chatMessages audio')?.currentTime>0);}
    const measured=await alignment();
    assert(Math.abs(measured.heightDifference)<1&&measured.overlap<0,'room voice timestamp '+JSON.stringify(measured));
  }
  await preview.press('Shift+F10');
  const remove=page.getByRole('menuitem',{name:language==='ru'?'Убрать':'Remove',exact:true});
  await remove.waitFor();await page.keyboard.press('Escape');
  assert(await preview.evaluate(el=>el===document.activeElement),'Escape restores the player control');
  const group=page.locator('#groupLog [data-action=channel-file]');
  assert(await group.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'long group filename fits');
  await group.press('Shift+F10');
  await page.getByRole('menuitem',{name:language==='ru'?'Файлы канала':'Channel files'}).press('Enter');
  assert(await page.evaluate(()=>window.channelOpened),'group file menu activates the existing channel action');
  assert(await page.locator('#gameHistory article').evaluate(el=>el.scrollWidth<=el.clientWidth+1),'long LAN message fits');
  assert.equal(await page.locator('#chatMessages .link-chat-day').count(),1);
  await page.evaluate(()=>{
    const time=layoutShelf.entries.get('voice').seenAt+86400000;
    layoutRoom.append({text:'Older',time});layoutRoom.append({text:'Latest',time});
  });
  assert.equal(await page.locator('#chatMessages .link-chat-day').count(),2);
  assert.equal(await page.locator('#chatMessages .chat-attachment').count(),1,'rolling the log retains shared files');
  await page.evaluate(()=>window.layoutShelf.close());
  assert.equal(await page.locator('#chatMessages .link-chat-day').count(),1,'closing the shelf removes the empty day');
  assert.equal(await page.locator('#chatMessages .link-chat-body').textContent(),'Latest');
}


async function checkPhotos(page,language){
  await page.setViewportSize({width:380,height:620});
  await page.evaluate(async()=>{
    const {createChatView}=await import('./chat-view.mjs');
    const {chatAttachments}=await import('./chat-attachments.mjs');
    const {ChatPlayer}=await import('./chat-player.mjs');
    const {RoomFiles}=await import('./room-files.mjs');
    const fixture=document.querySelector('#fixture');
    fixture.innerHTML='<div id="dmLog"></div><div id="roomChat"><div id="chatMessages"></div></div><div id="groupLog"></div><div id="gameHistory"></div><form hidden><input><button></button></form>';
    const canvas=document.createElement('canvas');canvas.width=960;canvas.height=440;
    canvas.getContext('2d').fillRect(5,5,320,120);
    const bytes=await (await fetch(canvas.toDataURL())).arrayBuffer();
    window.photoExpected=canvas.toDataURL().split(',')[1];
    window.photoRequests=[];
    const get=async id=>{
      window.photoRequests.push(id);
      if(id==='unavailable')throw Error('not locally available');
      if(id==='invalid')return {bytes:new Uint8Array([0,5]),type:'image/png'};
      if(id==='second')return {bytes:Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='),c=>c.charCodeAt(0)),type:'image/gif'};
      return {bytes,type:'image/png'};
    };
    const inputs={input:fixture.querySelector('input'),form:fixture.querySelector('form'),send:fixture.querySelector('button'),onSend:async()=>true};
    const items=['first','unavailable','second','invalid'].map(id=>({
      id,author:'Guest',time:new Date(2026,1,1,12,23).getTime(),text:'Example caption',
      attachment:{id,size:bytes.byteLength,name:id+(id==='second'?'.gif':'.png'),state:id==='unavailable'?'offered':'saved'}
    }));
    window.galleryCleanup={};
    const onError=error=>{throw error;};
    for(const id of ['dmLog','gameHistory']){
      const a=chatAttachments({scope:()=>({name:'Guest',current:()=>true,doFile:(_op,m)=>get(m.messageId)}),refresh:async()=>{},onError});
      const chat=createChatView({...inputs,log:document.getElementById(id),decorate:a.decorate,updateRow:a.updateRow,rowVersion:m=>m.attachment.state});
      chat.replace(items.map(m=>({...m,author:id==='dmLog'?undefined:m.author})));
      window.galleryCleanup[id]=()=>{chat.replace([]);a.reconcile();};
    }
    const player=new ChatPlayer();
    const group=createChatView({...inputs,log:document.getElementById('groupLog'),decorate(card,m){
      player.groupPreview(card,{...m.file,canDownload:true,canReveal:m.id!=='unavailable'},false,()=>get(m.id),onError);
    }});
    for(const {attachment,...m} of items)group.append({...m,file:attachment});
    window.galleryCleanup.groupLog=()=>{group.reset();player.reconcile();};
    const roomChat=createChatView({...inputs,log:document.getElementById('chatMessages')});
    const shelf=new RoomFiles({selfId:'host',role:'host'},({id})=>get(id));
    shelf.names.set('guest','Guest');
    for(const m of items){
      shelf.entries.set(m.id,{...m.attachment,author:'guest',caption:m.text,seenAt:m.time});
      if(m.id!=='unavailable')shelf.downloads.set(m.id,{token:m.id,final:true,v:shelf.entries.get(m.id)});
    }
    shelf.render(document.getElementById('chatMessages'),roomChat);
    window.galleryCleanup.chatMessages=()=>shelf.close();
  });
  const image=page.locator('.photo-stage img');
  for(const id of ['dmLog','gameHistory','groupLog','chatMessages']){
    const thumbnails=page.locator('#'+id+' button.preview-photo');
    assert.equal(await thumbnails.count(),3);
    await thumbnails.first().click();
    await image.waitFor({timeout:4000});
    assert.equal(await page.locator('.photo-info strong').textContent(),'Guest');
    assert.match(await page.locator('.photo-info small').textContent(),/12:23/);
    assert.equal(await page.locator('.photo-caption').textContent(),'Example caption');
    assert.equal(await page.locator('.photo-nav span').textContent(),'1 / 3');
    assert(await page.locator('.photo-lightbox').evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert(await page.locator('.photo-tools').evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert.equal(await page.locator('.photo-save').getAttribute('title'),language==='ru'?'Сохранить как':'Save as');
    if(id==='dmLog'){
      const download=page.waitForEvent('download');
      await page.keyboard.press('Control+s');
      const original=await download;
      assert.equal(original.suggestedFilename(),'first.png');
      assert.equal((await fs.readFile(await original.path())).toString('base64'),await page.evaluate(()=>window.photoExpected));
      await original.delete();
      await image.hover();await page.mouse.wheel(0,-90);
      await page.waitForFunction(()=>parseInt(document.querySelector('.photo-tools output').textContent)>40);
      await page.keyboard.press('1');const before=await image.boundingBox();
      await page.mouse.move(190,300);await page.mouse.down();await page.mouse.move(260,300);await page.mouse.up();
      assert((await image.boundingBox()).x>before.x+50);
      await page.keyboard.press('0');
    }
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(()=>document.querySelector('.photo-stage img')?.naturalWidth===1);
    await page.keyboard.press('ArrowRight');await page.locator('.photo-notice button').waitFor();
    await page.keyboard.press('ArrowLeft');await image.waitFor();
    await page.locator('.photo-message').click();
    assert(await thumbnails.nth(1).evaluate(b=>b===document.activeElement));
    await thumbnails.first().click();await image.waitFor();
    await page.evaluate(id=>window.galleryCleanup[id](),id);
    assert.equal(await page.locator('dialog.photo-lightbox').count(),0);
  }
  assert(!(await page.evaluate(()=>window.photoRequests.includes('unavailable'))));
  console.log('PASS '+language+' photos: DM, LAN, group, room. Original PNG, GIF, failure, zoom, focus and cleanup.');
  await page.setViewportSize({width:1280,height:720});
}
