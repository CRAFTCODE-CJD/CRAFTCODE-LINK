import {fileSize} from './transfer-progress.mjs';
import {tr} from './locale.mjs';

let openDraft;
function attachmentError(error){
  const message=String(error?.message||error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'');
  if(message.includes('CLIPBOARD_FILE_TOO_LARGE'))return tr('Из буфера можно вставить до 8 МиБ. Перетащите исходный файл из папки.');
  if(/\bENOENT\b/.test(message))return tr('Файл не найден. Верните его на место или уберите из списка.');
  if(/\b(?:EACCES|EPERM|EBUSY)\b/.test(message))return tr('Нет доступа к файлу. Закройте его в других программах и проверьте разрешения.');
  if(/\bENOSPC\b/.test(message))return tr('Недостаточно места');
  if(!message||message.length>300||/(?:[A-Za-z]:[\\/]|\\\\|file:\/\/|\bE[A-Z]{2,}\b)/.test(message))return tr('Не удалось отправить вложение.');
  return message;
}
function attachmentDialog(){
  const dialog=document.getElementById('attachmentDraft'),list=document.getElementById('attachmentDraftItems');
  const summary=document.getElementById('attachmentDraftSummary');
  const caption=document.getElementById('attachmentCaption'),send=document.getElementById('attachmentDraftSend');
  const cancel=document.getElementById('attachmentDraftCancel'),note=document.getElementById('attachmentDraftStatus');
  let active=null;
  function clearPreviews(){
    for(const url of active.urls)URL.revokeObjectURL(url);
    active.urls=[];list.replaceChildren();
  }
  function paint(){
    clearPreviews();
    const files=active.files,multiple=files.length>1;
    list.classList.toggle('draft-batch',multiple);
    summary.textContent=multiple?tr('Файлы')+' · '+files.length+' · '+fileSize(files.reduce((sum,f)=>sum+f.size,0)):'';
    for(const [index,file] of files.entries()){
      const row=document.createElement('div'),info=document.createElement('div'),name=document.createElement('bdi');
      row.className='draft-file';
      if(file.size<=8*1024**2 && /^image\/(?:png|jpeg|webp|gif|avif)$/.test(file.type)){
        const image=document.createElement('img'),url=URL.createObjectURL(file);
        active.urls.push(url);image.alt='';image.src=url;row.append(image);
      }
      info.className='draft-file-info';
      name.textContent=file.name;name.title=file.name;
      const size=document.createElement('small'),ext=file.name.match(/\.([a-z0-9]{1,12})$/i)?.[1];
      size.textContent=(multiple&&ext?ext.toUpperCase()+' · ':'')+fileSize(file.size);
      info.append(name,size);row.append(info);
      const remove=document.createElement('button');remove.type='button';remove.textContent='×';remove.disabled=active.busy;
      remove.setAttribute('aria-label',tr('Убрать')+' · '+file.name);
      remove.onclick=()=>{
        if(!active||active.busy)return;
        files.splice(index,1);
        if(!files.length){dialog.close();return;}
        note.textContent='';paint();
        list.querySelectorAll('button')[Math.min(index,files.length-1)].focus();
      };
      row.append(remove);list.append(row);
    }
    const group=active.target.type==='group';
    if((group||active.target.type==='dm')&&active.files.some(f=>f.size>(group?32:256)*1024**2)){
      const hint=document.createElement('small');
      hint.textContent=group?tr('Файл останется у вас. Для скачивания вы и владелец группы должны быть в сети.'):tr('Оставьте исходный файл на месте до скачивания.');
      list.append(hint);
    }
    send.disabled=cancel.disabled=caption.disabled=active.busy;
  }
  cancel.onclick=()=>dialog.close();
  dialog.addEventListener('cancel',e=>{if(active?.busy)e.preventDefault();});
  dialog.addEventListener('close',()=>{if(dialog.open)return;if(active)clearPreviews();active=null;caption.value='';note.textContent='';});
  send.onclick=async()=>{
    const draft=active;if(!draft||draft.busy)return;
    draft.busy=true;
    send.disabled=cancel.disabled=caption.disabled=true;
    for(const button of list.querySelectorAll('button'))button.disabled=true;
    const total=draft.files.length;
    try{
      while(draft.files.length){
        if(draft.scope()?.key!==draft.target.key){dialog.close();return;}
        const progress=total>1?(total-draft.files.length+1)+' / '+total+' · ':'';
        note.textContent=progress+(draft.files[0].size>32*1024**2?tr('Проверка файла…')+' · '+fileSize(draft.files[0].size):tr('Отправка…'));
        const sent=await draft.publish(draft.target,draft.files[0],caption.value.trim());
        if(active!==draft||!dialog.open)return;
        if(sent===false)throw Error(tr('Не удалось отправить вложение.'));
        draft.consumeText?.();draft.consumeText=null;
        draft.files.shift();caption.value='';
      }
      dialog.close();
    }catch(error){
      if(active===draft&&dialog.open){
        note.textContent=attachmentError(error);
        draft.busy=false;paint();list.scrollTop=0;caption.focus();
      }
    }
  };
  caption.addEventListener('keydown',e=>{
    if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();send.click();}
  });
  const open=(draft,text)=>{
    if(dialog.open)return;
    if(active)clearPreviews();
    active={...draft,urls:[],busy:false};caption.value=text.slice(0,caption.maxLength);note.textContent='';
    paint();dialog.showModal();caption.focus();
  };
  open.reconcile=scope=>{
    if(active?.scope===scope&&scope()?.key!==active.target.key&&dialog.open)dialog.close();
  };
  return open;
}

export function bindAttachmentDraft({area,input,scope,publish,onError}){
  const hasFiles=transfer=>Array.from(transfer?.types||[]).includes('Files');
  function stage(files,text=''){
    const target=scope();
    if(!target||!files.length)return;
    if(files.length>12){onError(Error(tr('Можно прикрепить до 12 файлов за раз.')));return;}
    const original=input.value;
    const useDraft=!!original.trim() && original.length<=1024;
    const consumeText=()=>{
      if(useDraft && scope()?.key===target.key && input.value===original){
        input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));
      }
    };
    openDraft??=attachmentDialog();
    openDraft({target,scope,files,publish,consumeText},useDraft?original:text);
  }
  area.addEventListener('dragover',event=>{
    if(!hasFiles(event.dataTransfer))return;
    event.preventDefault();const enabled=!!scope();event.dataTransfer.dropEffect=enabled?'copy':'none';
    area.classList.toggle('accepts-drop',enabled);
  });
  area.addEventListener('dragleave',event=>{
    if(!area.contains(event.relatedTarget))area.classList.remove('accepts-drop');
  });
  area.addEventListener('drop',event=>{
    area.classList.remove('accepts-drop');
    if(hasFiles(event.dataTransfer)){event.preventDefault();stage(Array.from(event.dataTransfer.files));}
  });
  area.addEventListener('paste',event=>{
    const files=Array.from(event.clipboardData?.files||[]);
    if(files.length){event.preventDefault();stage(files,event.clipboardData.getData('text/plain'));}
  });
  return ()=>openDraft?.reconcile(scope);
}
