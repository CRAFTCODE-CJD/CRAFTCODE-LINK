import {fileSize,transferMeter} from './transfer-progress.mjs';
import {tr} from './locale.mjs';
import {fileBadge} from './chat-attachments.mjs';

const MAX_FILES=12;
const limitMessage=()=>tr('Можно прикрепить до 12 файлов за раз.');
const hasFiles=transfer=>Array.from(transfer?.types||[]).includes('Files');
const hasFolder=transfer=>Array.from(transfer?.items||[]).some(item=>item.webkitGetAsEntry?.()?.isDirectory);

// Use the same Chromium File objects as drag-and-drop. The isolated preload
// resolves an actual disk path only after the user confirms this batch.
function chooseFiles(parent,onSelection,onCancel,onError){
  const picker=document.createElement('input');
  picker.type='file';picker.multiple=true;picker.hidden=true;
  const finish=()=>{
    picker.remove();
    const files=Array.from(picker.files);
    if(files.length)onSelection(files);else onCancel();
  };
  picker.onchange=picker.oncancel=finish;
  parent.append(picker);
  try{picker.click();}catch(error){picker.remove();onError(error);}
}

let openDraft;

// Only the currently checked file of a batch may control its dialog. Native
// file-picker offers have no draft, and can run alongside one another.
const publishing=new Map(),nativeChecks=new Map();
function checking(api,id,cancel,status){
  let pending=false,finished=false,baseline,rate=0;
  return {
    paint(meter,offset,total){
      const now=performance.now();
      baseline??={time:now,offset};
      const elapsed=now-baseline.time;
      if(elapsed>=1000){
        rate=(offset-baseline.offset)*1000/elapsed;
        baseline={time:now,offset};
      }
      transferMeter(meter,offset,total,rate,tr('Проверка файла…'));
    },
    finish(){finished=true;cancel.disabled=true;},
    async stop(){
      if(pending||finished)return;
      pending=true;cancel.disabled=true;status.textContent=tr('Отменяем проверку…');
      try{
        // Only the original offer can say whether cancellation reached
        // main before the commit. The final progress event closes this UI.
        await api.cancelFileCheck(id);
      }catch{
        if(finished)return;
        pending=false;cancel.disabled=false;
        status.textContent=tr('Не удалось отменить проверку. Повторите попытку.');
      }
    }
  };
}

export function showFileCheck(event,api){
  const {id,draft,offset,total,done}=event;
  if(draft!=null){publishing.get(draft)?.(event,api);return;}
  const tray=document.getElementById('fileChecks');
  let job=nativeChecks.get(id);
  if(done){
    if(job){job.finish();job.row.remove();nativeChecks.delete(id);tray.hidden=!nativeChecks.size;}
    return;
  }
  if(!job){
    const row=document.createElement('div'),name=document.createElement('bdi'),cancel=document.createElement('button');
    const status=document.createElement('small'),meter=document.createElement('div');
    name.textContent=event.name||fileSize(total);name.title=name.textContent;
    status.textContent=tr('Проверка файла…');status.setAttribute('role','status');
    cancel.type='button';cancel.textContent='×';cancel.title=tr('Отменить проверку');
    cancel.setAttribute('aria-label',cancel.title+' · '+name.textContent);
    row.append(name,cancel,status,meter);tray.append(row);tray.hidden=false;
    job={...checking(api,id,cancel,status),row,meter};
    cancel.onclick=job.stop;nativeChecks.set(id,job);
  }
  job.paint(job.meter,offset,total);
}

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
  const meter=document.getElementById('attachmentDraftProgress');
  const add=document.getElementById('attachmentDraftAdd'),captionLabel=document.getElementById('attachmentCaptionLabel');
  let active=null;
  function stopCheck(){
    if(!active?.busy)dialog.close();
    else if(!active.stopping||active.check){
      active.stopping=true;
      if(active.check)void active.check.stop();
      else{cancel.disabled=true;note.textContent=tr('Завершаем текущий файл…');}
    }
  }
  function detach(){
    if(!active)return;
    void active.check?.stop();
    active.check?.finish();
    active.busy=false;clearPreviews();active=null;meter.hidden=true;
  }
  async function publishFile(draft,progress){
    const key=crypto.randomUUID();
    let abandoned=false;
    const finish=()=>{
      draft.check?.finish();draft.check=null;
      if(draft===active)meter.hidden=true;
    };
    publishing.set(key,({id,offset,total,done},api)=>{
      if(active!==draft||!dialog.open){
        // A scope switch can happen before the very first progress event.
        if(!done&&!abandoned&&!draft.check)void api.cancelFileCheck(id).catch(()=>{});
        abandoned=true;return;
      }
      if(done){finish();return;}
      if(!draft.check){
        draft.check=checking(api,id,cancel,note);cancel.disabled=false;
        note.textContent=progress+tr('Проверка файла…');
        if(draft.stopping)void draft.check.stop();
      }
      meter.hidden=false;
      draft.check.paint(meter,offset,total);
    });
    try{return await draft.publish(draft.target,draft.files[0],caption.value.trim(),key);}
    finally{publishing.delete(key);finish();}
  }
  function clearPreviews(){
    for(const [file,url] of active.urls){
      if(active.files.includes(file)&&active.busy&&dialog.open)continue;
      URL.revokeObjectURL(url);active.urls.delete(file);
    }
    list.replaceChildren();
  }
  function paint(){
    clearPreviews();
    const files=active.files,multiple=files.length>1;
    list.classList.toggle('draft-batch',multiple);
    summary.textContent=tr('Файлы')+' · '+files.length+' · '+fileSize(files.reduce((sum,f)=>sum+f.size,0));
    captionLabel.textContent=tr(multiple?'Подпись к первому файлу':'Подпись');
    add.disabled=active.busy||files.length>=MAX_FILES;
    add.title=limitMessage();
    send.textContent=tr('Отправить')+(multiple?' · '+files.length:'');
    cancel.textContent=tr(active.busy?'Остановить отправку':'Отмена');
    for(const [index,file] of files.entries()){
      const row=document.createElement('div'),info=document.createElement('div'),name=document.createElement('bdi');
      row.className='draft-file';
      if(file.size<=8*1024**2 && /^image\/(?:png|jpeg|webp|gif|avif)$/.test(file.type)){
        const image=document.createElement('img'),url=active.urls.get(file)??URL.createObjectURL(file);
        active.urls.set(file,url);image.alt='';image.src=url;
        image.onerror=()=>image.replaceWith(fileBadge(file.name));
        row.append(image);
      }else row.append(fileBadge(file.name));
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
    send.disabled=caption.disabled=active.busy;
    cancel.disabled=!!active.stopping;
  }
  function appendFiles(draft,files){
    if(!draft||active!==draft||!dialog.open||draft.busy||!files.length)return;
    if(draft.scope()?.key!==draft.target.key){dialog.close();return;}
    if(files.length+draft.files.length>MAX_FILES){note.textContent=limitMessage();return;}
    draft.files.push(...files);note.textContent='';paint();
    list.scrollTop=list.scrollHeight;caption.focus();
  }
  add.onclick=()=>{
    const draft=active;
    if(!draft||draft.busy)return;
    chooseFiles(dialog,files=>appendFiles(draft,files),()=>{},draft.onError);
  };
  dialog.addEventListener('dragover',event=>{
    if(!hasFiles(event.dataTransfer))return;
    event.preventDefault();event.dataTransfer.dropEffect=active?.busy?'none':'copy';
  });
  dialog.addEventListener('drop',event=>{
    if(!hasFiles(event.dataTransfer))return;
    event.preventDefault();
    if(hasFolder(event.dataTransfer)){note.textContent=tr('Перетащите файлы без папок.');return;}
    appendFiles(active,Array.from(event.dataTransfer.files));
  });
  dialog.addEventListener('paste',event=>{
    const files=Array.from(event.clipboardData?.files||[]);
    if(files.length){event.preventDefault();appendFiles(active,files);}
  });
  cancel.onclick=stopCheck;
  dialog.addEventListener('cancel',e=>{if(active?.busy){e.preventDefault();stopCheck();}});
  dialog.addEventListener('close',()=>{if(dialog.open)return;detach();caption.value='';note.textContent='';});
  send.onclick=async()=>{
    const draft=active;if(!draft||draft.busy)return;
    draft.busy=true;draft.stopping=false;
    send.disabled=add.disabled=caption.disabled=true;
    cancel.textContent=tr('Остановить отправку');
    for(const button of list.querySelectorAll('button'))button.disabled=true;
    const total=draft.files.length;
    try{
      while(draft.files.length){
        if(draft.scope()?.key!==draft.target.key){dialog.close();return;}
        const progress=total>1?(total-draft.files.length+1)+' / '+total+' · ':'';
        note.textContent=progress+(draft.files[0].size>32*1024**2?tr('Проверка файла…')+' · '+fileSize(draft.files[0].size):tr('Отправка…'));
        const sent=await publishFile(draft,progress);
        if(active!==draft||!dialog.open)return;
        if(sent===false)throw Error(tr('Не удалось отправить вложение.'));
        draft.consumeText?.();draft.consumeText=null;
        draft.files.shift();caption.value='';
        if(draft.files.length){
          if(draft.stopping){
            draft.stopping=draft.busy=false;
            note.textContent=tr('Отправка остановлена. Остались только неотправленные файлы.');
            paint();list.scrollTop=0;caption.focus();return;
          }
          paint();
        }
      }
      dialog.close();
      draft.complete?.(draft.target);
    }catch(error){
      if(active===draft&&dialog.open){
        note.textContent=attachmentError(error);
        draft.stopping=draft.busy=false;paint();list.scrollTop=0;caption.focus();
      }
    }
  };
  caption.addEventListener('keydown',e=>{
    if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();send.click();}
  });
  const open=(draft,text)=>{
    if(dialog.open)return;
    detach();
    active={...draft,urls:new Map(),busy:false};caption.value=text.slice(0,caption.maxLength);note.textContent='';
    paint();dialog.showModal();caption.focus();
  };
  open.reconcile=scope=>{
    if(active?.scope===scope&&scope()?.key!==active.target.key&&dialog.open){
      detach();dialog.close();
    }
  };
  return open;
}

export function bindAttachmentDraft({area,input,scope,publish,complete,onError}){
  let pending=null;
  function stage(files,text='',target=scope()){
    if(!target||!files.length||target.key!==scope()?.key)return;
    if(files.length>MAX_FILES){onError(Error(limitMessage()));return;}
    const original=input.value;
    const useDraft=!!original.trim() && original.length<=1024;
    const consumeText=()=>{
      if(useDraft && scope()?.key===target.key && input.value===original){
        input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));
      }
    };
    openDraft??=attachmentDialog();
    openDraft({target,scope,files,publish,consumeText,complete,onError},useDraft?original:text);
  }
  function pick(){
    const target=scope();
    if(!target||pending||document.getElementById('attachmentDraft').open)return;
    pending=target;
    const finish=()=>{
      if(pending!==target)return false;
      pending=null;
      if(target.key!==scope()?.key)return false;
      input.focus({preventScroll:true});return true;
    };
    chooseFiles(area,files=>{if(finish())stage(files,'',target);},finish,error=>{finish();onError(error);});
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
    if(!hasFiles(event.dataTransfer))return;
    event.preventDefault();
    if(hasFolder(event.dataTransfer)){onError(Error(tr('Перетащите файлы без папок.')));return;}
    stage(Array.from(event.dataTransfer.files));
  });
  area.addEventListener('paste',event=>{
    const files=Array.from(event.clipboardData?.files||[]);
    if(files.length){event.preventDefault();stage(files,event.clipboardData.getData('text/plain'));}
  });
  function validate(){
    if(pending&&scope()?.key!==pending.key)pending=null;
    openDraft?.reconcile(scope);
  }
  return {validate,pick};
}
