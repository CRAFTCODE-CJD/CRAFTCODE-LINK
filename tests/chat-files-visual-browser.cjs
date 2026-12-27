'use strict';
// Production chat cards, synthetic offers and an isolated, local-only browser.
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||__dirname]}));
const root=path.resolve(__dirname,'../src/renderer'),origin='https://files.test';

async function exercise(browser,language){
  const page=await browser.newPage({viewport:{width:1376,height:850},reducedMotion:'reduce'});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(4500);
  const template=(await fs.readFile(path.join(root,'index.html'),'utf8')).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'');
  await page.route('**/*',route=>{
    const url=new URL(route.request().url()),resource=url.pathname.slice(1);
    if(url.origin!==origin)return route.abort();
    if(!resource)return route.fulfill({contentType:'text/html',body:template});
    if(!/^(?:[a-z0-9-]+\.(mjs|css)|(?:l10n|assets|vendor)\/[a-z0-9_.-]+)$/i.test(resource))return route.abort();
    return route.fulfill({path:path.join(root,resource)});
  });
  await page.goto(origin);
  await page.evaluate(async lang=>{
    localStorage.setItem('craftcode.language',lang);
    const {createChatView}=await import('./chat-view.mjs');
    const {chatAttachments,fileBadge}=await import('./chat-attachments.mjs');
    const {RoomFiles}=await import('./room-files.mjs');
    const {groupPanel}=await import('./groups.mjs');
    const {localizeStatic}=await import('./locale.mjs');localizeStatic(document);
    const $=id=>document.getElementById(id);
    const ru=lang==='ru',time=Date.now()-35000,gib=1024**3,mib=1024**2;
    const person=ru?'Анна':'Anna',self=ru?'Борис':'Boris';
    const commands=window.testCommands=[];
    const onError=error=>{throw error;};
    const board=document.createElement('main');board.id='cards';
    const sections=[['dmLog','Личные сообщения','Direct messages'],['groupLog','Группа','Group'],['chatMessages','Комната','Room'],['gameHistory','Игровая LAN','Game LAN']];
    for(const [id,title,en] of sections){
      const container=document.createElement('section'),h=document.createElement('h3');
      h.textContent=ru?title:en;container.append(h,$(id));board.append(container);
      if(id==='chatMessages'){$('roomChat').id='';container.id='roomChat';}
    }
    document.body.append(board);
    const style=document.createElement('style');style.textContent=
      'body>*:not(#cards):not(:popover-open){display:none!important}body{overflow:auto}#cards{display:grid;grid-template-columns:1fr 1.08fr .8fr 1fr;gap:18px;padding:20px;align-items:start}'+
      '#cards>section,#cards>#roomChat{display:block;min-width:0}#cards h3{margin:0 0 16px;font-size:15px}#cards .link-chat-log{height:auto;overflow:visible;padding:0;gap:12px}';
    document.head.append(style);
    const init=(id,scope={})=>{
      const form=document.createElement('form'),input=document.createElement('input'),send=document.createElement('button');
      form.append(input,send);
      const chat=createChatView({log:$(id),form,input,send,onError,rowVersion:m=>m.attachment?.state,quoteText:true,...scope});
      return chat;
    };
    const attachments=chatAttachments({scope:()=>({current:()=>true,doFile:async(kind,args)=>commands.push([kind,args.messageId])}),refresh:async()=>{},onError});
    const dm=init('dmLog',attachments),lan=init('gameHistory',attachments);
    function offer(name,size,state,extra={},own=false,caption='',author=''){
      return {id:name,own,text:caption||name,author,time,status:own?'read':undefined,attachment:{name,size,state,...extra}};
    }
    const incoming=offer('Nightfall · Demo.zip',15*gib,'offered',{},false,ru?'Свежая сборка для теста':'New build for testing');
    const downloading=offer('Footage 1440p.mp4',2*gib,'receiving',{pos:gib,canPause:true,bytesPerSecond:12*mib});
    const outgoing=offer('Notes.pdf',346321,'shared',{},true);
    dm.replace([incoming,downloading,outgoing,offer('Settings.json',2130,'saved')]);
    window.advance=()=>{downloading.attachment.pos+=gib/4;dm.replace([incoming,downloading,outgoing]);};
    lan.replace([offer('Map pack.7z',41*mib,'paused',{pos:14*mib},false,'',person),
      offer('League.xlsx',152479,'saved',{},true,'',self),
      offer('Landscape.png',9*mib,'failed',{},false,'',person)]);
    const room=init('chatMessages');
    const files=new RoomFiles({selfId:'self',hostId:'friend',peers:[{id:'friend',name:person}]},async()=>{},()=>{},onError);
    clearInterval(files.timer);
    for(const [id,name] of ['Soundtrack.flac','Technical-preview-for-Windows-x64-with-a-long-file-name.zip','Setup.exe'].entries()){
      const f={id:String(id),author:'friend',name,size:32*mib,seenAt:time};
      files.entries.set(f.id,f);
      if(id===0)files.downloads.set(f.id,{pos:f.size/2,sample:performance.now(),rate:mib,final:false});
      if(id===1)files.local.add(f.id);
    }
    files.render($('chatMessages'),room);
    const me={id:'a'.repeat(64),name:self},friend={id:'b'.repeat(64),name:person};
    const team={id:'friends',name:'Team',online:true,role:'member',members:[{...me,role:'member'},{...friend,role:'owner'}],
      channels:[{id:'events',name:'Events',type:'text',access:'all'}],owner:friend.id,revision:1,viewVersion:1,fileVersions:{events:1}};
    const list=[{id:'build',name:'Playtest.zip',size:10*gib,done:7*gib,status:'paused',live:true,canResume:true,canCancel:true},
      {id:'notes',name:'Instructions.docx',size:69120,status:'available',canDownload:true},
      {id:'replay',name:'Replay.webm',size:92*mib,status:'offline',live:true,sourceOnline:false}].map((f,i)=>({...f,author:friend.id,time:time+i,caption:''}));
    const data={me,groups:{items:[team]},friends:[]};
    const api={offerSelectedFile:async({group,channel},file,caption)=>commands.push(['publish',group,channel,file.name,caption]),direct:async r=>{
      if(r.op==='group-open')return team;
      if(r.op==='group-history')return {messages:[{id:'note',at:time+1,person:friend.id,name:person,text:'',file:{id:'notes',name:'Instructions.docx'}}]};
      if(r.op==='group-file-list')return list;
      commands.push([r.op,r.file,r.group,r.channel]);
    }};
    const panel=groupPanel({$,api,direct:{active:()=>true,raw:()=>data,sync:async()=>{}},state:{},onError,selectionChanged:()=>{}});
    panel.sync(true);
    window.setStrictMode=checked=>{$('strictProxy').checked=checked;panel.sync(true);};
    window.newGroupOffer=()=>{
      list.push({id:'request',name:'Level.zip',size:2*mib,status:'offered',author:friend.id,canAccept:true,canCancel:true});
      team.fileVersions.events++;panel.sync(true);
    };
    const spoof=fileBadge('map.png.exe');
    if(spoof.dataset.kind!=='app'||spoof.dataset.ext!=='EXE'||fileBadge('x.<test>').childElementCount!==2)throw Error('Incorrect extension rendering');
  },language);
  await page.waitForFunction(()=>document.querySelectorAll('#groupLog .chat-document').length===3);
  assert.deepEqual(await page.evaluate(()=>window.testCommands),[]);
  assert.equal(await page.locator('#cards .chat-document').count(),13);
  assert.equal(await page.locator('#cards .chat-document progress').count(),4);
  const target=page.locator('#dmLog [data-file-op=pause]');
  assert.equal(await page.locator('#dmLog progress').evaluate(e=>e.position),.5);
  assert.equal(await page.locator('#dmLog .link-chat-body.file-name').first().innerText(),'Footage 1440p.mp4');
  assert.equal(await page.locator('#chatMessages .document-progress small').evaluate(async el=>{
    const {transferText}=await import('./transfer-progress.mjs');
    return el.textContent===transferText(16*1024**2,32*1024**2,1024**2)&&el.children.length===5;
  }),true);
  for(const [theme,width,font] of [['classic',null,14],['light',null,14],['paper',227,20],['dusk',185,24],['forest',276,13],['cobalt',288,15],['terracotta',245,16]]){
    const overflow=await page.evaluate(async({theme,width,font})=>{
      document.documentElement.dataset.theme=theme;
      document.documentElement.style.setProperty('--chat-text-size',font+'px');
      document.getElementById('cards').style.gridTemplateColumns=width?'repeat(4,'+width+'px)':'';
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      for(const value of document.querySelectorAll('.document-progress small>span')){
        if(value.getClientRects().length!==1)throw Error('Wrapped value '+value.textContent);
      }
      return [...document.querySelectorAll('#cards .chat-document,#cards .chat-document *')].filter(e=>
        e.clientWidth&&e.scrollWidth>e.clientWidth+1).map(e=>[e.className,e.scrollWidth,e.clientWidth]);
    },{theme,width,font});
    if(process.env.LINK_VISUAL_DIR&&(!width||theme==='dusk')){
      await fs.mkdir(process.env.LINK_VISUAL_DIR,{recursive:true});
      await page.locator('#cards').screenshot({animations:'disabled',path:path.join(process.env.LINK_VISUAL_DIR,'chat-files-'+language+'-'+theme+'.png')});
    }
    assert.deepEqual(overflow,[],language+' '+theme+' '+JSON.stringify(overflow));
    const fail=await page.evaluate(()=>{
      const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
      const luminance=color=>{
        ctx.fillStyle=color;ctx.fillRect(0,0,1,1);
        const [r,g,b]=ctx.getImageData(0,0,1,1).data.slice(0,3).map(Number);
        return [r,g,b].reduce((sum,n,i)=>{
          const value=n/255;
          return sum+[.2126,.7152,.0722][i]*(value<=.04045?value/12.92:((value+.055)/1.055)**2.4);
        },0);
      };
      return [...document.querySelectorAll('#cards :is([data-file-op],.document-state,.file-name,.chat-transfer small)')].flatMap(el=>{
        const ancestry=[];
        for(let node=el;node;node=node.parentElement)ancestry.unshift(node);
        ctx.clearRect(0,0,1,1);
        let background;
        for(const node of ancestry)background=luminance(getComputedStyle(node).backgroundColor);
        const foreground=luminance(getComputedStyle(el).color);
        const contrast=(Math.max(background,foreground)+.05)/(Math.min(background,foreground)+.05);
        return contrast<4.5?[[el.textContent,contrast]]:[];
      });
    });
    assert.deepEqual(fail,[],language+' '+theme+' contrast '+JSON.stringify(fail));
    assert.deepEqual(errors,[]);
  }
  await target.focus();
  await page.evaluate(()=>window.advance());
  assert.equal(await target.evaluate(el=>document.activeElement===el),true);
  assert.equal(await page.locator('#dmLog progress').evaluate(e=>e.position),.625);
  await target.press('Enter');
  await page.locator('#groupLog [data-file-op=resume]').press('Enter');
  await page.locator('#groupLog [data-file-op=download]').click();
  await page.locator('#gameHistory [data-file-op=resume]').press('Shift+F10');
  await page.getByRole('menuitem',{name:language==='ru'?'Продолжить':'Continue',exact:true}).click();
  assert.deepEqual(await page.evaluate(()=>window.testCommands),[
    ['pause','Footage 1440p.mp4'],['group-file-resume','build','friends','events'],
    ['group-file-download','notes','friends','events'],['resume','Map pack.7z']]);
  // Restore the channel composer next to the rendered cards for keyboard and
  // permission checks. The file selection is created in memory by Playwright.
  await page.evaluate(()=>{
    const $=id=>document.getElementById(id);
    $('cards').append($('groupComposer'),$('attachmentDraft'));
    $('cards').style.display='block';
    for(const section of $('cards').querySelectorAll('section'))section.hidden=true;
  });
  const pick=async()=>{
    const chooser=page.waitForEvent('filechooser');
    await page.press('#groupAttach','Enter');
    await (await chooser).setFiles({name:'demo.txt',mimeType:'text/plain',buffer:Buffer.from('test')});
    await page.waitForFunction(()=>document.activeElement.id==='attachmentCaption');
  };
  await page.fill('#groupInput','demo');
  await pick();
  await page.evaluate(()=>window.setStrictMode(true));
  assert.equal(await page.locator('#groupAttach').isDisabled(),true);
  assert.equal(await page.locator('#attachmentDraft').isVisible(),false);
  assert.equal(await page.inputValue('#groupInput'),'demo');
  assert.equal(await page.evaluate(()=>window.testCommands.length),4);
  await page.evaluate(()=>window.setStrictMode(false));
  await pick();
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.activeElement.id==='groupInput');
  assert.equal(await page.inputValue('#groupInput'),'');
  assert.deepEqual(await page.evaluate(()=>window.testCommands.slice(4)),[['publish','friends','events','demo.txt','demo']]);
  await page.evaluate(()=>{
    document.getElementById('cards').append(document.getElementById('groupFiles'));
    window.newGroupOffer();
  });
  const pending=page.locator('#groupFiles [data-file="request"]');
  await pending.waitFor();
  assert.deepEqual(await pending.locator('button').evaluateAll(nodes=>nodes.map(b=>b.dataset.groupFileAction)),['accept','decline']);
  await pending.locator('[data-group-file-action=decline]').press('Enter');
  assert.deepEqual(await page.evaluate(()=>window.testCommands.at(-1)),['group-file-decline','request','friends','events']);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS',language,'chat files in four views, seven themes, progress, keyboard and context actions');
}
(async()=>{
  const browser=await chromium.launch({channel:process.env.LINK_QA_BROWSER||'chrome',headless:true,args:['--disable-gpu']});
  try{for(const lang of ['ru','en'])await exercise(browser,lang);}
  finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
