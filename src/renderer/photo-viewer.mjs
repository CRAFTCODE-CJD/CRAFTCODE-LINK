import {tr,language} from './locale.mjs';

const icons={
  previous:'M15 5l-7 7 7 7',next:'M9 5l7 7-7 7',close:'M6 6l12 12M6 18L18 6',
  plus:'M5 12h14M12 5v14',minus:'M5 12h14',fit:'M3 5h18v14H3zM7 9h10v6H7z',
  fullscreen:'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5',
  restore:'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5',
  copy:'M9 9h11v12H9zM15 5V3H4v12h1',
  save:'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  message:'M4 5h16v12H9l-5 4zM8 9h8m-8 4h5'
};
const make=(tag,style,parent)=>{
  const el=document.createElement(tag);el.className=style;parent.append(el);return el;
};
function icon(button,name,label){
  button.title=button.ariaLabel=tr(label);
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
  const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',icons[name]);
  svg.append(path);button.replaceChildren(svg);
}
function control(parent,name,label,action){
  const b=make('button','photo-'+name,parent);
  b.type='button';b.onclick=action;icon(b,name,label);return b;
}

async function copyFrame(img){
  const width=img.naturalWidth,height=img.naturalHeight;
  if(!width||!height||width*height>16*1024**2)throw Error();
  const c=document.createElement('canvas');c.width=width;c.height=height;
  const context=c.getContext('2d');context.drawImage(img,0,0);
  if(window.craftlink?.copyPhoto){
    const pixels=new Uint8Array(context.getImageData(0,0,width,height).data.buffer);
    // Electron consumes premultiplied BGRA on Windows.
    for(let i=0;i<pixels.length;i+=4){
      const a=pixels[i+3]/255,r=pixels[i];
      pixels[i]=Math.round(pixels[i+2]*a);pixels[i+1]=Math.round(pixels[i+1]*a);pixels[i+2]=Math.round(r*a);
    }
    return window.craftlink.copyPhoto({width,height,pixels});
  }
  const png=await new Promise(resolve=>c.toBlob(resolve));
  await navigator.clipboard.write([new ClipboardItem({'image/png':png})]);
}

// Only registered, locally previewable photos in this one log may be opened.
// The read callback checks file identity and permissions again on every visit.
export function photoViewer(first,registry,close){
  const log=first.closest('article')?.parentElement;
  const photos=()=>log?[...log.querySelectorAll('button.preview-photo')].filter(b=>registry.has(b)):[first];
  const dialog=make('dialog','photo-lightbox',document.body);
  const bar=make('div','photo-tools',dialog),identity=make('div','photo-info',bar);
  const title=make('strong','',identity),stamp=make('small','',identity);
  const tools=make('div','photo-actions',bar);
  const stage=make('div','photo-stage',dialog),notice=make('div','photo-notice',stage);
  const footer=make('div','photo-bottom',dialog),caption=make('div','photo-caption',footer);
  const nav=make('div','photo-nav',footer);
  const prev=control(nav,'previous','Предыдущее фото',()=>move(-1));
  const count=make('span','',nav);count.setAttribute('aria-live','polite');
  const next=control(nav,'next','Следующее фото',()=>move(1));
  notice.setAttribute('role','status');
  let trigger=first,url,img,z=1,x=0,y=0,drag,fit=true,revision=0,ownsFullscreen=false,timeout;
  const clamp=(v,b)=>Math.max(-b,Math.min(v,b));
  function paint(){
    if(!img?.naturalWidth)return;
    const w=stage.clientWidth,h=stage.clientHeight;
    if(fit){z=Math.min(1,w/img.naturalWidth,h/img.naturalHeight);x=y=0;}
    x=clamp(x,Math.max(0,(img.naturalWidth*z-w)/2));
    y=clamp(y,Math.max(0,(img.naturalHeight*z-h)/2));
    img.style.transform='translate('+x+'px,'+y+'px) scale('+z+')';
    scale.textContent=Math.round(z*100)+'%';
  }
  function zoom(next,e){
    if(!img?.naturalWidth)return;
    const r=stage.getBoundingClientRect(),ratio=Math.max(.005,Math.min(12,next))/z;
    x=x*ratio+(e?e.clientX-r.left-r.width/2:0)*(1-ratio);
    y=y*ratio+(e?e.clientY-r.top-r.height/2:0)*(1-ratio);
    fit=false;z*=ratio;paint();
  }
  function reset(){fit=true;paint();}
  function move(step){
    const list=photos(),i=list.indexOf(trigger);
    if(i>=0&&list[i+step])void show(list[i+step]);
  }
  function release(){
    revision++;clearTimeout(timeout);drag=null;
    trigger.setAttribute('aria-expanded','false');
    if(img){img.onload=img.onerror=null;img.removeAttribute('src');img.remove();img=null;}
    if(url){URL.revokeObjectURL(url);url=null;}
  }
  function reconcile(){
    const list=photos(),i=list.indexOf(trigger);
    if(!trigger.isConnected||i<0){close();return;}
    count.textContent=(i+1)+' / '+list.length;
    prev.disabled=i===0;next.disabled=i===list.length-1;
    nav.hidden=list.length===1;
  }
  function say(message){
    clearTimeout(timeout);notice.textContent=tr(message);
    timeout=setTimeout(()=>{notice.textContent='';},2200);
  }
  async function show(button){
    release();trigger=button;trigger.setAttribute('aria-expanded','true');
    const key=revision,{meta,read}=registry.get(trigger);
    const card=trigger.closest('article'),time=card?.querySelector('time');
    const author=card?.querySelector('.chat-author,.file-author')?.textContent||meta.photoAuthor;
    title.textContent=author||meta.name;title.title=title.textContent;
    stamp.textContent=[author?meta.name:'',time?.title||time?.textContent].filter(Boolean).join(' · ');
    stamp.title=stamp.textContent;
    dialog.setAttribute('aria-label',meta.name);
    const body=card?.querySelector('.chat-body,.attachment-caption');
    caption.textContent=!body?.hidden&&body?.textContent!==meta.name?body?.textContent||'':'';
    caption.hidden=!caption.textContent;caption.scrollTop=0;
    reconcile();scale.textContent='—';notice.textContent=language==='ru'?'Загрузка…':'Loading…';
    for(const b of imageControls)b.disabled=true;
    try{
      const data=await read();
      if(key!==revision)return;
      if(!trigger.isConnected)return close();
      if(!data.type.startsWith('image/'))throw Error();
      url=URL.createObjectURL(new Blob([data.bytes],{type:data.type}));
      img=new Image();img.draggable=false;img.alt=meta.name;
      img.onload=()=>{
        if(key!==revision)return;
        if(!trigger.isConnected)return close();
        notice.textContent='';for(const b of imageControls)b.disabled=false;
        stage.prepend(img);reset();
      };
      img.onerror=()=>{if(key===revision)failed();};
      img.ondblclick=e=>{if(fit)zoom(1,e);else reset();};
      img.onpointerdown=e=>{if(!e.button){drag=[e.clientX-x,e.clientY-y];img.setPointerCapture(e.pointerId);}};
      img.onpointermove=e=>{if(drag){x=e.clientX-drag[0];y=e.clientY-drag[1];paint();}};
      img.onlostpointercapture=()=>{drag=null;};
      img.src=url;
    }catch{if(key===revision)failed();}
  }
  function failed(){
    notice.textContent=tr('Не удалось открыть фото.')+' ';
    const retry=make('button','',notice);retry.textContent=tr('Повторить попытку');
    retry.onclick=()=>void show(trigger);
  }
  const minus=control(tools,'minus','Уменьшить',()=>zoom(z/1.25));
  const scale=make('output','',tools);
  const plus=control(tools,'plus','Увеличить',()=>zoom(z*1.25));
  const fitButton=control(tools,'fit','Вписать целиком',reset);
  const save=control(tools,'save','Сохранить как',()=>{
    const a=document.createElement('a');a.href=url;a.download=img.alt;a.click();
  });
  const copy=control(tools,'copy','Копировать фото',async()=>{
    const key=revision;
    try{await copyFrame(img);if(key===revision)say('Скопировано');}
    catch{if(key===revision)say('Не удалось скопировать фото.');}
  });
  const imageControls=[minus,plus,fitButton,save,copy];
  control(tools,'message','К сообщению',()=>{close();trigger.scrollIntoView({block:'center'});});
  const full=control(tools,'fullscreen','На весь экран',async()=>{
    try{
      if(ownsFullscreen&&document.fullscreenElement){await document.exitFullscreen();return;}
      if(document.fullscreenElement)return;
      await document.documentElement.requestFullscreen();
      ownsFullscreen=true;
      if(!dialog.open&&document.fullscreenElement===document.documentElement)await document.exitFullscreen();
      else fullscreenChanged();
    }catch{say(language==='ru'?'Полноэкранный режим недоступен':'Full screen unavailable');}
  });
  full.hidden=!document.fullscreenEnabled||!!document.fullscreenElement;
  function fullscreenChanged(){
    if(document.fullscreenElement!==document.documentElement)ownsFullscreen=false;
    icon(full,ownsFullscreen?'restore':'fullscreen',ownsFullscreen?'Выйти из полноэкранного режима':'На весь экран');
  }
  document.addEventListener('fullscreenchange',fullscreenChanged);
  control(tools,'close','Закрыть просмотр',close).autofocus=true;
  stage.onwheel=e=>{e.preventDefault();zoom(z*(e.deltaY<0?1.2:1/1.2),e);};
  stage.onclick=e=>{if(e.target===stage)close();};
  dialog.oncancel=e=>{e.preventDefault();close();};
  dialog.onkeydown=e=>{
    e.stopPropagation();
    if(e.ctrlKey||e.metaKey){
      if(e.code==='KeyS'){e.preventDefault();save.click();}
      if(e.code==='KeyC'&&!window.getSelection()?.toString()){e.preventDefault();copy.click();}
      return;
    }
    if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();move(e.key==='ArrowLeft'?-1:1);}
    if(e.key==='+'||e.key==='=')zoom(z*1.25);
    if(e.key==='-')zoom(z/1.25);
    if(e.key==='0')reset();
    if(e.key==='1')zoom(1);
    if(e.code==='KeyF'&&!e.repeat&&!full.hidden)full.click();
  };
  dialog.showModal();
  const observer=new ResizeObserver(paint);observer.observe(stage);void show(first);
  return {reconcile,dispose(){
    release();observer.disconnect();document.removeEventListener('fullscreenchange',fullscreenChanged);
    if(ownsFullscreen&&document.fullscreenElement===document.documentElement)document.exitFullscreen().catch(()=>{});
    dialog.close();dialog.remove();trigger.focus({preventScroll:true});
  }};
}
