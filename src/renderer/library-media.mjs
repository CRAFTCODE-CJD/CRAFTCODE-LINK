import {t,el,button,modal,art,guarded} from './library-ui.mjs';
import {fileSize} from './transfer-progress.mjs';

const videoLabel=t('Трейлер','Trailer');
const imageLabel=i=>i===0?t('Обложка','Cover'):i===1?t('Фон','Background'):t('Скриншот','Screenshot')+' '+(i-1);
const videoError=t('Видео не воспроизводится. Попробуйте WebM с VP8 или VP9 либо совместимый MP4.','Cannot play the video. Try WebM with VP8 or VP9, or a compatible MP4.');
const limit=64*1024**2;

function player(parent,blob,onError){
  const media=el(parent,'video','lib-film');
  const url=URL.createObjectURL(blob);
  media.controls=true;media.preload='metadata';media.playsInline=true;
  media.volume=.45;media.onerror=onError;media.src=url;
  media.setAttribute('aria-label',videoLabel);
  return {media,release(){
    media.onerror=null;media.pause();media.removeAttribute('src');media.load();
    media.remove();URL.revokeObjectURL(url);
  }};
}

export function viewer({host,request},game,first){
  const ui=modal(host,game.title);
  ui.dialog.classList.add('lib-cinema');
  const video=game.trailer;
  let index=first,clip,operation,generation=0;
  const count=game.art.length+(video?1:0);
  const prev=button(ui.footer,'‹',()=>show(index-1),'','prev-media');
  prev.ariaLabel=t('Предыдущий кадр','Previous item');
  const caption=el(ui.footer,'span');
  caption.setAttribute('aria-live','polite');
  const next=button(ui.footer,'›',()=>show(index+1),'','next-media');
  next.ariaLabel=t('Следующий кадр','Next item');
  next.hidden=prev.hidden=count<2;
  const stop=()=>{
    generation++;clip?.release();clip=null;
    if(operation)request('cancel-video',{operation,key:game.key}).catch(()=>{});
    operation=null;
  };
  async function show(i,play=false){
    stop();
    const id=generation;
    index=(i+count)%count;
    const film=index===game.art.length;
    ui.error.textContent='';ui.body.replaceChildren();
    caption.textContent=(film?videoLabel:imageLabel(index))+'  ·  '+(index+1)+' / '+count;
    if(!film){
      const image=el(ui.body,'img');image.alt=caption.textContent;image.src=game.art[index];return;
    }
    const stage=el(ui.body,'div','lib-buffer');
    if(!play){
      const start=button(stage,t('Смотреть трейлер','Watch trailer')+' · '+fileSize(video.size),()=>show(index,true),'primary');
      start.focus();return;
    }
    const text=el(stage,'span','',t('Трейлер · загрузка','Trailer · loading'));
    const bar=el(stage,'progress');bar.max=video.size;bar.value=0;bar.ariaLabel=videoLabel;
    operation=crypto.randomUUID();
    const active=()=>ui.dialog.open&&generation===id;
    try{
      const parts=[];
      for(let index=0;index<video.count;index++){
        const part=await request('video-block',{operation,key:game.key,revision:game.revision,index});
        if(!active())return;
        parts.push(part);bar.value+=part.byteLength;
        text.textContent=fileSize(bar.value)+' / '+fileSize(video.size);
      }
      operation=null;stage.remove();
      clip=player(ui.body,new Blob(parts,{type:video.mime}),()=>{ui.error.textContent=videoError;});
      // Only a deliberate selection starts playback. Browsers can still require Play.
      clip.media.play().catch(()=>{});
    }catch{
      if(!active())return;
      operation=null;stage.replaceChildren();
      ui.error.textContent=t('Не удалось получить видео. Проверьте связь с автором и доступ к игре.','Could not load this video. Check your connection to the publisher and access to the game.');
      button(stage,t('Повторить','Retry'),()=>show(index,true),'primary').focus();
    }
  }
  ui.dialog.addEventListener('keydown',e=>{
    if(e.target.matches('video'))return;
    if(['ArrowRight','ArrowLeft'].includes(e.key)&&count>1){
      e.preventDefault();show(index+(e.key==='ArrowRight'?1:-1));
    }
  });
  ui.dialog.addEventListener('close',stop,{once:true});
  show(first,true);
}

export function gameGallery(parent,context,game){
  if(!game.trailer&&!game.art?.length)return;
  const rail=el(parent,'div','lib-reel');
  if(game.trailer){
    const clip=button(rail,'',()=>viewer(context,game,game.art.length),'lib-play-film','film');
    art(clip,game,true);
    el(clip,'strong','',videoLabel+' · '+fileSize(game.trailer.size));
    if(!game.online&&!game.own){
      clip.disabled=true;el(clip,'span','',t('Автор не в сети','Publisher offline'));
    }
  }
  game.art.forEach((src,i)=>{
    const b=button(rail,'',()=>viewer(context,game,i),'lib-shot','screenshot'+i);
    const thumb=el(b,'img');thumb.src=src;thumb.alt=imageLabel(i);b.title=thumb.alt;
  });
}

export function mediaEditor(parent,ui,request,prior,images,name,version){
  const panel=el(parent,'div','lib-studio');
  const hero=el(panel,'div','lib-art-preview');
  const content=el(panel,'div','lib-assets');
  const heading=el(content,'strong');
  const actions=el(content,'div','lib-line');
  const add=button(actions,t('Добавить изображение','Add image'),()=>guarded(ui,async()=>{
    const src=await request('art');
    if(!src)return;
    if(images.includes(src)){ui.error.textContent=t('Это изображение уже добавлено.','This image has already been added.');return;}
    if(images.length<10)images.push(src);
    paint();
  }));
  const choose=button(actions,'',()=>input.click());
  const input=el(actions,'input');input.type='file';input.accept='video/webm,video/mp4,.mp4,.webm';input.hidden=true;
  el(content,'small','',t('Первое фото — обложка, второе — фон. JPG, PNG или WebP до 16 МиБ. Один ролик MP4 или WebM до 64 МиБ.','Cover first, background second. JPG, PNG or WebP up to 16 MiB. One MP4 or WebM up to 64 MiB.'));
  const shots=el(parent,'div','lib-edit-shots'),preview=el(parent,'div','lib-video-draft');
  const film=el(preview,'div'),summary=el(preview,'div','lib-editor');
  let file,clip;
  const current=()=>file===undefined?prior?.trailer:file;
  function paintVideo(){
    clip?.release();clip=null;summary.replaceChildren();
    const video=current();preview.hidden=!video;
    choose.textContent=video?t('Заменить видео','Replace video'):t('Добавить видео','Add video');
    if(!video)return;
    if(file)clip=player(film,file,()=>{ui.error.textContent=videoError;});
    else button(summary,t('Смотреть трейлер','Watch trailer'),()=>viewer({host:ui.dialog.parentElement,request},prior,prior.art.length));
    el(summary,'strong','',videoLabel+' · '+fileSize(video.size));
    el(summary,'small','',t('Друзья загрузят видео только при просмотре. Проверьте, что в кадре и звуке нет личных данных.','Friends only download the video when viewing it. Check the audio and personal information before publishing.'));
    button(summary,t('Убрать видео','Remove video'),()=>{file=null;paintVideo();choose.focus();},'quiet');
  }
  input.onchange=()=>{
    const candidate=input.files[0];input.value='';if(!candidate)return;
    guarded(ui,async()=>{
      if(candidate.size<12||candidate.size>limit)throw Error(t('Выберите непустое видео до 64 МиБ.','Choose a non-empty video up to 64 MiB.'));
      const probe=document.createElement('video'),url=URL.createObjectURL(candidate);
      try{
        await new Promise((resolve,reject)=>{
          const timer=setTimeout(()=>reject(Error(videoError)),10000);
          probe.onloadeddata=()=>{clearTimeout(timer);probe.videoWidth?resolve():reject(Error(videoError));};
          probe.onerror=()=>{clearTimeout(timer);reject(Error(videoError));};
          probe.muted=true;probe.preload='auto';probe.src=url;
        });
      }finally{probe.removeAttribute('src');probe.load();URL.revokeObjectURL(url);}
      if(ui.dialog.open){file=candidate;paintVideo();}
    });
  };
  function title(){
    hero.querySelector('strong').textContent=name.value.trim()||t('Название игры','Game title');
    hero.querySelector('small').textContent=version.value.trim()||t('Предпросмотр','Preview');
  }
  function paint(){
    heading.textContent=t('Оформление','Artwork')+' · '+images.length+' / 10';
    hero.replaceChildren();art(hero,{art:images,title:name.value});el(hero,'small');el(hero,'strong');title();
    add.hidden=images.length>=10;shots.replaceChildren();
    images.forEach((src,i)=>{
      const item=el(shots,'div','lib-shot');
      const set=button(item,'',()=>{
        if(i){images.unshift(...images.splice(i,1));paint();shots.querySelector('button').focus();}
        else viewer({host:ui.dialog.parentElement,request},{title:name.value||imageLabel(0),art:images},0);
      },'','cover'+i);
      const thumb=el(set,'img');thumb.src=src;thumb.alt=imageLabel(i);
      set.title=set.ariaLabel=i?t('Сделать обложкой','Make cover')+' · '+thumb.alt:thumb.alt;
      el(set,'small','',thumb.alt);
      const remove=button(item,'×',()=>{images.splice(i,1);paint();add.focus();},'lib-close');
      remove.ariaLabel=t('Убрать','Remove')+' · '+thumb.alt;
    });
  }
  for(const field of [name,version])field.addEventListener('input',title);
  ui.dialog.addEventListener('close',()=>clip?.release(),{once:true});
  paint();paintVideo();
  return {pause:()=>clip?.media.pause(),current,bytes:async()=>file?new Uint8Array(await file.arrayBuffer()):file};
}
