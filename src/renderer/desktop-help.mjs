import {language} from './locale.mjs';

const t=(ru,en)=>language==='en'?en:ru;
const title=t('Помощь другу','Help a friend');
const windowTitle=t('Управление окном','Control one window');
const checkFailed=t('Не удалось проверить окно. Выберите главное окно приложения.','Could not verify the window. Select the main application window.');
const guide={
  receive:[
    t('В помощнике Windows пригласите того, кому доверяете. Сохраните приглашение в файл.','Invite a person you trust in Windows Remote Assistance. Save the invitation as a file.'),
    t('Отправьте файл другу в личном чате. Временный пароль сообщите отдельно, например голосом один на один.','Send the file privately to your friend. Share the temporary password separately, for example in a private voice call.'),
    t('Проверьте, кто подключается. Сначала разрешите просмотр. Управление можно разрешить отдельным действием.','Check who is connecting. Allow viewing first. Control requires a second approval.')
  ],
  give:[
    t('Дождитесь приглашения в личном чате и сохраните файл. Уточните у друга временный пароль отдельно.','Save the invitation from your private chat. Get the temporary password separately from your friend.'),
    t('В помощнике Windows выберите помощь по приглашению. Укажите полученный файл и введите пароль только в Windows.','Choose to help someone who invited you in Windows Remote Assistance. Select the file and enter the password only in Windows.'),
    t('Дождитесь согласия на просмотр. Если нужно, запросите управление и дождитесь подтверждения.','Wait for the other person to allow viewing. Request control only if needed and wait for approval.')
  ]
};

export function bindDesktopHelp({$,state,api,together,stopCapture,openSources,errorToast}){
  const dialog=$('desktopHelp'),panel=$('helpPcGuide'),desktop=$('helpPcDesktop');
  const status=$('helpPcStatus'),launch=$('helpPcLaunch'),stop=$('helpPcStop'),chat=$('helpPcChat');
  const showOnly=$('helpPcShow'),single=$('helpPcWindow');
  const available=()=>!!state.session?.direct&&!state.session.groupVoice&&state.environment?.platform==='win32'&&!state.controlLost;
  const peer=()=>state.peers.length===2?state.peers.find(p=>p.id!==state.session?.selfId)?.id:null;
  const canShare=()=>!state.captureBusy&&state.ready&&!!state.media?.allowed(state.media.selfSlot,'screen');
  let session,friend,selectedPeer,version=0,role='receive',result='',working=false;
  const set=(el,text,detail)=>{
    el.querySelector('strong').textContent=text;
    el.querySelector('small').textContent=detail;
  };
  $('helpPcHeading').textContent=$('playHelp').textContent=$('roomHelp').textContent=title;
  $('helpPcClose').ariaLabel=t('Закрыть','Close');
  $('helpPcClose').onclick=()=>dialog.close();
  $('helpPcRoles').ariaLabel=t('Кому нужна помощь','Who needs help');
  $('helpPcReceive').textContent=t('Мне нужна помощь','Get help');
  $('helpPcGive').textContent=t('Помочь другу','Give help');
  $('helpPcBoundary').textContent=t('Виден весь рабочий стол. Закройте личные окна. Завершайте сеанс в помощнике Windows. Выход из LINK его не остановит.',
    'The entire desktop is visible. Close private windows. End the session in Windows Remote Assistance. Leaving LINK does not end it.');
  stop.textContent=t('Остановить показ в LINK','Stop sharing in LINK');
  chat.textContent=t('Личный чат','Private chat');
  set(showOnly,t('Показать папку или окно','Show a folder or window'),
    t('Откройте папку в Проводнике и выберите её окно. Все в комнате увидят показ без доступа к файлам.','Open the folder in Explorer and select its window. Everyone in the room can watch without file access.'));
  set(desktop,t('Весь рабочий стол','Entire desktop'),
    t('Удалённый помощник Windows · по приглашению, без учётной записи Microsoft.','Windows Remote Assistance · by invitation, no Microsoft account needed.'));
  // A normal screen share grants viewing only. Switching to assistance
  // always requires a fresh, verified single-window selection.
  const sourceEntry=$('sourceWindowControl'),stageEntry=$('stageWindowControl');
  const controlLabel=t('Дать управление','Share control');
  sourceEntry.textContent=stageEntry.querySelector('span').textContent=controlLabel;
  stageEntry.setAttribute('aria-label',controlLabel);
  stageEntry.title=sourceEntry.title=t('Выбрать одно окно и настроить мышь, клавиши и печать','Choose one window and set mouse, key and typing access');
  const canOffer=()=>available()&&!!api.play&&!together.hasControl()&&!together.hasSeats();
  const presenting=()=>state.sharing&&state.captureKind==='screen'&&!state.playToken&&state.selectedPeerId===state.session?.selfId;
  function showShortcuts(){
    sourceEntry.hidden=state.playPicking||state.sourceType==='camera'||!canOffer()||together.role()!=='host';
    stageEntry.hidden=!presenting()||!canOffer();
    stageEntry.disabled=sourceEntry.disabled=!canShare();
  }
  function chooseControl(e){
    if(!e.isTrusted||!canOffer()||!canShare()||e.currentTarget.hidden)return;
    if(e.currentTarget===stageEntry){
      if(!presenting())return;
      if(together.role()!=='host'){show();return;}
    }else if(!$('sourceDialog').open||state.playPicking||together.role()!=='host')return;
    together.close();
    const room=state.session;
    openSources('assist',peer()).then(()=>{
      if(state.session!==room||!state.assistPicking||!$('sourceDialog').open||!document.hasFocus())return;
      if(document.activeElement===document.body||document.activeElement===sourceEntry)
        ($('sourcesGrid').querySelector('.source-card:enabled')||$('refreshSourcesBtn')).focus({preventScroll:true});
    }).catch(errorToast);
  }
  stageEntry.onclick=sourceEntry.onclick=chooseControl;
  const current=()=>dialog.open&&available()&&session===state.session&&friend===peer();
  const messages={
    checking:t('Проверяем помощник Windows…','Checking Windows Remote Assistance…'),
    busy:t('Завершите управление в LINK и повторите проверку.','End control in LINK and try again.'),
    pair:t('Нужен звонок вдвоём с другом LINK. Закройте доску помощи, если она открыта.','Call one LINK friend privately. Close the help board if it is open.'),
    share:t('Сначала остановите показ, чтобы пароль не попал в трансляцию. Звонок продолжится.','Stop sharing first so your password stays off the stream. The call will continue.'),
    cancelled:t('Открытие отменено.','Opening cancelled.'),
    opened:t('Продолжите в помощнике Windows. Если соединение недоступно, выберите «Управление окном» в LINK.','Continue in Windows Remote Assistance. If the connection fails, use Control one window in LINK.'),
    manual:t('Windows требует ручного запуска. Откройте «Удалённый помощник Windows» через поиск Windows (msra).','Windows requires a manual start. Open Windows Remote Assistance from Windows Search (msra).'),
    unavailable:t('Помощник Windows недоступен. Попробуйте «Управление окном» в LINK.','Windows Remote Assistance is unavailable. Try Control one window in LINK.'),
    starting:t('Ждём подтверждения на этом ПК…','Waiting for confirmation on this PC…')
  };
  function draw(){
    const host=together.role()==='host';
    const inUse=together.hasControl();
    set(single,windowTitle,host?t('В LINK · игра, браузер или редактор. Выберите окно и отдельно разрешите мышь и клавиши.','In LINK · game, browser or editor. Choose a window, then allow mouse and keys separately.'):
      t('Сначала станьте ведущим через «Предложить свою игру». После подтверждения вернитесь сюда.','First use Offer to host in Play together. Come back here once accepted.'));
    showOnly.disabled=working||!canShare()||inUse;
    single.disabled=working||inUse||host&&!canShare();
    desktop.disabled=working;
    desktop.setAttribute('aria-expanded',String(!panel.hidden));
    const code=panel.hidden?'':!friend?'pair':inUse||state.captureBusy?'busy':state.sharing?'share':result;
    const message=panel.hidden?(inUse?messages.busy:''):messages[code]||'';
    if(status.textContent!==message)status.textContent=message;
    status.hidden=!message;
    stop.hidden=code!=='share';stop.disabled=working;
    for(const k of ['receive','give']){
      const button=$(k==='receive'?'helpPcReceive':'helpPcGive');
      button.disabled=working;button.setAttribute('aria-pressed',String(k===role));
    }
    chat.hidden=!['manual','opened','available','cancelled'].includes(code)||$('roomConversation').hidden;
    launch.hidden=!friend||inUse||state.captureBusy||state.sharing;
    launch.disabled=working;
    launch.textContent=['available','cancelled','opened','starting'].includes(code)?t('Открыть помощник','Open assistant'):t('Проверить ещё раз','Check again');
  }
  function select(side){
    role=side;
    $('helpPcSteps').replaceChildren(...guide[side].map(text=>{
      const li=document.createElement('li');li.textContent=text;return li;
    }));
    draw();
  }
  async function run(action){
    if(working||!current()||panel.hidden||!friend||state.sharing||state.captureBusy||together.hasControl())return draw();
    const id=++version;
    working=true;result=action==='check'?'checking':'starting';draw();
    let answer;
    try{answer=await api.desktopHelp(action);}catch{}
    if(id!==version||!current())return;
    result=['busy','pair','available','opened','unavailable','manual','cancelled'].includes(answer)?answer:'unavailable';
    working=false;draw();
    if(!status.hidden)status.scrollIntoView({block:'nearest'});
    if(action!=='check'&&document.hasFocus()&&document.activeElement===document.body)launch.focus();
  }
  desktop.onclick=()=>{
    panel.hidden=!panel.hidden;
    if(panel.hidden){draw();return;}
    select(role);void run('check');
    panel.scrollIntoView({block:'nearest'});
  };
  $('helpPcGive').onclick=()=>select('give');
  $('helpPcReceive').onclick=()=>select('receive');
  launch.onclick=e=>{
    if(!e.isTrusted||!current()||launch.hidden)return;
    void run(['available','cancelled','opened'].includes(result)?role:'check');
  };
  chat.onclick=()=>{
    if(!current()||chat.hidden||$('roomConversation').hidden)return;
    dialog.close();$('roomConversation').click();
  };
  stop.onclick=async()=>{
    if(!current()||!state.sharing||working||together.hasControl())return;
    const id=++version;working=true;draw();
    try{await stopCapture();}catch(e){errorToast(e);}
    if(id!==version||!current())return;
    working=false;draw();await run('check');
    if(current()&&!launch.hidden)launch.focus();
  };
  for(const [button,type] of [[showOnly,'window'],[single,'assist']])button.onclick=()=>{
    if(!current()||working||button.disabled||together.hasControl())return;
    if(type==='assist'&&together.role()!=='host'){dialog.close();together.show();return;}
    if(!canShare())return;
    const target=type==='assist'?selectedPeer:null;
    dialog.close();together.close();openSources(type,target).catch(errorToast);
  };
  dialog.addEventListener('close',()=>{if(!dialog.open){version++;session=null;friend=null;selectedPeer=null;result='';working=false;}});
  function refresh(){
    $('roomHelp').hidden=!available();
    showShortcuts();
    if(!dialog.open)return;
    if(!current()){dialog.close();return;}
    draw();
  }
  function show(id){
    if(!available()||dialog.open||id&&!state.peers.some(p=>p.id===id&&id!==state.session.selfId))return;
    session=state.session;friend=peer();selectedPeer=id||friend;version++;role='receive';working=false;result='';
    panel.hidden=true;draw();dialog.showModal();
  }
  $('playHelp').onclick=()=>show();
  $('roomHelp').onclick=()=>{if($('hostAccess').matches(':popover-open'))$('hostAccess').hidePopover();show();};
  return {title,available,show,refresh,showShortcuts,windowTitle,checkFailed};
}
