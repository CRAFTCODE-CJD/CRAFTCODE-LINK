import {tr} from './locale.mjs';
import {fileSize,transferText} from './transfer-progress.mjs';
import {transferCategory,transferKey,mergeTransfers,remainingSeconds,formatRemaining,actionRequest} from './transfer-center-model.mjs';

const scopeLabels={library:'Игры',dm:'Личный чат',lan:'Игровая LAN',group:'Группа',room:'Комната'};
const statusLabels={receiving:'Скачивание',sending:'Отправка',paused:'Пауза',reconnecting:'Ждём повторного подключения до минуты…',preparing:'Подготовка файла',
  queued:'Ожидает доставки сообщения',offline:'Источник не в сети',saved:'Сохранено',sent:'Байты переданы',published:'Опубликовано в группе',
  failed:'Передача не удалась',cancelled:'Передача отменена','disk-full':'Недостаточно места','update-required':'Нужно обновить LINK у друга'};
const actionLabels={download:'Скачать',reveal:'Показать в папке',cancel:'Отмена',accept:'Принять',pause:'Пауза',resume:'Продолжить',withdraw:'Отозвать доступ'};
const make=(tag,cls='',copy='')=>{const el=document.createElement(tag);if(cls)el.className=cls;if(copy)el.textContent=copy;return el;};
function svg(path){const ns='http://www.w3.org/2000/svg',icon=document.createElementNS(ns,'svg'),stroke=document.createElementNS(ns,'path');icon.setAttribute('viewBox','0 0 24 24');icon.setAttribute('class','icon');icon.setAttribute('aria-hidden','true');stroke.setAttribute('d',path);icon.append(stroke);return icon;}
function button(cls,label){const b=make('button',cls,tr(label));b.type='button';return b;}
function statusLabel(row){
  if(row.status==='offered')return tr(row.scope==='group'?'Ожидает подтверждения':row.direction==='out'?'Ожидает скачивания':'Доступен для скачивания');
  if(['dm','group','library'].includes(row.scope)&&row.status==='reconnecting')return tr('Ожидает возобновления загрузки');
  if(['dm','group'].includes(row.scope)&&row.status==='preparing')return tr('Проверка сохранённой части');
  return tr(statusLabels[row.status]);
}

export function createTransferCenter({api,direct,state,settings={},saveSettings=()=>{},strict,error,accountIdentity}){
  const help=document.getElementById('networkHelpBtn');
  if(!help)return {sync(){}};
  const entry=button('button button-ghost','Передачи файлов');entry.id='transferRail';entry.textContent='';entry.title=tr('Передачи файлов');entry.setAttribute('aria-label',entry.title);entry.setAttribute('aria-haspopup','dialog');entry.setAttribute('aria-controls','transferCenter');
  entry.append(svg('M4 3v6m-2-2 2 2 2-2M20 21v-6m-2 2 2-2 2 2M8 6h12v5M4 13v5h12'));
  help.before(entry);
  const dialog=make('dialog','modal transfer-center');dialog.id='transferCenter';dialog.setAttribute('aria-labelledby','transferTitle');
  const head=make('header','modal-header'),heading=make('h2','',tr('Передачи файлов'));heading.id='transferTitle';
  const close=button('close-button','Закрыть');close.textContent='';close.setAttribute('aria-label',tr('Закрыть'));close.title=tr('Закрыть');close.append(svg('M5 5l14 14m0-14L5 19'));
  head.append(heading,close);
  const intro=make('p','transfer-intro',tr('Передачи и предложения на этом устройстве, включая ранее начатые личные загрузки. Новые файлы скачиваются только по вашему действию.'));
  const priority=make('label','transfer-priority');
  const speed=make('input'),copy=make('span'),hint=make('small');
  speed.type='checkbox';speed.id='preferFiles';speed.setAttribute('role','switch');
  hint.id='transferPriorityHint';speed.setAttribute('aria-describedby',hint.id);
  const title=make('strong','',tr('Приоритет файлов'));
  title.id='transferPriorityTitle';speed.setAttribute('aria-labelledby',title.id);
  copy.append(title,hint);priority.append(speed,copy);
  function paintPriority(){
    speed.checked=settings.preferFiles===true;
    hint.textContent=speed.checked?tr('Больше скорости для файлов в чатах. Возможны перебои в звонке и трансляции.'):
      tr('Авто · Во время звонка LINK бережёт связь. Вложения с диска до 256 ГиБ.');
  }
  async function setPriority(value){
    speed.setAttribute('aria-busy','true');
    try{
      if(await api.setFilePriority(value)!==value)throw Error(tr('Не удалось изменить приоритет файлов.'));
      if(settings.preferFiles!==value){settings.preferFiles=value;saveSettings();}
      if(state.media?.files)state.media.files.preferFiles=value;
    }catch(e){error(e);}
    finally{paintPriority();speed.removeAttribute('aria-busy');}
  }
  speed.onchange=()=>speed.hasAttribute('aria-busy')?paintPriority():setPriority(speed.checked);
  paintPriority();
  if(api.setFilePriority)void setPriority(speed.checked);
  else priority.hidden=true;
  const limitRow=make('label','transfer-limit'),limit=make('select'),limitCopy=make('span');
  const limitName=make('strong','',tr('Общий лимит скорости')),limitHint=make('small','',tr('Отправка и скачивание во всех чатах делят один лимит. Его можно менять во время передачи.'));
  limit.id='chatFileLimit';limitName.id='chatFileLimitName';limitHint.id='chatFileLimitHint';
  limit.setAttribute('aria-labelledby',limitName.id);limit.setAttribute('aria-describedby',limitHint.id);
  limitCopy.append(limitName,limitHint);limitRow.append(limitCopy,limit);
  const rates=[0,1,2,5,10,20,50,100];
  const pickers=[limit,document.getElementById('storageFileLimit')].filter(Boolean);
  for(const picker of pickers)for(const rate of rates){
    const option=make('option','',rate?rate+' '+tr('МиБ/с'):tr('Без лимита'));
    option.value=String(rate);picker.append(option);
  }
  if(!rates.includes(settings.chatFileLimit))settings.chatFileLimit=0;
  async function setLimit(value){
    for(const picker of pickers)picker.setAttribute('aria-busy','true');
    try{
      if(await api.setChatFileLimit(value)!==value)throw Error(tr('Не удалось изменить лимит скорости.'));
      if(settings.chatFileLimit!==value){settings.chatFileLimit=value;saveSettings();}
    }catch(e){error(e);}
    finally{for(const picker of pickers){picker.value=String(settings.chatFileLimit);picker.removeAttribute('aria-busy');}}
  }
  for(const picker of pickers){
    picker.value=String(settings.chatFileLimit);
    picker.onchange=()=>{
      if(picker.hasAttribute('aria-busy'))picker.value=String(settings.chatFileLimit);
      else void setLimit(Number(picker.value));
    };
  }
  if(api.setChatFileLimit){
    document.getElementById('storageSpeed')?.removeAttribute('hidden');
    void setLimit(settings.chatFileLimit);
  }
  else limitRow.hidden=true;
  const filters=make('div','transfer-filters');filters.setAttribute('role','group');filters.setAttribute('aria-label',tr('Показать передачи'));
  const tabs=new Map([['all','Все'],['active','Активные передачи'],['pending','Ожидающие'],['complete','Завершённые'],['failed','Остановленные']].map(([key,label])=>{
    const b=button('button button-secondary',label);b.onclick=()=>{filter=key;render();};filters.append(b);return [key,{b,label}];
  }));
  const notice=make('p','transfer-notice');notice.setAttribute('role','status');notice.hidden=true;
  const actionNotice=make('p','transfer-notice');actionNotice.setAttribute('role','alert');actionNotice.hidden=true;
  const list=make('div','transfer-list');list.setAttribute('role','list');list.setAttribute('aria-label',tr('Передачи файлов'));
  const empty=make('p','transfer-empty',tr('Нет передач в этом разделе.'));empty.hidden=true;
  const note=make('p','transfer-footnote',tr('Пауза и докачка зависят от чата и версии LINK. После отмены файл придётся скачать заново.'));
  dialog.append(head,intro,priority,limitRow,filters,notice,actionNotice,list,empty,note);document.body.append(dialog);
  let filter='all',context,ownerContext,rejectedShelf,backend=[],shelf,currentRows=[],timer,polling=false,generation=0;
  const pending=new Set(),elements=new Map();
  const getProfile=()=>direct.active()&&!strict()?direct.raw().me:null;
  function getOwner(){const p=direct.active()?direct.raw().me:null;return (accountIdentity()||'')+'\0'+(p?.id||'')+'\0'+(p?.device||'');}
  function reset(){
    generation++;backend=[];shelf=null;currentRows=[];pending.clear();elements.clear();list.replaceChildren();notice.hidden=actionNotice.hidden=true;
  }
  function sync(){
    const owner=getOwner(),next=owner+'\0'+strict(),rawRoom=state.media?.files||null;
    if(ownerContext!==undefined&&ownerContext!==owner&&rawRoom&&rawRoom===shelf)rejectedShelf=rawRoom;
    ownerContext=owner;if(rawRoom!==rejectedShelf)rejectedShelf=null;
    const room=rawRoom===rejectedShelf?null:rawRoom;
    if(next!==context){context=next;reset();if(dialog.open)dialog.close();}
    if(room!==shelf){
      shelf=room;
      // Remove old room controls even if a different room advertises the same file ID.
      for(const [key,record] of elements)if(record.scope==='room'){record.row.remove();elements.delete(key);}
      for(const key of pending)if(key.startsWith('["room"'))pending.delete(key);
      if(dialog.open)render();
    }
  }
  function refresh(){
    sync();if(!dialog.open)return;
    render();
    const p=getProfile();if(!p?.id||!p.device||polling)return;
    const epoch=generation;polling=true;
    Promise.resolve(api.direct({op:'transfer-status',profileId:p.id,profileDevice:p.device})).then(value=>{
      sync();if(epoch!==generation||!dialog.open)return;
      backend=Array.isArray(value)?value:[];notice.hidden=true;render();
    },()=>{
      sync();if(epoch!==generation||!dialog.open)return;
      backend=[];notice.textContent=tr('Не удалось получить состояние передач. Повторяем…');notice.hidden=false;render();
    }).finally(()=>{polling=false;});
  }
  function click(row,action,provider){
    sync();if(!dialog.open)return;
    if(row.scope==='room'&&provider!==shelf)return;
    const key=transferKey(row),latest=currentRows.find(r=>transferKey(r)===key&&r.actions?.includes(action)),epoch=generation;
    if(!latest)return;
    const operation=key+'\0'+action;if(pending.has(operation))return;
    const room=shelf,p=getProfile(),request=actionRequest(latest,action,p);
    if(latest.scope==='room'&&!room||latest.scope!=='room'&&!request)return;
    pending.add(operation);actionNotice.hidden=true;render();
    Promise.resolve().then(()=>{
      if(epoch!==generation||!dialog.open)return;
      if(latest.scope==='room'){if(room===state.media?.files)return room.transferAction(latest.id,action);return;}
      return api.direct(request);
    }).catch(e=>{if(epoch===generation&&dialog.open&&(latest.scope!=='room'||room===shelf)){
      actionNotice.textContent=tr('Не удалось выполнить действие с файлом. Проверьте подключение и повторите.');actionNotice.hidden=false;error(e);
    }}).finally(()=>{if(epoch===generation&&(latest.scope!=='room'||room===shelf)){pending.delete(operation);refresh();}});
  }
  function render(){
    if(!dialog.open)return;
    currentRows=mergeTransfers(backend,shelf?.transferSnapshot?.()||[]);
    for(const [key,{b,label}] of tabs){
      const count=currentRows.filter(r=>key==='all'||transferCategory(r.status)===key).length;
      b.textContent=tr(label)+' · '+count;b.setAttribute('aria-pressed',String(filter===key));
    }
    const visible=currentRows.filter(r=>filter==='all'||transferCategory(r.status)===filter),keys=new Set(visible.map(transferKey)),ordered=[];
    for(const [key,record] of elements)if(!keys.has(key)){record.row.remove();elements.delete(key);}
    for(const item of visible){
      const key=transferKey(item);let record=elements.get(key);
      if(!record){
        const row=make('article','transfer-row');row.setAttribute('role','listitem');const top=make('div','transfer-row-top'),main=make('div','transfer-main'),name=make('strong','transfer-name'),where=make('small','transfer-location'),status=make('span','transfer-state');
        main.append(name,where);top.append(main,status);const meter=make('progress','transfer-meter'),detail=make('small','transfer-detail'),actions=make('div','transfer-actions');row.append(top,meter,detail,actions);
        record={row,name,where,status,meter,detail,actions,scope:item.scope};elements.set(key,record);
      }
      const {row,name,where,status,meter,detail,actions}=record,category=transferCategory(item.status);
      name.textContent=item.name;name.title=item.name;name.dir='auto';
      where.textContent=[tr(scopeLabels[item.scope]),item.location,item.direction==='out'?tr('Исходящие'):tr('Входящие')].filter(Boolean).join(' · ');
      where.dir='auto';status.textContent=statusLabel(item);row.dataset.category=category;
      const running=['receiving','sending'].includes(item.status),showProgress=category==='active',verifying=['dm','group'].includes(item.scope)&&item.status==='preparing';
      const total=verifying?item.verifyTotal:item.size,done=verifying?item.verified:item.done;
      meter.hidden=!showProgress;meter.max=Math.max(total,1);meter.value=Math.max(0,Math.min(total,done||0));meter.setAttribute('aria-label',(verifying?tr('Проверка сохранённой части')+' · ':'')+item.name);
      let copy=showProgress?transferText(done,total,running?item.rate:0,false):fileSize(item.size);
      if(verifying)copy+=' · '+tr('Размер файла')+': '+fileSize(item.size);
      const eta=remainingSeconds(item);if(eta!==null)copy+=' · '+tr('Осталось')+' '+formatRemaining(eta);
      detail.textContent=copy;
      const available=(Array.isArray(item.actions)?item.actions:[]).filter(a=>Object.hasOwn(actionLabels,a));
      const resume=item.scope==='dm'&&item.status==='reconnecting',actionKey=available.join('/')+'|'+resume;if(actionKey!==record.actionKey){
        const focus=actions.contains(document.activeElement)?document.activeElement.dataset.action:null;
        const provider=item.scope==='room'?shelf:null;
        actions.replaceChildren(...available.map(a=>{const b=button('button button-secondary',resume&&a==='download'?'Продолжить сейчас':actionLabels[a]);b.dataset.action=a;b.onclick=()=>click(item,a,provider);return b;}));
        if(focus)([...actions.children].find(b=>b.dataset.action===focus)||actions.firstElementChild||close).focus({preventScroll:true});
        record.actionKey=actionKey;
      }
      for(const b of actions.children)b.disabled=pending.has(key+'\0'+b.dataset.action);
      actions.hidden=!available.length;ordered.push(row);
    }
    for(let i=0;i<ordered.length;i++)if(list.children[i]!==ordered[i])list.insertBefore(ordered[i],list.children[i]||null);
    empty.hidden=visible.length!==0;
  }
  entry.onclick=()=>{
    sync();filter='all';if(!dialog.open){dialog.showModal();close.focus({preventScroll:true});refresh();clearInterval(timer);timer=setInterval(refresh,950);}
  };
  close.onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{clearInterval(timer);timer=undefined;generation++;backend=[];currentRows=[];pending.clear();elements.clear();list.replaceChildren();notice.hidden=actionNotice.hidden=true;});
  return {sync};
}
