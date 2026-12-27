import {ChatPlayer,attachmentKind} from './chat-player.mjs';
import {fileSize,transferMeter} from './transfer-progress.mjs';
import {tr} from './locale.mjs';

function label(tag,style,value){
  const el=document.createElement(tag);el.className=style;el.textContent=value;return el;
}

// A visual hint based on the last extension only. It never grants permission
// to preview a file or determines its media type.
const formats=[
  ['archive',/^(zip|rar|7z|tar|gz|bz2|xz|zst|iso|pak|tgz)$/,'M10 3h2v3h-2zm2 3h2v3h-2zm-2 3h2v3h-2zm0 6h4l1 5H9z'],
  ['app',/^(exe|msi|msix|apk|aab|appimage|dmg|bat|cmd|ps1|dll)$/,'M4 5h16v14H4zM4 9h16M8 13l2 2-2 2m5 0h3'],
  ['image',/^(png|jpe?g|gif|webp|avif|bmp|heic|tiff?|svg|psd|ico)$/,'M3 5h18v14H3zM3 17l5-5 3 3 4-5 6 7M8 9h.1'],
  ['audio',/^(mp3|wav|flac|ogg|aac|opus|m4a|weba|oga|wma|mid)$/,'M9 17V6l10-2v11M9 17a3 2.5 0 1 1-6 0 3 2.5 0 1 1 6 0m10-2a3 2.5 0 1 1-6 0 3 2.5 0 1 1 6 0'],
  ['video',/^(mp4|mov|avi|mkv|webm|m4v|wmv|mpg|mpeg)$/,'M4 6h16v13H4zM10 10l5 2.5-5 2.5z'],
  ['table',/^(xls|xlsx|csv|ods|tsv)$/,'M4 5h16v14H4zM4 10h16M4 15h16M10 10v9'],
  ['pdf',/^pdf$/,'M5 18C17 8 12 0 11 5c-1 6 6 14 8 11 2-4-16-2-15 2 0 1 1 1 3-1'],
  ['code',/^(json|xml|js|ts|jsx|tsx|css|html|py|cpp|cs|rs|go|lua|sql|ya?ml)$/,'M8 8l-5 4 5 4M16 8l5 4-5 4M14 5l-4 14'],
  ['text',/^(docx?|odt|md|txt|rtf|log|pptx?|odp)$/,'M5 7h14M5 12h14M5 17h8']
];
function glyph(d,viewBox='0 0 24 24'){
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox',viewBox);svg.setAttribute('aria-hidden','true');
  const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',d);svg.append(path);
  return svg;
}
export function fileBadge(name){
  const ext=/\.([a-z0-9]{1,10})$/i.exec(String(name))?.[1].toLowerCase()||'';
  const [kind,,symbol]=formats.find(([,pattern])=>pattern.test(ext))||['file',null,'M6 7h12M6 12h12M6 17h6'];
  const badge=label('span','chat-file-badge','');
  badge.setAttribute('aria-hidden','true');badge.dataset.kind=kind;
  if(ext&&ext.length<=5)badge.dataset.ext=ext.toUpperCase();
  const paper=glyph('M9 1h18l13 13v23a6 6 0 0 1-6 6H9a6 6 0 0 1-6-6V7a6 6 0 0 1 6-6Z','0 0 44 44');
  const fold=document.createElementNS(paper.namespaceURI,'path');
  fold.setAttribute('d','M27 1v8a5 5 0 0 0 5 5h8Z');paper.append(fold);
  badge.append(paper,glyph(symbol));return badge;
}

const operationIcons={
  download:'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  reveal:'M3 8V5h6l2 3h9v3M3 8v11h16l3-8H6l-3 8',
  pause:'M8 5v14M16 5v14',resume:'M7 4v16l12-8z',
  cancel:'M6 6l12 12M6 18 18 6',withdraw:'M13 6l1-1a4 4 0 0 1 6 6l-3 3m-6 4-1 1a4 4 0 1 1-6-6l3-3M4 4l16 16',
  accept:'M4 12l5 5L20 6',preview:'M2 12Q12 -3 22 12 12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0'
};

// Transports own eligibility and event handlers. Move their actual controls
// into the common view so keyboard, context menu and disabled states agree.
export function fileCard({name,size,state,status,title,note,actions,meter}){
  const box=label('div','chat-document',''),head=label('div','chat-document-head','');
  box.dataset.state=state||'';
  const filename=title||label('strong','',name);
  filename.classList.add('file-name');filename.title=filename.title||name;filename.dir='auto';
  const detail=label('div','file-details','');
  if(Number.isSafeInteger(size)&&size>=0)detail.append(label('small','document-size',fileSize(size)));
  if(status)detail.append(label('small','document-state',status));
  head.append(fileBadge(name),filename,detail);box.append(head);
  if(note)box.append(label('small','document-note',note));
  if(meter){meter.classList.add('document-progress');box.append(meter);}
  for(const button of [...actions.children]){
    let op=button.dataset.action;
    if(op==='pause'&&state==='paused')op='resume';
    if(op==='decline')op='cancel';
    if(!operationIcons[op])continue;
    button.classList.remove('button-secondary');
    button.dataset.fileOp=op;button.prepend(glyph(operationIcons[op]));
    if(op==='withdraw')actions.append(button);
  }
  if(actions.childElementCount)box.append(actions);
  return box;
}
export function downloadCleanupOption(id,all=false){
  const option=document.createElement('label'),checkbox=document.createElement('input');
  option.className='chat-clear-downloads';checkbox.type='checkbox';checkbox.id=id;
  option.append(checkbox,tr(all?'Также удалить файлы, скачанные в этих чатах':'Также удалить файлы, скачанные в этом чате'));
  return {option,checkbox};
}

// The same actions drive direct, room and Game LAN attachments. Each
// transport supplies the capabilities of this exact offer and its own handlers.
export function attachmentCommands(a,own,{withdraw='Отозвать доступ',revealOriginal=false,canResume=true}={}){
  const commands=[];
  if(own&&a.state!=='withdrawn')commands.push(['withdraw',withdraw]);
  if(!own){
    if(['offered','failed','disk-full'].includes(a.state))commands.push(['download',a.state==='offered'?'Скачать':'Повторить попытку']);
    if(a.state==='reconnecting'&&a.resumeAvailable)commands.push(['download','Продолжить сейчас']);
    if(a.state==='receiving'&&a.canPause)commands.push(['pause','Пауза']);
    if(a.state==='paused'&&canResume)commands.push(['resume','Продолжить']);
    if(['receiving','paused','reconnecting','preparing'].includes(a.state))commands.push(['cancel','Отмена']);
  }
  if(a.state==='saved'||own&&revealOriginal&&a.state!=='withdrawn')commands.push(['reveal','Показать в папке']);
  return commands;
}

export function chatAttachments({scope,refresh,onError}){
  const player=new ChatPlayer();
  function decorateFile(card,m){
    const a=m.attachment;if(!a)return;
    const active=scope(),info=document.createElement('div'),actions=document.createElement('div');
    info.className='chat-file';actions.className='chat-file-actions';
    const status=a.state==='saved'?tr('Сохранено'):a.state==='withdrawn'?tr('Доступ отозван'):
      a.state==='offline'?tr('Устройство отправителя не в сети'):a.state==='failed'?tr('Не удалось скачать файл.'):
      a.state==='sending'?tr('Отправка'):a.state==='receiving'?tr('Скачивание'):
      a.state==='paused'?tr('Пауза'):
      a.state==='reconnecting'?tr('Ожидает возобновления загрузки'):
      a.state==='preparing'?tr('Проверка сохранённой части'):
      a.state==='disk-full'?tr('Недостаточно места в папке загрузок.'):'';
    const note=a.state==='update-required'?tr('Другу нужно обновить LINK. Чтобы доставить следующие сообщения раньше, отзовите файл.'):
      a.originalRequired&&a.state!=='withdrawn'?tr('Оставьте исходный файл на месте до скачивания.'):'';
    const meter=['sending','receiving','reconnecting','preparing','paused'].includes(a.state)?label('div','chat-file-progress',''):null;
    function button(title,action,onClick){
      const b=label('button','',tr(title));b.type='button';b.dataset.action=action;
      b.onclick=async()=>{
        if(!active.current())return;
        b.disabled=true;
        try{
          if(onClick)await onClick(b);else await active.doFile(action,{messageId:m.id});
          if(active.current())await refresh();
        }catch(error){onError(error);}finally{b.disabled=false;}
      };if(card.classList.contains('local-media')&&['withdraw','reveal'].includes(action))b.classList.add('media-menu-action');
      actions.append(b);return b;
    }
    const previewable=attachmentKind(a);
    const body=card.querySelector('.link-chat-body');
    card.dataset.attachmentKind=previewable;
    if((m.own && a.state!=='withdrawn' || a.state==='saved') && previewable){
      const title=a.clip==='voice'?'Прослушать':a.clip==='circle'?'Смотреть кружок':previewable==='photo'?'Показать фото':'Просмотреть';
      if(['voice','circle','photo'].includes(previewable)){
        card.classList.add('local-media');
        if(a.clip||a.name===m.text)body.hidden=true;
      }
      const read=()=>active.doFile('preview',{messageId:m.id});
      const meta={...a,id:m.id,own:m.own,photoAuthor:m.own?tr('Вы'):m.author||active.name};
      const played=async()=>{if(active.current()){await active.doFile('played',{messageId:m.id});if(active.current())await refresh();}};
      const trigger=button(title,'preview',button=>player.toggle(info,button,m.id,meta,read,onError,played));
      player.styleTrigger(trigger,meta,read);
    }
    for(const [action,title] of attachmentCommands(a,m.own)){
      const trigger=button(title,action);
      if(action==='download'&&a.state!=='reconnecting'&&a.clip)player.styleTrigger(trigger,a);
    }
    body.after(info);
    if(a.clip||card.classList.contains('local-media')){
      if(meter)info.append(meter);
      const line=label('small',card.classList.contains('local-media')?'media-file-info':'',[fileSize(a.size),status,note].filter(Boolean).join(' · '));
      line.title=a.name;info.append(line,actions);
    }else{
      const title=a.name===m.text?body:null;
      info.append(fileCard({name:a.name,size:a.size,state:a.state,status,title,note,actions,meter}));
    }
  }
  function updateRow(card,m){
    const meter=card.querySelector('.chat-file-progress'),a=m.attachment;
    if(meter){
      if(a.state==='preparing')transferMeter(meter,a.verified,a.verifyTotal,0,tr('Проверка сохранённой части')+' · '+a.name);
      else transferMeter(meter,a.pos,a.size,a.bytesPerSecond,a.name);
    }
    if(a?.played)player.markPlayed(m.id,card);
  }
  return {decorate:decorateFile,updateRow,reconcile:()=>player.reconcile(),close:()=>player.close(),clear:()=>player.clear()};
}
