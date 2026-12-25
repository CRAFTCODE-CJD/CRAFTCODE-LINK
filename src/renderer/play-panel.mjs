import {language} from './locale.mjs';
import {controllerPicker} from './play-controller.mjs';
import {armGuestInput} from './play-input.mjs';

const t=(ru,en)=>language==='en'?en:ru;
const labels={
  pad:t('Геймпад','Controller'),
  keyboard:t('Клавиатура','Keyboard'),
  mouse:t('Мышь','Mouse')
};
const details={
  pad:t('Системный геймпад HIDMaestro · игра не требует SDK.','HIDMaestro system controller · the game needs no SDK.'),
  keyboard:t('Системная клавиатура (полный разрешённый ввод).','System keyboard (full permitted input).'),
  mouse:t('Системная мышь (кнопки, движение и колесо).','System mouse (buttons, movement and wheel).')
};
const reasons={
  emergency:t('Управление остановлено ведущим.','The host stopped control.'),
  timeout:t('Ответа нет. Для нового хода нужно приглашение.','Timed out. A new invitation is needed.'),
  focus:t('Окно потеряло фокус. Управление остановлено.','Focus changed. Control stopped.'),
  update:t('Обновите Remote Play (LINK) на обоих ПК: старый оконный способ управления удалён.','Update Remote Play (LINK) on both PCs: the old window control method was removed.'),
  unsupported:t('Обновите Remote Play (LINK) на обоих ПК: старый оконный способ управления удалён.','Update Remote Play (LINK) on both PCs: the old window control method was removed.'),
  device:t('Системный ввод HIDMaestro не установлен (NEEDS_INSTALL). Оконный ввод LINK удалён.','HIDMaestro system input is not installed (NEEDS_INSTALL). LINK window input was removed.'),
  declined:t('Приглашение отклонено.','Invitation declined.'),
  stopped:t('Управление остановлено.','Control stopped.'),
  disconnected:t('Связь прервалась. Управление отозвано.','Connection lost. Control revoked.'),
  window:t('Окно игры изменилось. Выберите его заново.','The game window changed. Select it again.'),
  pad:t('Нет доступного совместимого контроллера.','No compatible controller is available.'),
  view:t('Просмотр игры прервался.','Game playback interrupted.'),
  rate:t('Слишком много команд за один раз.','Too many inputs at once.'),
  sequence:t('Нарушена последовательность команд.','Input order was interrupted.'),
  source:t('Ведущий сменил источник трансляции.','The host changed the shared window.'),
  input:t('Игра перестала принимать ввод.','The game stopped responding to controls.'),
  // v2 transport/coordinator reason codes (REASON_CODES) shown to the user.
  USER_REVOKE:t('Ведущий отозвал управление.','The host revoked control.'),
  HEARTBEAT_TIMEOUT:t('Связь с управлением прервалась.','The control connection timed out.'),
  OFFER_EXPIRED:t('Время приглашения истекло. Попросите ведущего предложить ход ещё раз.','Invitation expired. Ask the host to offer another turn.'),
  BACKEND_ERROR:t('Управление остановлено из-за ошибки системного ввода.','Control stopped after a system input error.'),
  DEVICE_HOST_EXIT:t('Системный ввод DeviceHost завершился.','DeviceHost system input exited.'),
  DEVICE_LEASE_EXPIRED:t('Управление остановлено: истекла аренда устройства.','Control stopped: the device lease expired.'),
  GUEST_FOCUS_LOST:t('Гость переключился с игры.','The guest switched away from the game.'),
  HOST_FOCUS_LOST:t('Ведущий переключился с игры.','The host switched away from the game.'),
  HOST_SWITCH:t('Ведущий игры меняется.','The game host is changing.'),
  VIDEO_UNAVAILABLE:t('Показ игры недоступен.','Game video is unavailable.'),
  TARGET_CHANGED:t('Ведущий сменил источник трансляции.','The host changed the shared source.')
};

// ---- Pure helpers (also covered by Node tests without Electron) ----
export const PLAY_HOTKEY_PRESETS=Object.freeze(['Shift+`','Control+Alt+P','Control+Alt+G','Control+Shift+F10']);
export function hotkeyLabel(accelerator,en=false){
  if(typeof accelerator!=='string'||!accelerator)return en?'Shift + `':'Shift + Ё';
  return accelerator.split('+').map(part=>part==='Control'?'Ctrl':part==='`'?(en?'`':'Ё'):part).join(' + ');
}
export function hotkeyFromEvent(event){
  if(!event||typeof event!=='object')return null;
  const {code}=event;
  if(typeof code!=='string'||event.metaKey)return null;
  const mods=[];
  if(event.ctrlKey)mods.push('Control');
  if(event.altKey)mods.push('Alt');
  if(event.shiftKey)mods.push('Shift');
  if(!mods.length)return null;
  let key='';
  if(/^Key[A-Z]$/.test(code))key=code.slice(3);
  else if(/^Digit[0-9]$/.test(code))key=code.slice(5);
  else if(/^F([1-9]|1[0-9]|2[0-4])$/.test(code))key=code;
  else{
    const punctuation={Backquote:'`',Minus:'-',Equal:'=',BracketLeft:'[',BracketRight:']',Backslash:'\\',
      Semicolon:';',Quote:"'",Comma:',',Period:'.',Slash:'/'};
    key=punctuation[code]||'';
  }
  if(!key)return null;
  const combo=[...mods,key].join('+');
  if(combo==='Control+Shift+F9'||combo==='Alt+F4')return null;
  return combo;
}
export function panelAccess({hasPlayApi=false,platform='',direct=false,groupVoice=false,controlLost=false}={}){
  const base=!!hasPlayApi&&platform==='win32'&&!groupVoice&&!controlLost;
  return {showable:base,button:base&&direct===true};
}
export function permissionChips(mode){
  return [
    {id:'pad',on:mode==='pad'},
    {id:'keyboard',on:mode==='keyboard'},
    {id:'mouse',on:mode==='mouse'},
  ];
}
export function overlayFallbackKey(state){
  if(state==='hotkey')return 'hotkey';
  if(state==='unavailable')return 'unavailable';
  return '';
}

// Backend status vocabulary shared by the devices tab, the session banner and
// refusal messages. READY belongs to the read-only driver probe; AVAILABLE is
// the DeviceHost runtime proof that system input is actually usable.
export function stateText(value){
  const map={AVAILABLE:t('Доступен','Available'),READY:t('Установлен (READY)','Installed (READY)'),
    CHECKING:t('Проверка…','Checking…'),
    UNAVAILABLE:t('Недоступен (UNAVAILABLE)','Unavailable (UNAVAILABLE)'),
    NEEDS_INSTALL:t('Не установлен (NEEDS_INSTALL)','Not installed (NEEDS_INSTALL)'),
    INCOMPATIBLE:t('Несовместим (INCOMPATIBLE)','Incompatible (INCOMPATIBLE)'),
    DRIVER_SIGNATURE_INVALID:t('Подпись драйвера недействительна (DRIVER_SIGNATURE_INVALID)','Driver signature invalid (DRIVER_SIGNATURE_INVALID)'),
    NOT_ELEVATED:t('Требуются права администратора (NOT_ELEVATED)','Elevation required (NOT_ELEVATED)'),
    MOCK:t('Тестовый режим (MOCK, не драйвер)','Test mode (MOCK, not a driver)')};
  return map[value]||String(value||'—');
}

// Formats the typed refusal from V2Runtime.offer/seats. It never turns the
// driver probe state READY into a contradictory "unavailable: Installed
// (READY)" line; instead it shows the runtime status, the real DeviceHost code
// (for example NOT_ELEVATED, DEVICE_HOST_EXIT or REQUEST_TIMEOUT), process exit
// code and a bounded stderr tail when present.
export function systemInputErrorMessage(result){
  if(!result||typeof result!=='object')return t('Не удалось предложить ход. Повторите попытку.','Could not offer a turn. Try again.');
  const rawStatus=typeof result.status==='string'&&result.status?result.status:'UNAVAILABLE';
  const code=typeof result.backendCode==='string'&&/^[A-Z0-9_]{1,48}$/.test(result.backendCode)?result.backendCode:'';
  if(rawStatus==='READY'||rawStatus==='AVAILABLE'){
    return t('Драйвер HIDMaestro установлен (READY), но системный ввод не подключён к DeviceHost'+(code?'. Код: '+code:'')+'. Перезапустите CRAFTCODE LINK; если ошибка повторится, переустановите сборку.',
      'The HIDMaestro driver is installed (READY), but system input is not connected to DeviceHost'+(code?'. Code: '+code:'')+'. Restart CRAFTCODE LINK; if it repeats, reinstall the build.');
  }
  if(rawStatus==='NOT_ELEVATED'){
    const extra=[];
    if(code&&code!=='NOT_ELEVATED')extra.push(t('код: ','code: ')+code);
    if(typeof result.reason==='string'&&result.reason&&result.reason!=='ELEVATION_REQUIRED')extra.push(result.reason);
    return t('Системный ввод HIDMaestro недоступен: требуются права администратора (NOT_ELEVATED)'+(extra.length?'. '+extra.join(' · '):'')+'. Запустите CRAFTCODE LINK от имени администратора и повторите попытку.',
      'HIDMaestro system input is unavailable: administrator rights are required (NOT_ELEVATED)'+(extra.length?'. '+extra.join(' · '):'')+'. Start CRAFTCODE LINK as administrator and try again.');
  }
  const details=[];
  if(code&&code!==rawStatus)details.push(t('код: ','code: ')+code);
  if(Number.isInteger(result.exitCode))details.push(t('код выхода: ','exit code: ')+result.exitCode);
  else if(typeof result.signal==='string'&&result.signal)details.push(t('сигнал: ','signal: ')+result.signal);
  if(typeof result.stderr==='string'&&result.stderr.trim()){
    const tail=result.stderr.replace(/\s+/g,' ').trim().slice(-200);
    details.push(t('stderr: ','stderr: ')+tail);
  }else if(typeof result.spawnError==='string'&&result.spawnError.trim()){
    details.push(t('ошибка запуска: ','launch error: ')+result.spawnError.trim().slice(0,160));
  }
  return t('Системный ввод HIDMaestro недоступен: '+stateText(rawStatus)+(details.length?' ('+details.join(' · ')+')':'')+'. Проверьте журнал LINK и состояние DeviceHost.',
    'HIDMaestro system input is unavailable: '+stateText(rawStatus)+(details.length?' ('+details.join(' · ')+')':'')+'. Check the LINK log and DeviceHost state.');
}

// Formats DeviceHost failure diagnostics (backendCode, exit code, signal,
// stderr/spawn error) for the devices tab and the reconnect status line.
export function backendFailureText(failure){
  if(!failure||typeof failure!=='object')return '';
  const details=[];
  const code=typeof failure.backendCode==='string'&&failure.backendCode?failure.backendCode
    :(typeof failure.detail==='string'&&failure.detail?failure.detail
      :(typeof failure.reason==='string'&&failure.reason?failure.reason:''));
  if(code)details.push(t('код: ','code: ')+code);
  if(Number.isInteger(failure.exitCode))details.push(t('код выхода: ','exit code: ')+failure.exitCode);
  else if(typeof failure.signal==='string'&&failure.signal)details.push(t('сигнал: ','signal: ')+failure.signal);
  if(typeof failure.stderr==='string'&&failure.stderr.trim()){
    details.push(t('stderr: ','stderr: ')+failure.stderr.replace(/\s+/g,' ').trim().slice(-200));
  }else if(typeof failure.spawnError==='string'&&failure.spawnError.trim()){
    details.push(t('ошибка запуска: ','launch error: ')+failure.spawnError.trim().slice(0,160));
  }
  return details.join(' · ');
}

export function deviceHostReconnectMessage(result){
  if(!result||typeof result!=='object')return t('Нет ответа от приложения. Повторите попытку.','No response from the app. Try again.');
  const backend=result.backend&&typeof result.backend==='object'?result.backend:null;
  const driver=backend&&typeof backend.driver==='string'?backend.driver:'';
  if(result.ok===true){
    if(driver==='AVAILABLE')return t('DeviceHost переподключён: системный ввод доступен (AVAILABLE).','DeviceHost reconnected: system input is available (AVAILABLE).');
    if(driver==='NOT_ELEVATED')return t('DeviceHost переподключён, но требуются права администратора (NOT_ELEVATED).','DeviceHost reconnected, but administrator rights are required (NOT_ELEVATED).');
    if(driver==='NEEDS_INSTALL')return t('DeviceHost переподключён: драйвер HIDMaestro не установлен (NEEDS_INSTALL).','DeviceHost reconnected: the HIDMaestro driver is not installed (NEEDS_INSTALL).');
    return t('DeviceHost переподключён.','DeviceHost reconnected.');
  }
  if(result.code==='BUSY')return t('Нельзя переподключить DeviceHost: уже выполняется операция или активно виртуальное устройство.','Cannot reconnect DeviceHost: an operation is already running or a virtual device is active.');
  const failure={...result};
  if(backend&&backend.failure&&typeof backend.failure==='object'){
    for(const key of ['backendCode','status','reason','exitCode','signal','stderr','spawnError']){
      if(failure[key]===undefined&&backend.failure[key]!==undefined)failure[key]=backend.failure[key];
    }
  }
  if(!failure.status&&driver)failure.status=driver;
  return systemInputErrorMessage(failure);
}

export function playPanel({$,state,api,toast,choose,view,visible,invite,gameView,createRoom,joinRoom}){
  let snapshot={peers:[],sharing:false},armed='',disarm=null,accepted='',controller=null,busy=false;
  let seatToken='',capability='',seatRefusal=null,rosterKey='';
  let tab='session',askSentAt=0,askTimer=null,lastAskKey='',peopleKey='',hotkeyCapture=false;
  let driverBusy=false,driverNotice='';
  let hotkey={accelerator:'Shift+`',registered:false,reason:'uninitialized',presets:[...PLAY_HOTKEY_PRESETS],default:'Shift+`'};
  let backend={driver:'NEEDS_INSTALL',pad:'NEEDS_INSTALL',keyboard:'NEEDS_INSTALL',mouse:'NEEDS_INSTALL',helper:'UNAVAILABLE'};
  const btn=$('playBtn'),dialog=$('playDialog'),status=$('playStatus'),bar=$('playBar'),video=$('remoteVideo');
  const full=$('playFullscreen'),stage=$('streamStage'),ended=$('playEnded');
  let hideTimer,manual=false,returnView=false,resuming=false,checkQueued=false;
  const paused=t('Пауза','Paused');
  const resume=$('playResume'),pauseButton=$('playPause');
  const modes=[...$('playMode').querySelectorAll('input')];
  const mode=()=>modes.find(input=>input.checked&&!input.disabled)?.value;
  const stopButton=$('playStop'),preview=$('playPreview'),large=$('playLarge');
  $('playStartLarge').querySelector('span').textContent=t('Сразу на весь экран','Start in full screen');
  function showPreview(ready){
    // Use only the already visible remote video. Never clone or stop the shared track.
    const track=ready?video.srcObject?.getVideoTracks()[0]:null;
    preview.hidden=!track;
    if(!track)preview.srcObject=null;
    else if(preview.srcObject?.getVideoTracks()[0]!==track){
      preview.muted=true;
      preview.srcObject=new MediaStream([track]);
      preview.play().catch(()=>{if(preview.srcObject?.getVideoTracks()[0]===track)preview.hidden=true;});
    }
    $('playStartLarge').hidden=!ready||!!document.fullscreenElement||!document.fullscreenEnabled;
  }
  for(const button of [pauseButton,$('playStop')])button.onpointerdown=e=>e.preventDefault();
  pauseButton.onclick=()=>suspend('manual');
  resume.onclick=()=>{
    if(host()){choose();return;}
    manual=false;
    if(!watching()){returnView=true;view(state.session?.hostId);}
    stageChanged();
  };
  function showBar(){
    clearTimeout(hideTimer);bar.classList.remove('play-quiet');
    if(armed)hideTimer=setTimeout(()=>bar.classList.add('play-quiet'),2700);
  }
  function fullscreenLabel(){
    const largeView=document.fullscreenElement===stage;
    full.querySelector('span').textContent=largeView?t('В окно','Windowed'):t('На весь экран','Full screen');
    full.setAttribute('aria-pressed',String(largeView));
    full.title=full.querySelector('span').textContent+' (F)';
    full.querySelector('path').setAttribute('d',largeView?'M8 3v5H3m18 0h-5V3M3 16h5v5m8 0v-5h5':'M8 3H3v5m13-5h5v5M3 16v5h5m13-5h5v-5');
  }
  document.addEventListener('fullscreenchange',()=>{fullscreenLabel();showBar();});
  stage.addEventListener('pointermove',e=>{
    if(armed&&e.clientY-stage.getBoundingClientRect().top<40)showBar();
  });
  bar.addEventListener('pointerenter',showBar);
  $('playAgain').onclick=()=>{ended.hidden=true;show('session');};
  $('playDismiss').onclick=()=>{ended.hidden=true;};
  fullscreenLabel();
  // The IPC snapshot carries the backend-resolved role. The UI only uses it
  // to choose layout; every privileged action is authorized again in main.
  const host=()=>{
    const role=snapshot.role&&snapshot.role!=='none'?snapshot.role:'';
    if(role)return role==='host';
    return state.session?.role==='host';
  };
  const inRoom=()=>!!state.session?.direct&&!state.session?.groupVoice;
  const access=()=>panelAccess({hasPlayApi:!!api.play,platform:state.environment?.platform||'',direct:inRoom(),
    groupVoice:!!state.session?.groupVoice,controlLost:!!state.controlLost});
  const enabled=()=>access().button;
  const showable=()=>access().showable;
  const roomView=()=>inRoom()||(!!snapshot.role&&snapshot.role!=='none'&&(snapshot.peers?.length||0)>0);
  const players=()=>snapshot.peers.filter(s=>state.peers.some(p=>p.id===s.peer));
  const person=id=>state.peers.find(p=>p.id===id)?.name||t('Участник','Participant');
  const active=()=>players().filter(s=>s.grant);
  const local=()=>!host()&&active().find(s=>s.peer===state.session?.hostId);
  const watching=()=>visible()&&state.selectedPeerId===state.session?.hostId&&!video.hidden&&video.videoWidth>0&&
    video.srcObject?.getVideoTracks().some(track=>track.readyState==='live'&&!track.muted)&&!video.paused&&!video.ended;

  // ---- Tabs: «Игровая сессия», «Мои устройства», «Участники» ----
  const tabs=[['session','playTabSession','playSessionPane'],['devices','playTabDevices','playDevicesPane'],['people','playTabPeople','playPeoplePane']];
  function setTab(name,focus=false){
    if(!tabs.some(([id])=>id===name))name='session';
    tab=name;
    for(const [id,tabId,paneId] of tabs){
      const on=id===tab,tb=$(tabId),pane=$(paneId);
      tb.setAttribute('aria-selected',String(on));tb.tabIndex=on?0:-1;
      pane.hidden=!on;
    }
    if(focus)$(tabs.find(([id])=>id===tab)[1]).focus();
    if(tab==='devices'){try{picker.refreshDevices();}catch{}drawHotkey();updateDevicesStatus();}
    if(tab==='people')refreshPeople();
  }
  tabs.forEach(([id,tabId],index)=>{
    const el=$(tabId);
    el.onclick=()=>setTab(id);
    el.onkeydown=e=>{
      if(!e.isTrusted)return;
      let next=-1;
      if(e.key==='ArrowRight')next=(index+1)%tabs.length;
      else if(e.key==='ArrowLeft')next=(index-1+tabs.length)%tabs.length;
      else if(e.key==='Home')next=0;
      else if(e.key==='End')next=tabs.length-1;
      if(next<0)return;
      e.preventDefault();setTab(tabs[next][0],true);
    };
  });

  const hotkeyText=(accelerator,en=language==='en')=>hotkeyLabel(accelerator,en);
  const hotkeyState=()=>snapshot.hotkey||hotkey;
  function drawHotkey(message=''){
    const select=$('playHotkey'),statusEl=$('playHotkeyStatus'),capture=$('playHotkeyCapture');
    if(!select||!statusEl)return;
    const current=hotkey.accelerator;
    const presets=[...(hotkey.presets||PLAY_HOTKEY_PRESETS)];
    if(!presets.includes(current))presets.push(current);
    const entries=presets.map(value=>[value,hotkeyText(value)]);
    const same=select.options.length===entries.length&&entries.every(([value,label],i)=>select.options[i].value===value&&select.options[i].text===label);
    if(!same){
      const previous=select.value;
      select.replaceChildren(...entries.map(([value,label])=>new Option(label,value)));
      select.value=entries.some(([value])=>value===current)?current:(entries.some(([value])=>value===previous)?previous:entries[0][0]);
    }
    select.value=current;
    select.disabled=hotkeyCapture;
    if(capture){
      capture.textContent=hotkeyCapture?t('Нажмите сочетание… (Esc — отмена)','Press a combination… (Esc cancels)'):t('Назначить сочетание','Assign combination');
      capture.setAttribute('aria-pressed',String(hotkeyCapture));
    }
    if(message){statusEl.textContent=message;return;}
    const label=hotkeyText(current);
    let text;
    if(hotkey.reason==='ok'||hotkey.registered){
      text=t('Активна: '+label+'. Открывает и закрывает панель и не запускает показ.','Active: '+label+'. Opens and closes the panel and never starts sharing.');
    }else if(hotkey.reason==='conflict'){
      text=t('Сочетание '+label+' занято другой программой. Выберите другое сочетание.','The '+label+' shortcut is in use by another app. Choose another combination.');
    }else if(hotkey.reason==='invalid'){
      text=t('Это сочетание нельзя назначить. Нужны Ctrl, Alt или Shift и клавиша; Ctrl + Shift + F9 остаётся аварийной остановкой.','This combination cannot be assigned. Use Ctrl, Alt or Shift with a key; Ctrl + Shift + F9 stays reserved for emergency stop.');
    }else if(hotkey.reason==='overlay'){
      text=t('Пока открыт оверлей в игре, клавишей управляет он. Панель в LINK доступна кнопкой «Играть вместе».','While the in-game overlay is active it owns the shortcut. Use the Play together button for this panel.');
    }else if(hotkey.reason==='unavailable'){
      text=t('Глобальная клавиша недоступна в этой среде. Откройте панель кнопкой «Играть вместе».','The global shortcut is unavailable here. Open the panel with the Play together button.');
    }else{
      text=t('Клавиша ещё не зарегистрирована.','The shortcut has not been registered yet.');
    }
    if(statusEl.textContent!==text)statusEl.textContent=text;
  }
  async function applyHotkey(accelerator){
    const result=await command({op:'hotkey',accelerator});
    if(result&&typeof result==='object'){
      hotkey={...hotkey,...result};
      if(result.ok){try{localStorage.setItem('craftlink.play.hotkey.v1',hotkey.accelerator);}catch{}}
    }
    drawHotkey();
  }
  $('playHotkey').onchange=()=>{void applyHotkey($('playHotkey').value);};
  $('playHotkeyCapture').onclick=()=>{hotkeyCapture=!hotkeyCapture;drawHotkey();};
  document.addEventListener('keydown',e=>{
    if(!hotkeyCapture)return;
    if(!e.isTrusted)return;
    e.preventDefault();e.stopPropagation();
    if(e.code==='Escape'){hotkeyCapture=false;drawHotkey();return;}
    const accelerator=hotkeyFromEvent(e);
    if(!accelerator){drawHotkey(t('Нужно сочетание с Ctrl, Alt или Shift. Esc — отмена.','Use Ctrl, Alt or Shift with a key. Esc cancels.'));return;}
    hotkeyCapture=false;void applyHotkey(accelerator);
  },true);

  let clockTimer,recoveryTimer,recoveryDeadline=0;
  function recoveryClock(s){
    clearTimeout(recoveryTimer);
    recoveryDeadline=s?.cause==='network'&&s.recoveryMs>0?performance.now()+s.recoveryMs:0;
    if(!recoveryDeadline)return;
    const tick=()=>{
      if(local()?.grant!==s.grant||local()?.cause!=='network')return;
      const seconds=Math.max(0,Math.ceil((recoveryDeadline-performance.now())/1000));
      $('playDetail').textContent=t('Задержка сети · осталось '+seconds+' с','Network delay · '+seconds+'s left');
      if(seconds>0)recoveryTimer=setTimeout(tick,Math.max(60,recoveryDeadline-performance.now()-(seconds-1)*1000+5));
    };
    tick();
  }
  function offerClock(offer){
    clearTimeout(clockTimer);
    const clock=$('playClock');
    clock.hidden=!offer||!Number.isFinite(offer.offerMs);
    if(clock.hidden)return;
    const end=performance.now()+offer.offerMs;
    const tick=()=>{
      const left=Math.max(0,Math.ceil((end-performance.now())/1000));
      const text=t('Осталось '+left+' с',left+'s left');
      clock.textContent=text;
      clock.classList.toggle('urgent',left<=5);
      $('playReview').textContent=t('Открыть приглашение','Open invitation')+' · '+left+t(' с','s');
      if(left>0)clockTimer=setTimeout(tick,Math.max(50,end-performance.now()-(left-1)*1000+5));
    };
    tick();
  }
  const command=async raw=>{try{return await api.play(raw);}catch{return false;}};
  function stop(s,op='stop',reason='stopped'){
    if(!s)return;
    if(s.grant===accepted)disarmSurface();
    void command({op,peer:s.peer,channel:s.channel,grant:s.grant,reason});
  }
  function disarmSurface(keep=false){
    const wasActive=!!armed||!!accepted;
    disarm?.();disarm=null;armed='';
    $('playMini').hidden=true;$('playMini').replaceChildren();
    if(!keep){accepted='';manual=returnView=false;controller=null;}
    if(wasActive){showBar();if(!keep)gameView(null);}
  }
  function suspend(reason){
    const mine=local();
    if(!mine||mine.phase==='offered')return;
    if(!mine.retain||!['view','focus','manual'].includes(reason))return stop(mine,'stop',reason);
    if(reason==='manual')manual=true;
    if(reason==='view'&&!manual)returnView=true;
    disarmSurface(true);
    if(mine.phase!=='paused')void command({op:'pause',peer:mine.peer,grant:mine.grant});
    refresh();
  }
  function editing(){
    return !!document.querySelector('dialog[open]')||
      !!document.activeElement?.closest('input,textarea,select,[contenteditable="true"]');
  }
  function checkReturn(){
    checkQueued=false;
    const s=local();
    if(!s||s.phase!=='paused'||!s.retain||s.grant!==accepted||manual||resuming||
        !enabled()||!visible()||!document.hasFocus()||editing()||s.cause==='screen')return;
    if(returnView&&state.selectedPeerId!==s.peer&&!state.selectedPeerId&&state.peers.some(p=>p.id===s.peer&&p.sharing)){
      returnView=false;view(s.peer);return;
    }
    if(!watching()||!['guest','network'].includes(s.cause))return;
    resuming=true;
    void command({op:'resume',peer:s.peer,grant:s.grant,round:s.round}).finally(()=>{resuming=false;});
  }
  function stageChanged(){
    if(checkQueued||!accepted)return;
    const s=local();
    if(s?.phase!=='paused')return;
    checkQueued=true;queueMicrotask(checkReturn);
  }
  function leaveView(explicit){
    if(!accepted)return;
    if(explicit)manual=true;
    else if(!manual)returnView=true;
    suspend('view');
  }
  function viewSelected(id){
    if(!accepted)return;
    if(id!==state.session?.hostId){suspend('manual');return;}
    if(!['network','await'].includes(local()?.cause))manual=false;
    returnView=false;stageChanged();
  }
  function release(reason='stopped'){
    const s=local();if(s&&s.phase!=='offered')stop(s,'stop',reason);
    disarmSurface();
  }
  const chip=s=>s.cause==='network'?t('Задержка сети','Network delay'):s.phase==='paused'?paused:s.phase==='active'?t('Управляет','Playing'):s.phase==='offered'?t('Ждём ответа','Invited'):t('Ожидание игры','Waiting for game');
  function selectOptions(el,entries){
    if(el.options.length===entries.length&&entries.every(([key,label],i)=>el.options[i].value===key&&el.options[i].text===label))return;
    const previous=el.value;
    el.replaceChildren(...entries.map(([value,label])=>new Option(label,value)));
    if(entries.some(([value])=>value===previous))el.value=previous;
  }
  async function checkSeats(){
    const token=state.playToken;
    if(!token||!host())return;
    if(seatToken!==token){capability='';seatRefusal=null;}
    seatToken=token;
    // RP-07: no legacy helper seat probe. The backend always returns a typed
    // system-input refusal (NEEDS_INSTALL or v2 runtime not connected).
    const value=await command({op:'seats',token});
    if(token!==state.playToken||!dialog.open)return;
    seatRefusal=value&&typeof value==='object'&&value.ok===false?value:null;
    capability=seatRefusal?'system':value==='turn'||Number.isInteger(value)?'yes':value==='unsupported'?'unsupported':'device';
    refresh();
  }
  const picker=controllerPicker($,t,selectOptions);

  // ---- Personal devices / backend status (always available) ----
  async function init(){
    if(!api.play)return;
    let stored='';
    try{stored=localStorage.getItem('craftlink.play.hotkey.v1')||'';}catch{}
    try{
      let result=await api.play(stored?{op:'hotkey',accelerator:stored}:{op:'hotkey'});
      if(result&&typeof result==='object'){
        hotkey={...hotkey,...result};
        if(stored&&result.reason==='invalid'){
          try{localStorage.removeItem('craftlink.play.hotkey.v1');}catch{}
          result=await api.play({op:'hotkey'});
          if(result&&typeof result==='object')hotkey={...hotkey,...result};
        }
      }
    }catch{}
    await refreshStatus(true);
  }
  function applyBackend(next){
    if(!next||typeof next!=='object')return;
    const hasProbe=Object.hasOwn(next,'driverProbe');
    backend={...backend,...next};
    if(!hasProbe)delete backend.driverProbe;
  }
  async function refreshStatus(fresh=false){
    try{
      const value=await api.play(fresh?{op:'driver-probe'}:{op:'status'});
      if(value&&typeof value==='object'){
        if(value.hotkey)hotkey={...hotkey,...value.hotkey};
        if(value.backend)applyBackend(value.backend);
      }
    }catch{}
    drawHotkey();updateDevicesStatus();refreshDevicesTab();
  }
  const driverProbeState=()=>typeof backend.driverProbe==='string'&&backend.driverProbe?backend.driverProbe:backend.driver;
  function driverInstalled(){const state=driverProbeState();return state==='READY'||state==='AVAILABLE';}
  function driverActionMessage(action,result){
    if(!result||typeof result!=='object')return t('Нет ответа от приложения. Повторите попытку.','No response from the app. Try again.');
    if(result.code==='UAC_CANCELLED'||result.code==='CONSENT_DECLINED')return action==='install'
      ?t('Установка отменена: запрос прав администратора (UAC) отклонён.','Installation cancelled: the administrator (UAC) prompt was declined.')
      :t('Удаление отменено: запрос прав администратора (UAC) отклонён.','Removal cancelled: the administrator (UAC) prompt was declined.');
    if(result.code==='BUSY')return t('Операция уже выполняется. Подождите.','An operation is already in progress. Please wait.');
    if(result.code==='INTEGRITY_MISMATCH')return t('Файлы установщика изменены после сборки LINK. Операция отменена; переустановите LINK из официального источника.','Installer files changed after the LINK build. The operation was cancelled; reinstall LINK from the official source.');
    if(result.code==='INSTALLER_MISSING')return t('Установщик HIDMaestro не найден в сборке. Переустановите LINK.','The HIDMaestro installer is missing from this build. Reinstall LINK.');
    if(result.code==='UNSUPPORTED')return t('Установка драйвера доступна только в Windows.','Driver installation is available on Windows only.');
    if(result.code==='TIMEOUT')return t('Операция не завершилась вовремя. Проверьте драйвер и повторите попытку.','The operation did not finish in time. Check the driver and try again.');
    if(action==='install'){
      if(result.ok&&result.status==='READY')return result.details?.gameInputSvcChanged===false
        ?t('Системный ввод установлен: HIDMaestro READY. GameInputSvc не изменялась.','System input installed: HIDMaestro READY. GameInputSvc was not changed.')
        :t('Системный ввод установлен: HIDMaestro READY.','System input installed: HIDMaestro READY.');
      if(result.code==='NOT_APPROVED')return t('Установка отклонена: не пройдены обязательные проверки установщика.','Installation refused: installer safety gates were not passed.');
      return t('Не удалось установить драйвер HIDMaestro. Проверьте права администратора и повторите попытку.','Could not install the HIDMaestro driver. Check administrator rights and try again.');
    }
    if(result.ok&&result.status==='NEEDS_INSTALL')return t('Драйвер HIDMaestro удалён. Системный ввод: Не установлен (NEEDS_INSTALL).','HIDMaestro driver removed. System input: Not installed (NEEDS_INSTALL).');
    return t('Не удалось удалить драйвер HIDMaestro. Проверьте права администратора и повторите попытку.','Could not remove the HIDMaestro driver. Check administrator rights and try again.');
  }
  async function runDriverAction(action){
    if(driverBusy||!api.play)return;
    // Explicit local confirmation for both actions, not only uninstall: the
    // installer is a self-signed HIDMaestro driver with a machine-wide test
    // certificate, so a click must be a conscious decision before UAC.
    const confirmText=action==='uninstall'
      ?t('Удалить драйвер HIDMaestro? Потребуется подтверждение прав администратора (UAC). Системный ввод станет недоступен.','Remove the HIDMaestro driver? Administrator (UAC) confirmation is required. System input will become unavailable.')
      :t('Установить системный драйвер HIDMaestro? Он создаёт виртуальные клавиатуру, мышь и геймпад; LINK добавит тестовый сертификат HIDMaestro в системное хранилище доверия. Потребуется подтверждение прав администратора (UAC).','Install the HIDMaestro system driver? It creates virtual keyboard, mouse and gamepad devices; LINK will add the HIDMaestro test certificate to the system trust store. Administrator (UAC) confirmation is required.');
    if(typeof window.confirm==='function'&&!window.confirm(confirmText))return;
    driverBusy=true;
    driverNotice=action==='install'
      ?t('Запуск установки… Подтвердите запрос прав администратора (UAC).','Starting installation… Confirm the administrator (UAC) prompt.')
      :t('Удаление драйвера… Подтвердите запрос прав администратора (UAC).','Removing the driver… Confirm the administrator (UAC) prompt.');
    status.textContent=driverNotice;
    refresh();
    let result=null;
    try{result=await api.play({op:action==='install'?'driver-install':'driver-uninstall'});}catch{result=null;}
    if(result&&typeof result==='object'&&result.backend&&typeof result.backend==='object')applyBackend(result.backend);
    driverBusy=false;
    driverNotice=driverActionMessage(action,result);
    if(result&&typeof result==='object'&&result.runtime&&result.runtime.ok===false){
      const detail=backendFailureText(result.runtime);
      driverNotice+=' '+t('DeviceHost не подключён'+(detail?': '+detail:'')+'. Нажмите «Переподключить DeviceHost».',
        'DeviceHost is not connected'+(detail?': '+detail:'')+'. Select “Reconnect DeviceHost”.');
    }
    status.textContent=driverNotice;
    await refreshStatus(true);
    refresh();
  }
  async function runReconnect(){
    if(driverBusy||!api.play)return;
    driverBusy=true;
    driverNotice=t('Переподключение DeviceHost…','Reconnecting DeviceHost…');
    status.textContent=driverNotice;
    refresh();
    let result=null;
    try{result=await api.play({op:'devicehost-reconnect'});}catch{result=null;}
    if(result&&typeof result==='object'&&result.backend&&typeof result.backend==='object')applyBackend(result.backend);
    driverBusy=false;
    driverNotice=deviceHostReconnectMessage(result);
    status.textContent=driverNotice;
    await refreshStatus(false);
    if(dialog.open&&host())void checkSeats();
    refresh();
  }
  function updateDevicesStatus(){
    let devices=null;
    try{devices=picker.deviceSnapshot();}catch{}
    const set=(id,text)=>{const el=$(id);if(el&&el.textContent!==text)el.textContent=text;};
    const pads=devices?.pads?.length||0;
    set('playPadStatus',t('Системный ввод: '+stateText(backend.pad)+' · '+(pads?t('найдено геймпадов: '+pads,'controllers found: '+pads):t('геймпад не найден','no controller found')),
      'System input: '+stateText(backend.pad)+' · '+(pads?'controllers found: '+pads:'no controller found')));
    set('playKeyboardStatus',t('Системный ввод: '+stateText(backend.keyboard)+' · локальная проверка — в «Проверке и настройке»',
      'System input: '+stateText(backend.keyboard)+' · local test in Test and customize'));
    set('playMouseStatus',t('Системный ввод: '+stateText(backend.mouse)+' · в игре — только по разрешению ведущего',
      'System input: '+stateText(backend.mouse)+' · in game only with host permission'));
    // Until the read-only installer probe has completed (driverProbed=false)
    // the state is unknown: show "checking" and never offer the install button
    // on the fallback NEEDS_INSTALL cache.
    const probeKnown=backend.driverProbed!==false;
    const probeState=probeKnown?driverProbeState():'CHECKING';
    const inputState=probeKnown?backend.pad:'CHECKING';
    set('playDriverStatus',t('HIDMaestro: драйвер '+stateText(probeState)+'; системный ввод '+stateText(inputState)+'. Готовность системного ввода определяется DeviceHost и драйвером; старый оконный ввод удалён.',
      'HIDMaestro: driver '+stateText(probeState)+'; system input '+stateText(inputState)+'. System input readiness is reported by DeviceHost and the driver; legacy window input was removed.'));
    const installable=probeKnown&&probeState==='NEEDS_INSTALL',installed=probeKnown&&driverInstalled();
    const setup=$('playDriverSetup');
    if(setup)setup.hidden=!(installable||installed);
    const installButton=$('playDriverInstall'),uninstallButton=$('playDriverUninstall'),inlineButton=$('playDriverInstallSession');
    const reconnectButton=$('playDeviceHostReconnect'),reconnectSession=$('playDeviceHostReconnectSession');
    if(installButton)installButton.hidden=!installable;
    if(inlineButton)inlineButton.hidden=!installable;
    if(uninstallButton)uninstallButton.hidden=!installed;
    if(reconnectButton)reconnectButton.hidden=!installed;
    if(reconnectSession)reconnectSession.hidden=!installed;
    for(const button of [installButton,uninstallButton,inlineButton,reconnectButton,reconnectSession])if(button)button.disabled=driverBusy||!api.play;
    const setupTitle=$('playDriverSetupTitle'),setupDetail=$('playDriverSetupDetail');
    if(setupTitle)setupTitle.textContent=installable?t('Системный ввод HIDMaestro не установлен','HIDMaestro system input is not installed'):
      installed?t('Системный ввод HIDMaestro установлен','HIDMaestro system input is installed'):'';
    const failure=backend.failure&&typeof backend.failure==='object'?backend.failure:null;
    const failureText=backendFailureText(failure);
    if(setupDetail)setupDetail.textContent=installable
      ?t('Установка запустит проверенный установщик с запросом прав администратора (UAC). Драйвер не меняет службу GameInputSvc. После установки запустите CRAFTCODE LINK от имени администратора.','Installation runs the verified installer with an administrator (UAC) prompt. The driver does not change the GameInputSvc service. After installation, start CRAFTCODE LINK as administrator.')
      :installed?inputState==='AVAILABLE'||inputState==='MOCK'
        ?t('Драйвер и системный ввод готовы. При необходимости драйвер можно удалить штатным деинсталлятором.','The driver and system input are ready. The driver can be removed with the bundled uninstaller if needed.')
        :inputState==='NOT_ELEVATED'
          ?t('Драйвер готов (READY). Для системного ввода запустите CRAFTCODE LINK от имени администратора; драйвер можно удалить штатным деинсталлятором.','The driver is ready (READY). Start CRAFTCODE LINK as administrator for system input; the driver can be removed with the bundled uninstaller if needed.')
          :failureText
            ?t('Драйвер готов (READY). DeviceHost не подключён: '+failureText+'. Нажмите «Переподключить DeviceHost»; драйвер можно удалить штатным деинсталлятором.','The driver is ready (READY). DeviceHost is not connected: '+failureText+'. Select “Reconnect DeviceHost”; the driver can be removed with the bundled uninstaller if needed.')
            :t('Драйвер готов (READY), но DeviceHost не подключён. Нажмите «Переподключить DeviceHost»; драйвер можно удалить штатным деинсталлятором.','The driver is ready (READY), but DeviceHost is not connected. Select “Reconnect DeviceHost”; the driver can be removed with the bundled uninstaller if needed.'):'';
    const actionStatus=$('playDriverActionStatus');
    if(actionStatus&&actionStatus.textContent!==driverNotice)actionStatus.textContent=driverNotice;
    set('playHelperStatus',backend.helper==='AVAILABLE'?t('Доступен (только оверлей и горячая клавиша)','Available (overlay and shortcut only)'):
      t('Недоступен (Unavailable) — помощник оверлея LINK не найден','Unavailable — LINK overlay helper was not found'));
    set('playDiagRole',host()?t('ведущий игры','game host'):roomView()?t('гость','guest'):t('вне комнаты','not in a room'));
    set('playDiagPeers',String(snapshot.peers?.length||0));
    set('playDiagLink',snapshot.peers?.length?t('каналов: '+snapshot.peers.length+' · с ходом: '+snapshot.peers.filter(s=>s.grant).length,
      'channels: '+snapshot.peers.length+' · with a turn: '+snapshot.peers.filter(s=>s.grant).length):t('нет активного канала (до выбора игры)','no active channel yet (before choosing a game)'));
    const overlayKey=overlayFallbackKey(snapshot.overlay);
    set('playDiagOverlay',overlayKey==='unavailable'?t('недоступен','unavailable'):overlayKey==='hotkey'?t('клавиша занята','shortcut in use'):
      snapshot.overlay==='ready'?t('готов','ready'):t('не открыт','not open'));
    const overlay=$('playOverlayInfo');
    if(overlay){
      const selected=host()&&roomView()&&snapshot.sharing&&state.sharing&&state.playToken;
      overlay.hidden=!selected;
      overlay.querySelector('span').textContent=overlayKey==='hotkey'?t('Клавиша оверлея занята другой программой. Назначайте управление здесь.','The overlay shortcut is in use by another app. Assign controls here.'):
        overlayKey==='unavailable'?t('Оверлей недоступен. Назначайте управление здесь.','Overlay unavailable. Assign controls here.'):
        t('Оверлей в игре','In-game overlay');
      const kbd=overlay.querySelector('kbd');
      kbd.hidden=!!overlayKey;kbd.textContent=hotkeyText(hotkeyState().accelerator);
    }
  }
  function refreshDevicesTab(){
    try{if(tab==='devices')picker.refreshDevices();}catch{}
  }

  // ---- Participants tab ----
  function refreshPeople(){
    const listEl=$('playPeopleList');if(!listEl)return;
    const isHost=host();
    const hint=$('playPeopleHint');
    const hintText=isHost?
      t('Вы ведущий игры: назначайте игрока, место и права на вкладке «Игровая сессия». Участники не получают управление автоматически.','You are the game host: assign a player, seat and permissions in the Game session tab. Participants never get control automatically.'):
      t('Управление выдаёт ведущий игры. Вы подтверждаете ход на вкладке «Игровая сессия». Права не даются автоматически.','The game host offers control. You confirm a turn in the Game session tab. Control is never granted automatically.');
    if(hint&&hint.textContent!==hintText)hint.textContent=hintText;
    const meId=state.session?.selfId;
    const rows=state.peers.map(p=>{
      const isMe=p.id===meId;
      const s=snapshot.peers.find(entry=>entry.peer===p.id)||null;
      const roomHost=state.session?.role==='host'&&isMe;
      return {id:p.id,name:p.name||t('Участник','Participant'),isMe,roomHost,s,
        phase:s&&s.grant?chip(s):'',perms:s&&s.grant?permissionChips(s.mode):[],asked:!!(s&&s.askMs>0),updateRequired:!!s?.updateRequired};
    });
    $('playPeopleEmpty').hidden=rows.length>0;
    $('playPeopleEmpty').textContent=rows.length?'':t('В комнате пока только вы. Пригласите друга, чтобы предложить ход.','Only you are in the room. Invite a friend to offer a turn.');
    const key=JSON.stringify([isHost,snapshot.sharing,rows.map(r=>[r.id,r.name,r.isMe,r.roomHost,r.s?.grant,r.phase,r.s?.slot,r.s?.mode,r.asked])]);
    if(key===peopleKey)return;
    peopleKey=key;
    const focused=document.activeElement?.closest?.('#playPeopleList button');
    const focusKey=focused?focused.dataset.action+'/'+focused.dataset.peer:null;
    listEl.replaceChildren();
    for(const r of rows){
      const row=document.createElement('div');row.className='play-person';
      const avatar=document.createElement('span');avatar.className='play-person-avatar';avatar.textContent=Array.from(r.name)[0]?.toUpperCase()||'•';avatar.setAttribute('aria-hidden','true');
      const info=document.createElement('div');info.className='play-person-info';
      const name=document.createElement('strong');name.textContent=r.name+(r.isMe?' '+t('(вы)','(you)'):'');name.dir='auto';
      const sub=document.createElement('span');sub.className='play-person-sub';
      const roleText=r.roomHost?t('Ведущий комнаты','Room host'):r.isMe?t('Вы','You'):t('Участник','Participant');
      sub.textContent=roleText+(r.s&&r.s.grant&&r.s.slot?' · P'+r.s.slot:'')+(r.phase?' · '+r.phase:'');
      info.append(name,sub);
      row.append(avatar,info);
      if(r.s&&r.s.grant){
        const perms=document.createElement('div');perms.className='play-perms';
        const names={pad:t('Геймпад','Controller'),keyboard:t('Клавиатура','Keyboard'),mouse:t('Мышь','Mouse')};
        for(const permission of r.perms){
          const chipEl=document.createElement('span');chipEl.className='play-perm';chipEl.dataset.on=String(permission.on);
          chipEl.textContent=names[permission.id];perms.append(chipEl);
        }
        row.append(perms);
      }
      if(r.asked){
        const ask=document.createElement('span');ask.className='play-perm play-ask-chip';ask.dataset.on='true';
        ask.textContent=t('Предлагает себя','Offered self');row.append(ask);
      }
      if(r.updateRequired){
        const warn=document.createElement('span');warn.className='play-perm play-ask-chip';warn.dataset.on='true';
        warn.textContent=t('Нужно обновить Remote Play','Update Remote Play required');row.append(warn);
      }
      if(isHost&&r.s&&r.s.channel){
        const action=document.createElement('button');action.type='button';action.className='button button-secondary play-person-action';
        if(r.s.grant){
          action.dataset.action='revoke';action.dataset.peer=r.id;action.textContent=t('Отозвать','Revoke');
          action.onclick=()=>stop(r.s);
        }else{
          action.dataset.action='offer';action.dataset.peer=r.id;action.textContent=t('Предложить ход','Offer a turn');
          action.disabled=!snapshot.sharing;
          action.onclick=()=>{
            setTab('session');
            const select=$('playPeer');
            if([...select.options].some(option=>option.value===r.s.channel)){select.value=r.s.channel;}
            const target=$('playOfferBtn').disabled?$('playChoose'):$('playOfferBtn');
            target.focus({preventScroll:true});
          };
        }
        row.append(action);
      }
      listEl.append(row);
    }
    if(focusKey){
      const restore=[...listEl.querySelectorAll('button')].find(button=>button.dataset.action+'/'+button.dataset.peer===focusKey);
      if(restore)restore.focus({preventScroll:true});
    }
  }

  // ---- Ask/self-offer (guest) ----
  function askLeftMs(){
    if(!askSentAt)return 0;
    return Math.max(0,30000-(performance.now()-askSentAt));
  }
  function stopAskClock(){clearInterval(askTimer);askTimer=null;}
  function startAskClock(){
    stopAskClock();
    askTimer=setInterval(()=>{
      if(!askSentAt||askLeftMs()<=0){askSentAt=0;stopAskClock();}
      if(dialog.open&&tab==='session'&&!host())refresh();
      else if(!askSentAt)stopAskClock();
    },500);
  }
  function drawGuestIdle(own){
    const text=$('playGuestIdleText'),askStatus=$('playAskStatus'),ask=$('playAskBtn');
    let message;
    if(own){
      message=own.phase==='paused'?t('Пауза · P'+own.slot+'. Закройте панель и вернитесь в игру, чтобы продолжить.','Paused · P'+own.slot+'. Close the panel and return to the game to resume.'):
        own.phase==='active'?t('Управление у вас · P'+own.slot+'. Закройте панель и вернитесь в игру.','You have control · P'+own.slot+'. Close the panel and return to the game.'):
        t('Подключение… P'+own.slot,'Connecting… P'+own.slot);
    }else if(!snapshot.sharing){
      message=t('Ведущий ещё не начал показ игры. Можно предложить себя — ведущий сам решит, когда и какое дать управление.','The host has not started sharing a game yet. You can offer yourself — the host decides when and what control to give.');
    }else{
      message=t('Сейчас вы только смотрите игру. Управление не передано. Можно предложить себя ведущему.','You are watching the game. Control is not granted. You can offer yourself to the host.');
    }
    if(text.textContent!==message)text.textContent=message;
    ask.hidden=!!own;ask.disabled=!!own;
    const left=askLeftMs();
    if(own)askStatus.textContent='';
    else if(askSentAt&&left>0){
      const value=t('Вы предложили себя ведущему. Ждём ответа · '+Math.ceil(left/1000)+' с','You offered yourself to the host. Waiting · '+Math.ceil(left/1000)+'s');
      if(askStatus.textContent!==value)askStatus.textContent=value;
    }else if(askStatus.textContent&&!askStatus.dataset.keep)askStatus.textContent='';
  }
  $('playAskBtn').onclick=async()=>{
    if(busy)return;
    busy=true;
    const ok=await command({op:'ask'});
    busy=false;
    askStatusClean();
    if(ok){askSentAt=performance.now();startAskClock();}
    refresh();
    if(!ok){const el=$('playAskStatus');el.dataset.keep='1';el.textContent=t('Не удалось предложить себя. Ведущий ещё не готов или связь не установлена.','Could not offer yourself yet. The host is not ready or the connection is not open.');}
  };
  function askStatusClean(){const el=$('playAskStatus');if(el){el.textContent='';delete el.dataset.keep;}}
  $('playGuestDevicesBtn').onclick=()=>setTab('devices',true);
  $('playNoRoomDevices').onclick=()=>setTab('devices',true);
  $('playCreateRoom').onclick=()=>{dialog.close();if(typeof createRoom==='function')createRoom();};
  $('playJoinRoom').onclick=()=>{dialog.close();if(typeof joinRoom==='function')joinRoom();};

  function refresh(){
    const list=players(),grants=active(),own=local(),isHost=host(),room=roomView();
    btn.hidden=!enabled();
    if(!enabled()||grants.length||(isHost?!snapshot.sharing:state.selectedPeerId!==state.session?.hostId))ended.hidden=true;
    btn.disabled=!!state.captureBusy||!state.ready;
    btn.classList.toggle('has-play',!!grants.length);
    btn.classList.toggle('has-ask',isHost&&snapshot.peers.some(s=>s.askMs>0));
    bar.hidden=!enabled()||!grants.length;
    bar.classList.toggle('is-playing',!!armed);
    full.hidden=!armed;
    const parked=isHost&&grants.length>0&&!snapshot.sharing;
    pauseButton.hidden=!armed||!own?.retain;
    resume.hidden=!parked&&(isHost||own?.phase!=='paused'||own.cause==='screen'||own.cause==='await'||
      (own.cause==='host'&&!manual&&watching()));
    resume.textContent=parked?t('Возобновить показ','Resume sharing'):
      watching()?t('Продолжить','Resume'):t('Вернуться в игру','Return to game');
    if(!bar.hidden){
      const onPause=own?.phase==='paused';
      const waiting=own?.phase==='offered';
      const who=own?person(own.peer):'';
      const why=own?.cause==='await'?t('Проверяем связь…','Checking connection…'):
        own?.cause==='network'?t('Задержка сети. Нажмите «Продолжить».','Network delay. Select Resume.'):
        own?.cause==='screen'?t('Ведущий остановил показ','Host stopped sharing'):
        own?.cause==='host'?t('Ждём возврата ведущего','Waiting for host'):t('Ваше место сохранено','Your seat is reserved');
      bar.dataset.state=parked||onPause?'paused':waiting?'offer':armed?'active':'waiting';
      const all=grants.map(s=>person(s.peer)+' · P'+s.slot+' · '+chip(s)).join(', ');
      const summary=grants.length>1?t('Игроки','Players')+' · '+grants.length:all;
      const label=parked?t('Показ на паузе','Sharing paused'):isHost?summary:
        onPause?paused+' · P'+own.slot:waiting?who+' · '+t('Приглашение на ход','Turn invitation'):
        armed?t('Ваш ход','Your turn')+' · P'+own.slot:t('Ждём ведущего','Waiting for host');
      const detail=parked?t('Выберите то же окно, чтобы сохранить места','Choose the same window to keep player seats'):
        onPause?why:waiting?'P'+own.slot+' · '+labels[own.mode]:'';
      if($('playState').textContent!==label)$('playState').textContent=label;
      $('playState').title=isHost?all:label;
      $('playDetail').hidden=!detail;
      if(own?.cause!=='network'||!recoveryDeadline)$('playDetail').textContent=detail;
      $('playReview').hidden=isHost||!waiting;
      stopButton.hidden=!isHost&&waiting;
      stopButton.querySelector('span').textContent=isHost?t('Остановить управление','Stop control'):t('Вернуть ход','Return turn');
      stopButton.querySelector('kbd').hidden=isHost;
      stopButton.title=isHost?'Ctrl + Shift + F9':'Esc';
      stopButton.setAttribute('aria-keyshortcuts',isHost?'Control+Shift+F9':'Escape');
    }
    stageChanged();
    if(!showable()){
      if(dialog.open)dialog.close();
      release();return;
    }
    drawHotkey();
    updateDevicesStatus();
    refreshPeople();
    if(!dialog.open)return;
    $('playNoRoom').hidden=room;
    if(!room){
      $('playHost').hidden=true;$('playGuest').hidden=true;$('playGuestIdle').hidden=true;
      // A manual IP room / group voice has state.session but no direct LINK
      // profile (inRoom()===false). Play together needs a direct room, so say
      // that instead of "you are not in a room" and never show dead
      // create/join buttons that would silently no-op while a session exists.
      const otherRoom=!!state.session&&!inRoom();
      $('playCreateRoom').hidden=otherRoom;$('playJoinRoom').hidden=otherRoom;
      $('playNoRoomText').textContent=otherRoom
        ?t('Играть вместе работает в комнате с профилем LINK. Вы сейчас в другой комнате — выйдите из неё, затем создайте комнату LINK или подключитесь к другу по карточке. Настройки устройств доступны здесь всегда.',
          'Play together works in a room with a LINK profile. You are in another room right now — leave it, then create a LINK room or connect to a friend by card. Device settings are always available here.')
        :t('Вы не в комнате. Создайте свою комнату или присоединитесь по приглашению — настройки устройств доступны здесь всегда.','You are not in a room. Create your own room or join with an invitation — device settings are always available here.');
      return;
    }
    $('playHost').hidden=!isHost;
    if(isHost){
      $('playGuest').hidden=true;$('playGuestIdle').hidden=true;
      const selected=snapshot.sharing&&state.sharing&&state.playToken;
      const parkedSeats=!selected&&grants.length>0;
      const asks=snapshot.peers.filter(s=>s.askMs>0);
      const askNames=asks.map(s=>person(s.peer));
      $('playAsks').hidden=!askNames.length;
      $('playAsks').textContent=askNames.length?t('Предлагают себя: '+askNames.join(', ')+'. Выберите игрока ниже.','Offered themselves: '+askNames.join(', ')+'. Choose a player below.'):'';
      $('playContext').textContent=parkedSeats?t('Места игроков сохранены','Player seats reserved'):
        !selected?t('Вы ведущий','You are hosting'):grants.length?t('Игроки и управление','Players and controls'):t('Выберите игрока и управление','Choose a player and controls');
      $('playIntro').hidden=!!selected;
      $('playIntro').textContent=parkedSeats?t('Выберите прежнее окно. При смене игры понадобится новое приглашение.','Select the same window. Switching games requires a new invitation.'):
        t('Запустите игру на своём ПК и выберите её окно. Друзья в комнате смогут смотреть. Вы решаете, кому предложить ход.','Start the game on your PC and select its window. Everyone in the room can watch. You choose who gets a turn.');
      $('playSourceLabel').textContent=selected?t('В эфире','Live'):t('Показ игры','Game sharing');
      $('playTarget').textContent=selected?state.shareTitle:parkedSeats?t('Показ на паузе','Sharing paused'):t('Окно не выбрано','No window selected');
      $('playTarget').title=$('playTarget').textContent;
      $('playChoose').textContent=selected?t('Сменить игру','Change game'):parkedSeats?t('Возобновить показ','Resume sharing'):t('Выбрать игру','Choose game');
      $('playChoose').classList.toggle('button-primary',!selected);
      $('playChoose').classList.toggle('button-secondary',!!selected);
      dialog.classList.toggle('game-selected',!!selected);
      $('playShortcuts').hidden=!selected&&!grants.length;
      const rows=$('playGrants');
      const order=JSON.stringify(grants.map(g=>[g.grant,g.phase,g.cause,person(g.peer)]));
      if(rosterKey!==order){
        rosterKey=order;
        const focused=[...rows.querySelectorAll('button')].indexOf(document.activeElement);
        rows.replaceChildren();
        for(const g of grants){
          const row=document.createElement('div'),seat=document.createElement('b'),name=document.createElement('strong');
          const info=document.createElement('div'),phase=document.createElement('span'),end=document.createElement('button');
          row.className='play-grant';row.dataset.phase=g.phase;
          seat.textContent='P'+g.slot;
          name.textContent=name.title=person(g.peer);name.dir='auto';
          phase.textContent=chip(g)+' · '+labels[g.mode];info.append(name,phase);
          end.textContent=t('Отозвать','Revoke');end.className='button button-secondary';
          end.setAttribute('aria-label',end.textContent+' · '+person(g.peer));
          end.onclick=()=>stop(g);row.append(seat,info,end);rows.append(row);
        }
        if(focused>=0)(rows.querySelectorAll('button')[focused]||$('playClose')).focus({preventScroll:true});
      }
      for(const [i,g] of grants.entries()){
        const line=rows.children[i]?.querySelector('span');
        if(!line)continue;
        const time=Number.isInteger(g.responseMs)?t(' · отклик '+g.responseMs+' мс',' · response '+g.responseMs+' ms'):'';
        line.textContent=chip(g)+' · '+labels[g.mode]+time;
      }
      const eligible=list.filter(p=>!p.grant);
      const verified=state.playToken===seatToken&&(capability==='yes'||capability==='system');
      const probeState=driverProbeState();
      const needsDriver=probeState==='NEEDS_INSTALL';
      const runtimeState=backend.driver;
      const refusalFailure=seatRefusal?{
        backendCode:typeof seatRefusal.backendCode==='string'&&seatRefusal.backendCode!==runtimeState?seatRefusal.backendCode:'',
        exitCode:seatRefusal.exitCode,signal:seatRefusal.signal,stderr:seatRefusal.stderr,spawnError:seatRefusal.spawnError,
      }:null;
      const refusalDetails=backendFailureText(refusalFailure);
      const refusalCode=refusalDetails?' ('+refusalDetails+')':'';
      const stateSummary=needsDriver?stateText('NEEDS_INSTALL')
        :(probeState==='READY'&&runtimeState!=='AVAILABLE'&&runtimeState!=='READY'
          ?t('драйвер установлен (READY), системный ввод: '+stateText(runtimeState)+refusalCode,'driver installed (READY), system input: '+stateText(runtimeState)+refusalCode)
          :stateText(runtimeState)+refusalCode);
      const nextStep=needsDriver?t('Установите драйвер кнопкой ниже.','Install the driver with the button below.')
        :runtimeState==='NOT_ELEVATED'?t('Запустите CRAFTCODE LINK от имени администратора.','Start CRAFTCODE LINK as administrator.')
        :runtimeState==='AVAILABLE'||runtimeState==='READY'||runtimeState==='MOCK'
          ?(seatRefusal&&seatRefusal.detail==='V2_RUNTIME_NOT_CONNECTED'
            ?t('Системный ввод готов; подключите гостя с совместимой версией LINK.','System input is ready; connect a guest with a compatible LINK build.')
            :t('Оконный ввод удалён; обновите Remote Play на обоих ПК.','Window input was removed; update Remote Play on both PCs.'))
          :t('Проверьте журнал LINK и состояние DeviceHost.','Check the LINK log and DeviceHost state.');
      const systemText=capability==='system'?t('Системный ввод HIDMaestro: '+stateSummary+'. '+nextStep,
        'HIDMaestro system input: '+stateSummary+'. '+nextStep):null;
      const reason=state.playToken===seatToken?(systemText||reasons[capability]):null;
      $('playSupport').textContent=selected&&(capability==='system'||!verified)?(reason||t('Проверяем совместимость окна…','Checking window compatibility…')):'';
      $('playSupport').hidden=!$('playSupport').textContent;
      const inlineInstall=$('playDriverInstallSession');
      if(inlineInstall){inlineInstall.hidden=!(selected&&verified&&capability==='system'&&needsDriver);inlineInstall.disabled=driverBusy||!api.play;}
      const inlineReconnect=$('playDeviceHostReconnectSession');
      if(inlineReconnect){
        inlineReconnect.hidden=!(selected&&verified&&capability==='system'&&!needsDriver&&driverInstalled()&&runtimeState!=='AVAILABLE');
        inlineReconnect.disabled=driverBusy||!api.play;
      }
      $('playGrant').hidden=!selected||!verified||!eligible.length;
      $('playEmpty').hidden=!verified||!selected||!!eligible.length||!!grants.length;
      const slotIds=new Set(grants.map(g=>g.slot));
      const taken=grants.find(g=>g.mode==='keyboard'||g.mode==='mouse');
      for(const input of modes){
        input.parentElement.hidden=false;
        input.disabled=!!taken&&taken.mode===input.value;
      }
      if(!mode()){
        const available=modes.find(input=>!input.disabled);
        if(available)available.checked=true;
      }
      const selectedMode=mode();
      const slots=Array.from({length:8},(_,i)=>(i+1)%8+1).filter(slot=>!slotIds.has(slot));
      selectOptions($('playPeer'),eligible.map(p=>[p.channel,person(p.peer)]));
      if(asks.length){
        const askedPlayer=eligible.find(p=>asks.some(s=>s.peer===p.peer));
        if(askedPlayer&&![...$('playPeer').options].some(o=>o.value===$('playPeer').value&&eligible.some(p=>p.channel===$('playPeer').value&&asks.some(s=>s.peer===p.peer)))){
          $('playPeer').value=askedPlayer.channel;
        }
      }
      selectOptions($('playSlot'),slots.map(n=>[String(n),'P'+n]));
      $('playSlot').disabled=!slots.length||!selectedMode;
      $('playPadHint').textContent=!selectedMode?t('Выберите тип системного ввода.','Choose a system input type.'):
        (details[selectedMode]||'')+t(' Управление идёт только через transport v2 и HIDMaestro; старый оконный ввод удалён.', ' Control uses transport v2 and HIDMaestro only; the old window input was removed.');
      $('playOfferBtn').disabled=busy||!selected||!verified||!eligible.length||!slots.length||!selectedMode;
      return;
    }
    // Guest: an invitation or an active v2 grant uses the consent card. Without
    // either the panel stays open with a useful empty/self-offer state.
    $('playHost').hidden=true;
    const granted=!!own&&['offered','active','paused'].includes(own.phase);
    if(!granted){
      $('playGuest').hidden=true;$('playGuestIdle').hidden=false;
      drawGuestIdle(own);
      return;
    }
    $('playGuest').hidden=false;$('playGuestIdle').hidden=true;
    const offered=own.phase==='offered';
    const name=person(own.peer),ready=watching();
    showPreview(ready);
    $('playContext').textContent=offered
      ?(ready?t('Приглашение на ход','Turn invitation'):t('Сначала откройте трансляцию','Open the stream first'))
      :own.phase==='paused'?t('Управление на паузе','Control paused'):t('Управление предоставлено','Control granted');
    $('playInitial').textContent=Array.from(name)[0]?.toUpperCase()||'•';
    $('playOffer').textContent=name;
    $('playOffer').title=name;
    $('playSeat').textContent='P'+own.slot;
    $('playDevice').textContent=details[own.mode]||t('Системный ввод Remote Play 2.0','Remote Play 2.0 system input');
    $('playConsent').textContent=offered
      ?t('Управление возможно только через системный ввод HIDMaestro и transport v2. Подтвердите приглашение, чтобы принять ход.',
        'Control is available only through HIDMaestro system input and transport v2. Confirm the invitation to accept the turn.')
      :t('Сеанс transport v2 активен. Используйте системный ввод HIDMaestro; «Вернуть ход» остановит управление.',
        'The transport v2 session is active. Use HIDMaestro system input; Return turn stops control.');
    $('playKeyPause').hidden=true;
    const canAccept=snapshot.runtime==='v2'&&offered;
    $('playAccept').hidden=!canAccept;
    $('playAccept').disabled=!canAccept;
    $('playDecline').textContent=offered?t('Отклонить','Decline'):t('Вернуть ход','Return turn');
    $('playWatch').hidden=watching();
    if(ready&&$('playWatch').disabled){
      $('playWatch').disabled=false;status.textContent='';
      if(!$('playStartLarge').hidden)large.focus({preventScroll:true});
      else $('playDecline').focus({preventScroll:true});
    }else if(!watching()&&state.selectedPeerId!==state.session?.hostId)$('playWatch').disabled=false;
  }
  function changed(s){
    const previous=local();
    const wasOffered=new Set(snapshot.peers.filter(g=>g.phase==='offered').map(g=>g.grant));
    if(s.hotkey)hotkey={...hotkey,...s.hotkey};
    if(s.backend)applyBackend(s.backend);
    snapshot=s;
    const mine=local();
    if(!host()&&mine?.phase==='offered'&&(!previous||previous.grant!==mine.grant)){
      askSentAt=0;stopAskClock();askStatusClean();
      if(tab!=='session')setTab('session');
    }
    if(mine&&mine.phase!=='offered'){askSentAt=0;stopAskClock();}
    offerClock(mine?.phase==='offered'?mine:null);
    recoveryClock(mine);
    if(accepted&&accepted!==mine?.grant)disarmSurface();
    if(mine?.phase==='paused'){
      if((mine.cause==='network'||mine.cause==='await')&&
         (previous?.round!==mine.round||previous?.cause!==mine.cause))manual=true;
      if(mine.cause==='screen'&&!manual)returnView=true;
      if(armed)disarmSurface(true);
    }
    if(mine?.phase==='offered'&&dialog.open)status.textContent='';
    if(mine?.phase==='active'&&s.runtime!=='v2'){
      // A legacy v1 active grant is never accepted or applied.
      stop(mine);
      if(dialog.open)status.textContent=reasons.update;else toast(reasons.update);
      return;
    }
    if(mine?.phase==='active'&&s.runtime==='v2'&&armed!==mine.grant){
      if(accepted!==mine.grant){stop(mine);return;}
      if(manual||editing()||!watching()||!document.hasFocus()){
        suspend(manual||editing()?'manual':!watching()?'view':'focus');return;
      }
      armed=mine.grant;
      showBar();gameView(mine.peer);
      const surface=armGuestInput({element:$('playSurface'),video,mode:mine.mode,
        sample:snapshot=>{
          const current=local();
          if(!current||current.phase!=='active'||current.grant!==armed)return;
          void command({op:'sample',peer:current.peer,channel:current.channel,grant:current.grant,round:current.round,snapshot});
        },
        stop:reason=>suspend(reason),live:watching});
      if(!surface){armed='';return;}
      controller=surface.controller;disarm=surface.close;
    }
    // A paused (resumable) v2 grant carries its pauseReason as snapshot.reason.
    // It is not a revocation: the pause bar/resume owns it, and repeating the
    // "control revoked" toast on every 80 ms heartbeat status was wrong.
    const pausedGrant=snapshot.peers.some(row=>row.grant&&row.phase==='paused');
    const pauseReason=pausedGrant&&['HEARTBEAT_TIMEOUT','GUEST_FOCUS_LOST','HOST_FOCUS_LOST','VIDEO_UNAVAILABLE','HOST_SWITCH','TARGET_CHANGED'].includes(s.reason);
    if(s.reason&&s.reason!=='ask'&&enabled()&&!pauseReason){
      const hostSide=host()!==!!s.remote;
      let message=reasons[s.reason]||t('Доступ к игре отозван.','Game control revoked.');
      if(s.reason==='focus')message=hostSide?t('Ведущий переключился с игры.','The host switched away from the game.'):t('Гость переключился с игры.','The guest switched away from the game.');
      if(s.reason==='stopped')message=hostSide?t('Ведущий отозвал управление.','The host revoked control.'):t('Гость вернул ход.','The guest returned the turn.');
      if(!host()&&wasOffered.size&&!mine){
        if(dialog.open)dialog.close();
        if(s.reason!=='declined')toast(s.reason==='timeout'?
          t('Время приглашения истекло. Попросите ведущего предложить ход ещё раз.','Invitation expired. Ask the host to offer another turn.'):message);
      }else if(dialog.open)status.textContent=message;
      else if(s.reason!=='declined'&&!active().length&&visible()&&(host()?snapshot.sharing:watching())){
        $('playResult').textContent=message;
        $('playHint').textContent=host()?t('Для нового хода откройте оверлей в игре или выберите друга здесь.','To offer another turn, use the overlay in the game or choose a friend here.'):
          t('Только просмотр. Для управления нужно новое приглашение.','Viewing only. You need a new invitation to play.');
        $('playAgain').hidden=!host();$('playAgain').textContent=t('Выбрать игрока','Choose player');
        ended.hidden=false;
      }else if(s.reason!=='declined'||host())toast(message);
    }
    if(host()&&dialog.open&&active().some(g=>wasOffered.has(g.grant)&&(g.phase==='waiting'||g.phase==='paused'&&g.cause==='host'))){
      dialog.close();toast(t('Вернитесь в игру. Ctrl + Shift + F9 останавливает управление.','Switch back to the game. Ctrl + Shift + F9 stops control.'));
    }
    const askKey=s.peers.filter(row=>row.askMs>0).map(row=>row.peer).sort().join(',');
    if(host()&&askKey&&askKey!==lastAskKey&&!dialog.open){
      const names=s.peers.filter(row=>row.askMs>0).map(row=>person(row.peer));
      toast(t('Предлагают себя: '+names.join(', ')+'. Откройте «Играть вместе».','Offered themselves: '+names.join(', ')+'. Open Play together.'));
    }
    lastAskKey=askKey;
    refresh();
  }
  function show(requestedTab){
    if(!showable())return;
    status.textContent='';
    if(!dialog.open){dialog.showModal();dialog.scrollTop=0;}
    if(requestedTab)setTab(requestedTab);
    refresh();
    if(dialog.open){$('playClose').focus();void checkSeats();void refreshStatus(true);}
  }
  function toggle(){
    if(dialog.open){dialog.close();return;}
    if(hotkeyCapture){hotkeyCapture=false;drawHotkey();}
    show('session');
  }
  $('playMode').onchange=refresh;
  for(const name of ['gamepadconnected','gamepaddisconnected'])window.addEventListener(name,()=>{if(dialog.open){host()?void checkSeats():refresh();}});
  btn.onclick=$('playReview').onclick=()=>show('session');
  $('playStop').onclick=()=>host()?void command({op:'emergency'}):release();
  $('playClose').onclick=()=>dialog.close();
  $('playChoose').onclick=()=>{dialog.close();choose();};
  $('playInvite').onclick=()=>{dialog.close();invite();};
  $('playWatch').onclick=()=>{
    if(!local()||busy)return;
    view(state.session?.hostId);
    $('playWatch').disabled=true;
    status.textContent=t('Ждём изображение игры…','Waiting for game video…');
    refresh();
  };
  $('playDecline').onclick=()=>{stop(local(),'decline');dialog.close();};
  $('playAccept').onclick=async()=>{
    const mine=local();
    if(!mine||mine.phase!=='offered'||busy){refresh();return;}
    const expand=large.checked&&!$('playStartLarge').hidden;
    busy=true;manual=returnView=false;accepted=mine.grant;
    dialog.close();
    gameView(mine.peer);
    const result=await command({op:'accept',peer:mine.peer,channel:mine.channel,grant:mine.grant});
    const acceptedResult=result===true||!!(result&&typeof result==='object'&&result.ok===true);
    if(!acceptedResult){
      if(accepted===mine.grant)disarmSurface();
      toast(t('Не удалось принять приглашение. Проверьте соединение и повторите попытку.','Could not accept the invitation. Check the connection and try again.'));
    }else if(expand&&local()?.grant===mine.grant&&accepted===mine.grant&&watching()&&!document.fullscreenElement&&document.hasFocus()){
      await stage.requestFullscreen().catch(()=>toast(t('Остались в окне. Для полного экрана нажмите F.','Still in windowed mode. Press F for full screen.')));
    }
    busy=false;
    refresh();
  };
  $('playDriverInstall').onclick=()=>{void runDriverAction('install');};
  $('playDriverInstallSession').onclick=()=>{void runDriverAction('install');};
  $('playDriverUninstall').onclick=()=>{void runDriverAction('uninstall');};
  if($('playDeviceHostReconnect'))$('playDeviceHostReconnect').onclick=()=>{void runReconnect();};
  if($('playDeviceHostReconnectSession'))$('playDeviceHostReconnectSession').onclick=()=>{void runReconnect();};
  $('playOfferBtn').onclick=async()=>{
    const s=players().find(p=>p.channel===$('playPeer').value);
    if(!s||busy||!state.playToken||!mode()||$('playOfferBtn').disabled)return;
    status.textContent='';busy=true;refresh();
    const result=await command({op:'offer',token:state.playToken,peer:s.peer,channel:s.channel,
      slot:Number($('playSlot').value),mode:mode()});
    const acceptedResult=result===true||!!(result&&typeof result==='object'&&result.ok===true);
    if(!acceptedResult){
      if(result&&typeof result==='object'&&result.detail==='UPDATE_REQUIRED')status.textContent=reasons.update;
      else if(result&&typeof result==='object'&&(result.code==='NEEDS_INSTALL'||result.status==='NEEDS_INSTALL'))
        status.textContent=t('Системный ввод HIDMaestro не установлен (NEEDS_INSTALL). Оконный ввод LINK удалён; обновите Remote Play на обоих ПК.',
          'HIDMaestro system input is not installed (NEEDS_INSTALL). LINK window input was removed; update Remote Play on both PCs.');
      else if(result&&typeof result==='object'&&result.detail==='SYSTEM_INPUT_NOT_READY')
        status.textContent=systemInputErrorMessage(result);
      else if(result&&typeof result==='object'&&result.detail==='V2_RUNTIME_NOT_CONNECTED')
        status.textContent=t('Канал transport v2 ещё не подключён. Подождите завершения соединения с участником.',
          'The transport v2 channel is not connected yet. Wait for the peer connection to finish.');
      else status.textContent=result==='shortcut'?t('Сочетание Ctrl + Shift + F9 занято. Управление не выдано.','Ctrl + Shift + F9 is in use. Control was not granted.'):
        t('Участник или место недоступны. Проверьте соединение.','Player or seat unavailable. Check the connection.');
    }
    busy=false;refresh();
  };
  window.addEventListener('blur',()=>suspend('focus'));
  window.addEventListener('focus',stageChanged);
  window.addEventListener('craftlink:input-stopped',()=>release('INPUT_STOPPED'));
  document.addEventListener('visibilitychange',()=>{if(document.hidden)suspend('focus');else stageChanged();});
  video.addEventListener('timeupdate',stageChanged);
  document.addEventListener('keydown',e=>{
    if(!e.isTrusted||e.defaultPrevented||e.repeat||hotkeyCapture||local()?.phase!=='paused'||!visible()||editing())return;
    if(e.code==='Escape'){e.preventDefault();release();return;}
    if(e.code==='KeyP'&&manual&&!resume.hidden&&!e.altKey&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&
       (e.target===document.body||stage.contains(e.target))){
      e.preventDefault();resume.click();
    }
  });
  dialog.addEventListener('close',()=>{
    if(dialog.open)return;
    hotkeyCapture=false;
    picker.stop();$('playWatch').disabled=false;large.checked=false;showPreview(false);
  });
  video.addEventListener('playing',refresh);
  video.addEventListener('resize',()=>{if(dialog.open&&!host())refresh();});
  function reset(){
    picker.stop();release();controller=null;seatToken=capability='';seatRefusal=null;snapshot={peers:[],sharing:false,role:'none'};
    state.playToken=null;askSentAt=0;stopAskClock();askStatusClean();lastAskKey='';peopleKey='';hotkeyCapture=false;tab='session';setTab('session');
    if(dialog.open)dialog.close();
    offerClock(null);recoveryClock(null);showPreview(false);rosterKey='';$('playGrants').replaceChildren();
    $('playPeopleList')?.replaceChildren();
    btn.hidden=bar.hidden=ended.hidden=true;btn.classList.remove('has-play','has-ask');clearTimeout(hideTimer);
  }
  const playing=(peer,channel)=>active().find(g=>g.peer===peer&&g.channel===channel&&g.phase==='active');
  return {show,toggle,init,playing,hasSeats:()=>host()&&active().some(g=>g.retain&&g.phase!=='offered'),refresh,reset,release,changed,leaveView,viewSelected,stageChanged,wire(event){
    void command(event);
  }};
}
