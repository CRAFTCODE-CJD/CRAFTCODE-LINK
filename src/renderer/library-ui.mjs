import {panorama} from './library-art.mjs';
import {language} from './locale.mjs';
import {fileSize,transferText} from './transfer-progress.mjs';

export const t=(ru,en)=>language==='en'?en:ru;
export function el(parent,tag,style,text){
  const n=document.createElement(tag);if(style)n.className=style;
  if(text!=null)n.textContent=text;parent?.append(n);return n;
}
export function button(parent,label,fn,style='',id=''){
  const b=el(parent,'button','lib-btn '+style,label);b.type='button';b.onclick=fn;
  b.dataset.control=id||label;return b;
}
export function field(parent,label,key,value='',type='text',limit=100){
  const row=el(parent,'label','lib-field');el(row,'span','',label);
  const control=el(row,type==='textarea'||type==='select'?type:'input');
  if(control.tagName==='INPUT')control.type=type;
  if(type==='text'||type==='textarea')control.maxLength=limit;
  control.name=key;control.value=value;return control;
}
export function check(parent,label,value,id){
  const row=el(parent,'label','lib-check'),c=el(row,'input');c.type='checkbox';c.checked=!!value;
  c.value=id||'';el(row,'span','',label);return c;
}
export function describeError(e){
  const error=String(e?.message||e).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'');
  const codes={
    LIBRARY_VERSION_CHANGED:t('Установленная версия изменилась. Закройте это окно и проверьте версию перед запуском.','The installed version changed. Close this dialog and check the version before launching.'),
    LIBRARY_PATH_TOO_LONG:t('Слишком длинный путь. Выберите папку библиотеки ближе к корню диска и перенесите игру.','Path too long. Choose a library closer to the drive root and move the game there.'),
    LIBRARY_INVALID_BUILD:t('Проверьте сборку, права доступа и выбранную папку.','Check the build, permissions and selected folder.'),
    LIBRARY_BUSY:t('Игра или файлы сейчас используются. Закройте игру и повторите попытку.','The game or its files are in use. Close the game and retry.'),
    LIBRARY_DISK_FULL:t('Недостаточно места. Выберите другой диск или освободите место.','Not enough space. Choose another drive or free up space.'),
    LIBRARY_TARGET_NOT_EMPTY:t('Выберите другую папку. В этой уже есть файлы игры.','Choose another folder. This one already contains game files.')
  };
  return Object.hasOwn(codes,error)?codes[error]:error;
}
export const channel=g=>g.channel==='release'?t('Релиз','Release'):t('Плейтест','Playtest');
export const when=ms=>new Date(ms).toLocaleDateString(language,{dateStyle:'medium'});
export const status=g=>{
  const tr=g.transfer;
  if(tr)return ({
    waiting:t('Ожидание источника','Waiting for source'),paused:t('Приостановлено','Paused'),
    download:t('Загрузка','Downloading'),install:t('Установка','Installing'),failed:t('Ошибка','Failed'),
    verify:t('Проверка','Verifying'),move:t('Перенос','Moving')
  })[tr.status]||t('Подготовка','Preparing');
  if(g.running)return t('Запущена','Running');
  if(g.revoked)return t('Доступ отозван','Access revoked');
  if(g.update)return t('Есть обновление','Update available');
  if(g.installed)return t('Установлена','Installed');
  return g.own?t('Опубликована','Published'):g.online?t('Доступна','Available'):t('Источник не в сети','Source offline');
};
export function meter(parent,g){
  const tr=g.transfer,box=el(parent,'div','lib-progress');
  if(!tr)return;
  const progress=el(box,'progress');progress.setAttribute('aria-label',g.title);
  if(tr.total>0){progress.max=tr.total;progress.value=tr.done||0;}
  el(box,'small','',[status(g),tr.total?transferText(tr.done,tr.total,tr.rate):'',tr.error&&describeError(tr.error)].filter(Boolean).join(' · '));
}
export function art(parent,game,wide=false){
  const wrap=el(parent,'div','lib-art'),image=game.art?.[wide&&game.art[1]?1:0];
  wrap.setAttribute('aria-hidden','true');
  const img=el(wrap,'img');img.alt='';img.decoding='async';img.loading=wide?'eager':'lazy';
  if(image&&/^data:image\/(png|jpeg|webp|avif);base64,/i.test(image)){
    img.src=image;return;
  }
  let seed=0;for(const c of game.gameId||game.title||'LINK')seed=(seed*31+c.codePointAt(0))>>>0;
  img.src=panorama(seed%5);
}
export function storagePicker(parent,roots,value,request,onChange=()=>{}){
  const row=el(parent,'div','lib-line');
  const select=field(row,t('Папка библиотеки','Library folder'),'rootId','','select');
  const fill=selected=>{
    select.replaceChildren();
    for(const root of roots)select.add(new Option(root.path+(Number.isFinite(root.free)?' · '+fileSize(root.free)+' '+t('свободно','free'):''),root.id));
    if(roots.some(r=>r.id===selected))select.value=selected;
    select.disabled=!roots.length;
  };
  fill(value);select.onchange=onChange;
  const add=button(row,t('Выбрать папку','Choose folder'),async()=>{
    add.disabled=true;
    try{
      const root=await request('add-root');
      if(!root||!parent.isConnected)return;
      if(!roots.some(r=>r.id===root.id))roots.push(root);
      fill(root.id);onChange();
    }catch(error){row.closest('dialog').querySelector('.lib-error').textContent=describeError(error);}
    finally{add.disabled=false;}
  });
  return {select,add};
}
export function modal(host,title){
  const dialog=el(host,'dialog','library-modal');
  dialog.setAttribute('aria-label',title);
  const header=el(dialog,'header','lib-line');el(header,'h2','',title);
  const close=button(header,'×',()=>dialog.close(),'lib-close');
  close.title=close.ariaLabel=t('Закрыть','Close');
  const body=el(dialog,'div','lib-dialog-body'),error=el(dialog,'p','lib-error'),footer=el(dialog,'footer','lib-line');
  error.setAttribute('role','alert');
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  dialog.showModal();
  return {dialog,body,error,footer,close};
}
export function guarded(ui,run){
  if(ui.busy)return;
  ui.busy=true;ui.error.textContent='';
  const buttons=[...ui.dialog.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled)')];
  for(const b of buttons)b.disabled=true;
  const cancel=e=>e.preventDefault();
  ui.dialog.addEventListener('cancel',cancel);ui.dialog.setAttribute('aria-busy','true');
  const msg=el(ui.footer,'span','lib-wait',t('Подождите…','Working…'));
  return Promise.resolve().then(run).catch(e=>{ui.error.textContent=describeError(e);}).finally(()=>{
    msg.remove();ui.busy=false;ui.dialog.removeAttribute('aria-busy');
    ui.dialog.removeEventListener('cancel',cancel);for(const b of buttons)b.disabled=false;
  });
}
export function confirm(host,title,text,action,run,danger=false){
  const ui=modal(host,title);
  if(typeof text==='function')text(ui.body);
  else el(ui.body,'p','lib-confirm-text',text);
  const cancel=button(ui.footer,t('Отмена','Cancel'),()=>ui.dialog.close());
  button(ui.footer,action,()=>guarded(ui,async()=>{await run();ui.dialog.close();}),danger?'danger':'primary','confirm');
  cancel.focus();
  return ui;
}

// Keep untrusted names separate from the explanation and action controls.
export function confirmLaunch(host,game,run,entry='',together=false){
  const testing=!!entry;
  const title=testing?t('Запустить тестовую копию?','Launch test copy?'):t('Запустить игру?','Launch game?');
  const ui=confirm(host,title,body=>{
    const card=el(body,'section','lib-launch-card');
    if(!testing)art(card,game);
    const meta=el(card,'div','lib-launch-info');
    const row=(label,value)=>{
      const line=el(meta,'div','lib-launch-row');
      el(line,'span','',label);
      el(line,'bdi','',value);
    };
    if(testing)row(t('Файл','File'),entry);
    else{
      el(meta,'bdi','lib-launch-title',game.title);
      row(t('Версия','Version'),game.installedVersion);
      row(t('Автор','Publisher'),game.author||t('Неизвестен','Unknown'));
    }
    if(together)el(body,'p','lib-launch-note',t(
      'Игра откроется на этом ПК. В комнате выберите окно для показа. Файлы игры останутся у вас.',
      'The game opens on this PC. Choose its window in the room. Game files stay with you.'));
    el(body,'p','lib-launch-note',t(
      'Игра сможет читать и изменять файлы, доступные вам на этом компьютере. Запускайте её, только если доверяете источнику.',
      'This game can read and change files you have access to on this PC. Only launch it if you trust the source.'));
  },t('Запустить','Launch'),run);
  ui.dialog.classList.add('lib-launch');
  ui.body.id='libraryLaunchInfo';
  ui.dialog.setAttribute('aria-describedby',ui.body.id);
  return ui;
}
