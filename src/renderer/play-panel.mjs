import {freshFrameGate} from './play-fresh-frame.mjs';
import {turnPanel} from './play-turns.mjs';
import {xboxChoice} from './play-xbox.mjs';
import {language} from './locale.mjs';
import {armGameSurface} from './play-input.mjs';
import {controllerPicker} from './play-controller.mjs';
import {controllerFigure} from './input-diagrams.mjs';
import {hostingPanel} from './play-ownership.mjs';
import {roomOverlay} from './play-overlay.mjs';
import {seatPanel,recipientSelection,seatFocus} from './play-seats.mjs';

const t=(ru,en)=>language==='en'?en:ru;
const title=t('Играть вместе','Play together');
const labels={
  pointer:t('Мышь · левая и правая кнопки','Mouse · left and right buttons'),
  actions:t('Стрелки, пробел, Enter, Home и End','Arrows, Space, Enter, Home and End'),
  both:t('Мышь и клавиши','Mouse and keys'),
  xbox:t('Геймпад XInput','XInput controller'),pad:t('Геймпад','Controller')
};
const details={...labels,both:t('Обе кнопки мыши, стрелки, пробел, Enter, Home и End','Both mouse buttons, arrows, Space, Enter, Home and End')};
const reasons={
  'xbox-missing':t('Не найден совместимый драйвер XInput. Предложите клавиши.','No compatible XInput driver. Offer keys instead.'),
  'xbox-untrusted':t('Версию драйвера XInput подтвердить не удалось.','Unable to verify XInput driver version.'),
  'xbox-unavailable':t('Геймпад XInput не подключился. Проверьте свободные места.','XInput connection failed. Check free controller positions.'),
  emergency:t('Управление остановлено ведущим.','The host stopped control.'),
  timeout:t('Ответа нет. Для нового хода нужно приглашение.','Timed out. A new invitation is needed.'),
  focus:t('Окно потеряло фокус. Управление остановлено.','Focus changed. Control stopped.'),
  'view-only':t('Только просмотр. Окно видно участникам комнаты. Для Проводника, системных и защищённых окон управление в LINK недоступно.','View only. Everyone in the room can see the window. LINK cannot control File Explorer, system or protected windows.'),
  privilege:t('У окна больше прав, чем у LINK. Запустите приложение без прав администратора и заново выберите его главное окно.','This window has higher privileges than LINK. Start the app without administrator privileges and select its main window again.'),
  unsupported:t('Выберите главное окно приложения. В этом окне доступен только просмотр.','Choose the main application window. This window is view only.'),
  device:t('Игровой модуль недоступен. Проверьте установку LINK.','The game helper is unavailable. Check your LINK installation.'),
  declined:t('Приглашение отклонено.','Invitation declined.'),
  stopped:t('Управление остановлено.','Control stopped.'),
  disconnected:t('Связь прервалась. Управление отозвано.','Connection lost. Control revoked.'),
  window:t('Окно игры изменилось. Выберите его заново.','The game window changed. Select it again.'),
  pad:t('Нет доступного совместимого контроллера.','No compatible controller is available.'),
  view:t('Просмотр игры прервался.','Game playback interrupted.'),
  rate:t('Слишком много команд за один раз.','Too many inputs at once.'),
  sequence:t('Нарушена последовательность команд.','Input order was interrupted.'),
  source:t('Ведущий сменил источник трансляции.','The host changed the shared window.'),
  input:t('Игра перестала принимать ввод.','The game stopped responding to controls.')
};
export function playPanel({$,tabs,sidebar,state,api,toast,choose,view,visible,invite,gameView,directTrack,delegationChanged,preserveDirectWatch}){
  let snapshot={peers:[],sharing:false},armed='',disarm=null,accepted='',controller=null,busy=false;
  let permissionKey='',seatToken='',capability='',rosterKey='',chromeToken=null;
  const btn=$('playBtn'),dialog=$('playDialog'),status=$('playStatus'),bar=$('playBar'),video=$('remoteVideo');
  const frames=freshFrameGate(video,stageChanged);
  let needFrame=false;
  const reserved=()=>snapshot.recovering?.find(row=>row.active&&row.role==='guest'&&row.prior===accepted);
  // The authoritative pair can be restored before it appears in the
  // media roster. Until then only pause and cancellation are available.
  const directGrant=()=>accepted&&snapshot.game?.phase==='joined'&&snapshot.peers.find(p=>
    p.direct&&p.gameRole==='guest'&&p.peer===snapshot.game.peer&&p.grant===accepted&&p.resumable&&p.retain);
  function directWatch(){
    const saved=reserved();
    if(saved?.direct)return {peer:saved.peer,grant:saved.prior,slot:saved.slot,waiting:true};
    const row=directGrant();
    return row?{peer:row.peer,grant:row.grant,slot:row.slot,waiting:false,channel:row.channel,resumedFrom:row.resumedFrom}:null;
  }
  const full=$('playFullscreen'),stage=$('streamStage'),ended=$('playEnded');
  let hideTimer,centerPad=false,manual=false,returnView=false,resuming=false,checkQueued=false;
  const paused=t('Пауза','Paused');
  const resume=$('playResume'),pauseButton=$('playPause');
  const modes=[...$('playMode').querySelectorAll('input')];
  const mode=()=>modes.find(input=>input.checked&&!input.disabled)?.value;
  const stopButton=$('playStop'),preview=$('playPreview'),large=$('playLarge');
  $('playStartLarge').querySelector('span').textContent=t('Сразу на весь экран','Start in full screen');
  function showPreview(ready,typing=false){
    // Use only the already visible remote video. Never clone or stop the shared track.
    const duplicate=typing&&!$('roomPage').classList.contains('compact-room')&&!document.fullscreenElement;
    const track=ready&&!duplicate?video.srcObject?.getVideoTracks()[0]:null;
    preview.hidden=!track;
    if(!track)preview.srcObject=null;
    else if(preview.srcObject?.getVideoTracks()[0]!==track){
      preview.muted=true;
      preview.srcObject=new MediaStream([track]);
      preview.play().catch(()=>{if(preview.srcObject?.getVideoTracks()[0]===track)preview.hidden=true;});
    }
    $('playStartLarge').hidden=!ready||!!document.fullscreenElement||!document.fullscreenEnabled;
  }
  const overlayButton=$('playBarOverlay');
  const overlayLabel=t('Оверлей','Overlay'),shortcut=t('Shift + Ё','Shift + `');
  overlayButton.querySelector('span').textContent=overlayLabel;
  overlayButton.querySelector('kbd').textContent=shortcut;
  overlayButton.title=overlayLabel+' ('+shortcut+')';
  overlayButton.setAttribute('aria-label',overlayLabel);
  overlayButton.onclick=()=>cover.open();
  for(const button of [pauseButton,$('playStop'),overlayButton])button.onpointerdown=e=>e.preventDefault();
  pauseButton.onclick=()=>suspend('manual');
  resume.onclick=()=>{
    if(host()){choose();return;}
    manual=false;
    if(repairingPair()){refresh();return;}
    if(!watching()){returnView=true;view(gameHost());}
    stageChanged();
  };
  function showBar(){
    clearTimeout(hideTimer);bar.classList.remove('play-quiet');
    if(armed&&!centerPad&&!local()?.textBlocked)hideTimer=setTimeout(()=>bar.classList.add('play-quiet'),2700);
  }
  function fullscreenLabel(){
    const large=document.fullscreenElement===stage;
    full.querySelector('span').textContent=large?t('В окно','Windowed'):t('На весь экран','Full screen');
    full.setAttribute('aria-pressed',String(large));
    full.title=full.querySelector('span').textContent+' (F)';
    full.querySelector('path').setAttribute('d',large?'M8 3v5H3m18 0h-5V3M3 16h5v5m8 0v-5h5':'M8 3H3v5m13-5h5v5M3 16v5h5m13-5h5v-5');
  }
  document.addEventListener('fullscreenchange',()=>{fullscreenLabel();showBar();});
  stage.addEventListener('pointermove',e=>{
    if(armed&&e.clientY-stage.getBoundingClientRect().top<40)showBar();
  });
  bar.addEventListener('pointerenter',showBar);
  $('playAgain').onclick=()=>{ended.hidden=true;show();};
  $('playDismiss').onclick=()=>{ended.hidden=true;};
  fullscreenLabel();
  const delegation=()=>snapshot.game?.delegation||null;
  const role=()=>['live','joined'].includes(snapshot.game?.phase)?snapshot.peers.find(p=>p.peer===snapshot.game.peer)?.gameRole:
    snapshot.game&&snapshot.game.phase!=='local'?'viewer':state.session?.role;
  const gameHost=()=>['live','joined'].includes(snapshot.game?.phase)?snapshot.game.peer:
    delegation()?.waiting?delegation().peer:reserved()?.direct?reserved().peer:state.session?.hostId;
  const host=()=>role()==='host';
  const canStopAll=()=>host()||!!delegation()?.host;
  const enabled=()=>!!api.play&&state.environment?.platform==='win32'&&state.session?.direct&&!state.session.groupVoice&&!state.controlLost;
  const players=()=>snapshot.peers.filter(s=>s.gameRole!=='viewer'&&state.peers.some(p=>p.id===s.peer));
  const person=id=>snapshot.pairs?.find(p=>p.peer===id)?.name||state.peers.find(p=>p.id===id)?.name||t('Участник','Participant');
  const active=()=>players().filter(s=>s.grant);
  const local=()=>!host()&&active().find(s=>s.peer===gameHost());
  const repairingPair=()=>reserved()?.direct||!local()&&!!directGrant();
  const watching=()=>visible()&&state.selectedPeerId===gameHost()&&!video.hidden&&video.videoWidth>0&&
    video.srcObject?.getVideoTracks().some(track=>track.readyState==='live'&&!track.muted&&
      (snapshot.game?.phase!=='joined'||video.dataset.playDirect==='true'&&directTrack?.(gameHost(),local()?.channel)===track))&&!video.paused&&!video.ended;
  // Use the remaining time from this device's session. Reopening the dialog
  // or switching to the stream must not restart the offer deadline.
  let clockTimer,recoveryTimer,recoveryDeadline=0;
  function recoveryClock(s){
    clearTimeout(recoveryTimer);
    recoveryDeadline=s?.cause==='network'&&s.recoveryMs>0?performance.now()+s.recoveryMs:0;
    if(!recoveryDeadline)return;
    const tick=()=>{
      if(local()?.grant!==s.grant||local()?.cause!=='network')return;
      const seconds=Math.max(0,Math.ceil((recoveryDeadline-performance.now())/1000));
      $('playDetail').textContent=s.resumable&&!manual?
        t('Ждём новый кадр · '+seconds+' с','Waiting for video · '+seconds+'s'):
        t('Задержка сети · осталось '+seconds+' с','Network delay · '+seconds+'s left');
      if(seconds>0)recoveryTimer=setTimeout(tick,Math.max(60,recoveryDeadline-performance.now()-(seconds-1)*1000+5));
    };
    tick();
  }
  function offerClock(offer){
    clearTimeout(clockTimer);
    const clock=$('playClock');
    clock.hidden=!offer||!Number.isFinite(offer.offerMs);
    if(clock.hidden){$('playReview').textContent=t('Открыть приглашение','Open invitation');return;}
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
    void command({op,peer:s.peer,grant:s.grant,reason});
  }
  function disarmSurface(keep=false){
    const active=!!armed||!!accepted;
    disarm?.();disarm=null;armed='';centerPad=false;
    $('playMini').hidden=true;$('playMini').replaceChildren();
    if(!keep){
      if(state.pendingHostWatch?.saved.direct)state.pendingHostWatch=null;
      needFrame=false;frames.clear();accepted='';manual=returnView=false;controller=null;
    }
    if(active){showBar();if(!keep)gameView(null);}
  }
  function suspend(reason){
    const mine=local();
    if(reason==='manual'&&accepted){
      manual=true;returnView=false;frames.clear();
      if(!mine){refresh();return;}
    }
    if(!mine||mine.phase==='offered')return;
    if(!mine.retain||!['view','focus','manual'].includes(reason))return stop(mine,'stop',reason);
    if(reason==='view'&&!manual){
      if(mine.resumable)needFrame=true;
      returnView=!state.controlLost&&!state.pendingHostWatch;
    }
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
    if(s.direct&&needFrame&&state.media?.confirmedGuestSource(state.peers.find(p=>p.id===s.peer))!=='screen')return;
    if(returnView&&!state.pendingHostWatch&&state.selectedPeerId!==s.peer&&!state.selectedPeerId&&state.peers.some(p=>p.id===s.peer&&p.sharing)){
      returnView=false;view(s.peer);return;
    }
    if(!watching()||!['guest','network'].includes(s.cause))return;
    if(needFrame&&s.resumable){
      const source=state.peers.find(p=>p.id===s.peer);
      if(!source?.sharing||state.screenViewerId!==s.peer||state.media?.videoSource(source.slot)!=='screen')return;
      const key=s.grant+'/'+s.round;
      if(!frames.isReady(key)){frames.wait(key);return;}
    }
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
    if(explicit){manual=true;returnView=false;frames.clear();}
    else if(!manual)returnView=true;
    suspend('view');
  }
  function viewSelected(id){
    if(!accepted)return;
    if(id!==gameHost()){suspend('manual');return;}
    if(!reserved()&&!['network','await'].includes(local()?.cause)&&returnView)manual=false;
    returnView=false;stageChanged();
  }
  function release(reason='stopped'){
    const pending=reserved();
    if(pending)void command({op:'stop',peer:pending.peer,grant:pending.prior,reason});
    const s=local()||directGrant();if(s&&s.phase!=='offered')stop(s,'stop',reason);
    disarmSurface();
  }
  const chip=s=>s.cause==='network'?t('Задержка сети','Network delay'):s.phase==='paused'?paused:s.phase==='active'?t('Управляет','Playing'):s.phase==='offered'?t('Ждём ответа','Invited'):t('Ожидание игры','Waiting for game');
  function selectOptions(el,entries){
    if(el.options.length===entries.length&&entries.every(([key,label],i)=>el.options[i].value===key&&el.options[i].text===label))return;
    const previous=el.value;
    el.replaceChildren(...entries.map(([value,label])=>new Option(label,value)));
    if(entries.some(([value])=>value===previous))el.value=previous;
  }
  let checkId=0;
  async function checkSeats(){
    const token=state.playToken;
    if(!token||!host()||dialog.hidden)return;
    const id=++checkId;
    if(seatToken!==token){capability='';chromeToken=null;}
    seatToken=token;
    const value=await command({op:'seats',token});
    if(id!==checkId||token!==state.playToken||dialog.hidden||!host())return;
    chromeToken=value==='turn-chrome'?token:null;
    capability=chromeToken===token||value==='turn'?'yes':['unsupported','privilege','view-only'].includes(value)?value:'device';
    refresh();
  }
  const gameSafety=t('Одно окно игры или приложения. Для игр — только локальный режим без античита.','One game or app window. Use local games without anti-cheat only.');
  const hosting=hostingPanel({$,t,person,command,refresh,state,status});
  const launcher=$('playLauncher'),hotkey=$('playLauncherKey');
  launcher.querySelector('span').textContent=t('Оверлей до игры','Overlay before play');
  launcher.querySelector('kbd').textContent=shortcut;
  launcher.title=t('Открывать панель поверх других окон ещё до начала игры','Open the overlay over other windows even before play begins');
  hotkey.onchange=async()=>{
    hotkey.disabled=true;
    const result=await command({op:'launcher',enable:hotkey.checked});
    hotkey.disabled=false;refresh();
    status.textContent=result===true?'':result==='shortcut'?
      t('Shift + Ё занято. Откройте «Играть вместе» из комнаты.','Shift + Backquote is in use. Open Play together from the room.'):
      t('Панель недоступна. Проверьте подключение к комнате.','Panel unavailable. Check your room connection.');
  };
  const picker=controllerPicker($,t,selectOptions,refresh);
  const xbox=xboxChoice({$,t,command,refresh,keys:()=>{
    const option=modes.find(m=>m.value==='actions');
    if(!option.disabled){option.checked=true;refresh();option.focus();}
  }});
  modes.find(m=>m.value==='xbox').parentElement.querySelector('span').textContent=labels.xbox;
  const turns=turnPanel({$,t,command,refresh,person,toast,token:()=>state.playToken,take:takeTurn});
  const waitingTurn=()=>!host()&&!local()&&players().find(p=>p.peer===gameHost()&&p.allowed);
  async function takeTurn(){
    const row=waitingTurn();
    if(!row||!enabled()||busy||!document.hasFocus()||document.hidden||document.querySelector('dialog[open]'))return;
    if(!watching()){view(row.peer);refresh();return;}
    if(!row.pass)return;
    busy=true;manual=returnView=false;controller=null;accepted=row.pass;
    close();
    if($('roomPage').classList.contains('compact-room'))sidebar(false);
    gameView(row.peer,{...row,grant:row.pass,mode:'both',slot:row.turnSlot});
    if(!await command({op:'turnTake',peer:row.peer,channel:row.channel,pass:row.pass})){
      if(accepted===row.pass)disarmSurface();
      toast(t('Ход уже недоступен.','Turn no longer available.'));
    }
    busy=false;refresh();
  }
  const recipient=recipientSelection(),grantFocus=seatFocus();
  let deferredReview=null;
  let savingOptions=false,peopleKey='';
  const assistTitle=t('Управление окном','Control one window');
  const searchOptIn=$('playChrome'),searchRow=$('playChromeRow');
  searchRow.querySelector('span').textContent=t('Поиск в адресной строке Chrome','Search in the Chrome address bar');
  const typingDevice=t('Мышь, клавиши и печать','Mouse, keys and typing');
  const endControl=t('Отдать управление','Give up control');
  $('playQuickLabel').textContent=t('Использовать выбор игроков','Use player preferences');
  $('playQuickHint').textContent=t('LINK подберёт свободные места. Подтвердите заявку одним нажатием. Для XInput нужна отдельная проверка.',
    'LINK finds free seats. Confirm a request in one click. XInput needs a separate check.');
  $('playCursorLabel').textContent=t('Имя у курсора для всех','Cursor name for everyone');
  $('playPeopleTitle').textContent=t('Участники','Participants');
  $('playPeople').querySelector('summary').title=t('Участники и отклик управления','Participants and control latency');
  $('playNamedCursor').onchange=$('playQuickSeats').onchange=async()=>{
    if(savingOptions||!state.playToken)return;
    savingOptions=$('playNamedCursor').disabled=$('playQuickSeats').disabled=true;
    const ok=await command({op:'playOptions',token:state.playToken,namedCursor:$('playNamedCursor').checked,
      quickSeats:!state.windowHelp&&$('playQuickSeats').checked});
    savingOptions=$('playNamedCursor').disabled=$('playQuickSeats').disabled=false;
    if(ok!==true)toast(t('Окно изменилось. Проверьте показ.','Window changed. Check the stream.'));
    refresh();
  };
  function delay(el,ms){
    el.hidden=!Number.isInteger(ms);
    el.textContent=el.hidden?'':ms+t(' мс',' ms');
    el.title=t('Отклик управления с учётом опроса устройства. Без задержки видео.','Control round trip including input sampling. Excludes video delay.');
    el.dataset.quality=ms<70?'good':ms<140?'fair':'slow';
  }
  function people(list,isHost,own){
    const container=$('playPeople'),rows=$('playPeopleList');
    const me=state.session?.selfId,presenter=isHost?me:gameHost();
    const roster=state.peers.filter(p=>p.id).map(p=>{
      const g=isHost?list.find(s=>s.peer===p.id):p.id===me?own:null;
      const name=person(p.id);
      const role=p.id===presenter?t('Ведущий','Host'):g?.grant?'P'+g.slot+' · '+chip(g):
        g?.allowed?'P'+(g.turnSlot||'–')+' · '+t('По очереди','Taking turns'):
        g?.request?t('Заявка · P','Request · P')+(g.suggested||g.request.slot):
        isHost?t('Зритель','Viewer'):t('В комнате','In room');
      return {name,role,active:p.id===presenter||g?.phase==='active',ms:g?.responseMs,me:me===p.id};
    });
    container.hidden=roster.length<2;
    $('playPeopleCount').textContent=String(roster.length);
    const key=JSON.stringify(roster);
    if(key===peopleKey)return;
    peopleKey=key;
    rows.replaceChildren(...roster.map(p=>{
      const row=document.createElement('div'),avatar=document.createElement('b'),info=document.createElement('div');
      row.className='play-person';row.dataset.active=String(p.active);
      const name=document.createElement('strong'),role=document.createElement('span'),ms=document.createElement('small');
      avatar.textContent=Array.from(p.name)[0]?.toUpperCase()||'•';
      name.dir='auto';name.title=name.textContent=p.name+(p.me?t(' · вы',' · you'):'');
      role.textContent=p.role;ms.className='play-ms';delay(ms,p.ms);
      info.append(name,role);row.append(avatar,info,ms);return row;
    }));
  }
  function quick(s){
    if(!state.playToken||!snapshot.sharing||!host())return '';
    if(active().length||snapshot.recovering?.some(p=>p.role==='host'))return 'busy';
    if(!snapshot.quickSeats||state.windowHelp||!s.suggested||s.seatPending||
       capability!=='yes'||seatToken!==state.playToken)return '';
    return s.request.mode==='pad'?(s.xbox?'pad':''):'offer';
  }
  const manualButton=$('playManual');
  let showManual=false;
  manualButton.onclick=()=>{
    showManual=!showManual;
    if(!showManual){$('playText').checked=false;xbox.reset();}
    refresh();
    if(showManual&&!$('playGrant').hidden)$('playPeer').focus();
  };
  const seats=seatPanel({$,t,command,refresh,person,labels,quick,review,issues:()=>state.media?.playIssues?.()||[],reconnect:id=>state.media?.reconnectPlay?.(id)});
  async function review(s,action){
    if(!players().some(p=>p.channel===s.channel&&p.request?.id===s.request.id))return;
    // Never inherit a previous mouse selection when reviewing a request
    // for a controller in a game without a free controller seat.
    if(action&&action!==quick(s))return;
    if(action==='offer'){
      if(busy||!snapshot.peers.some(p=>p.channel===s.channel&&p.suggested===s.suggested&&p.request?.id===s.request.id))return;
      busy=true;status.textContent='';refresh();
      const ok=await command({op:'offer',token:state.playToken,peer:s.peer,channel:s.channel,request:s.request.id,
        slot:s.suggested,mode:s.request.mode});
      busy=false;
      if(ok!==true)status.textContent=ok==='shortcut'?t('Ctrl + Shift + F9 занято. Управление не выдано.','Ctrl + Shift + F9 in use. Control was not granted.'):
        t('Заявка или место изменились. Проверьте список игроков.','The request or seat changed. Check the player list.');
      refresh();return;
    }
    const keysInstead=s.request.mode==='pad'&&action!=='pad';
    const option=modes.find(m=>m.value===(action==='pad'?'xbox':keysInstead?'actions':s.request.mode)&&!m.disabled);
    if(!manualButton.hidden&&!showManual){showManual=true;refresh();}
    if($('playGrant').hidden){
      status.textContent=t('Сначала проверьте доступность управления в этом окне.','Check whether this window supports control first.');return;
    }
    recipient.pick(s);deferredReview=null;
    if(option)option.checked=true;
    refresh();
    const slots=$('playSlot');
    const requested=s.suggested||s.request.slot;
    const hasSeat=[...slots.options].some(o=>Number(o.value)===requested);
    if(hasSeat)slots.value=String(requested);
    refresh();
    status.textContent=keysInstead&&option?(hasSeat?
      t('Выберите XInput для отдельного геймпада или предложите клавиши.','Select XInput for a separate controller or offer keys.'):
      t('Место занято. Проверьте новое место и предложите клавиши.','Seat taken. Review the new seat and offer keys.')):
      option&&hasSeat?t('Проверьте место и управление. Их можно изменить.','Review the seat and controls. You can change both.'):
      t('Запрошенный вариант недоступен. Предложите другое место или управление.','That option is unavailable. Offer a different seat or control method.');
    (slots.disabled?$('playPeer'):slots).focus();
  }
  function refresh(){
    const list=players(),grants=active(),own=local(),isHost=host();
    btn.hidden=!enabled();
    const viewOnly=snapshot.overlay==='view-only'||!!state.playToken&&state.playToken===seatToken&&capability==='view-only';
    const restricted=viewOnly||!!state.playToken&&state.playToken===seatToken&&['privilege','unsupported'].includes(capability);
    const assisting=!!state.playToken&&state.windowHelp===true;
    seats.update(list,isHost,enabled(),!dialog.hidden,!!own,gameHost(),!viewOnly&&snapshot.sharing&&state.sharing&&state.playToken);
    const viewer=role()==='viewer';
    hosting.update(snapshot,!dialog.hidden,!!own||!!waitingTurn()&&snapshot.game?.phase==='local',enabled());
    $('playTab').hidden=btn.hidden;
    $('playTab').disabled=!!state.captureBusy||!state.ready;
    $('playTab').classList.toggle('has-request',btn.classList.contains('has-request')||own?.phase==='offered');
    $('playTab').title=btn.title;
    if(!enabled()||grants.length||(isHost?!snapshot.sharing:state.selectedPeerId!==gameHost()))ended.hidden=true;
    btn.disabled=!!state.captureBusy||!state.ready;
    btn.classList.toggle('has-play',!!grants.length);
    const waiting=enabled()&&!viewer&&waitingTurn(),quickTurn=!!waiting&&watching();
    const sharingTurns=isHost&&list.some(p=>p.allowed);
    turns.guestView(waiting,quickTurn,busy);
    const restoring=!grants.length&&(canStopAll()?snapshot.recovering?.find(row=>row.active&&row.role==='host'):reserved()||directGrant());
    const returning=!!(restoring?.direct&&!canStopAll()||own?.direct&&own.phase==='paused'&&own.cause==='network'&&own.resumable);
    if(waiting||sharingTurns||restoring)ended.hidden=true;
    bar.hidden=!enabled()||!grants.length&&!quickTurn&&!sharingTurns&&!restoring;
    bar.classList.toggle('is-playing',!!armed);
    full.hidden=!armed;
    overlayButton.hidden=!own?.retain||!armed&&own.phase!=='paused'||returning||!watching();
    const parked=isHost&&(grants.length>0||!!restoring)&&!snapshot.sharing;
    pauseButton.hidden=returning?manual:!armed||!own?.retain;
    resume.hidden=returning?!manual:!parked&&(isHost||own?.phase!=='paused'||own.cause==='screen'||own.cause==='await'||
      (own.cause==='host'&&!manual&&watching()));
    resume.textContent=returning&&restoring?t('Возобновить при подключении','Resume when connected'):parked?t('Возобновить показ','Resume sharing'):
      watching()?t('Продолжить','Resume'):t('Вернуться в игру','Return to game');
    if(!bar.hidden&&!quickTurn){
      const onPause=own?.phase==='paused';
      const waiting=own?.phase==='offered';
      const who=own?person(own.peer):'';
      const why=own?.cause==='await'?t('Проверяем связь…','Checking connection…'):
        own?.cause==='network'&&own.resumable&&!manual?t('Ждём нового кадра…','Waiting for a new frame…'):
        own?.cause==='network'?t('Задержка сети. Нажмите «Продолжить».','Network delay. Select Resume.'):
        own?.cause==='screen'?t('Ведущий остановил показ','Host stopped sharing'):
        own?.cause==='host'?t('Ждём возврата ведущего','Waiting for host'):t('Ваше место сохранено','Your seat is reserved');
      bar.dataset.state=parked||onPause||returning&&manual?'paused':waiting?'offer':armed?'active':'waiting';
      const all=grants.map(s=>person(s.peer)+(assisting?'':' · P'+s.slot)+' · '+chip(s)).join(', ');
      const summary=grants.length>1?t('Игроки','Players')+' · '+grants.length:all;
      const typing=own?.text||own?.textDisabled;
      const label=restoring?t('Место сохранено','Seat reserved')+' · P'+restoring.slot:parked?t('Показ на паузе','Sharing paused'):isHost?(sharingTurns&&!grants.length?t('Ход свободен','Turn available'):summary):
        typing?(onPause?paused:waiting?who+' · '+assistTitle:armed?t('Вы управляете окном','You control the window'):t('Ждём ведущего','Waiting for host')):
        onPause?paused+' · P'+own.slot:waiting?who+' · '+t('Приглашение на ход','Turn invitation'):
        armed?t('Ваш ход','Your turn')+' · P'+own.slot:t('Ждём ведущего','Waiting for host');
      const detail=returning&&manual?t('Управление на паузе','Control paused'):
        restoring?t('Восстанавливаем связь…','Reconnecting…'):centerPad?t('Отпустите кнопки и верните стики в центр','Release buttons and center both sticks'):
        own?.textBlocked?t('Печать недоступна. Выберите поле на странице или в документе','Typing unavailable. Click a field on the page or in a document'):
        own?.textDisabled&&armed?t('Печать выключена. Попросите новое приглашение','Typing ended. Ask for a new invitation'):
        own?.text&&armed?t('Печать · Ctrl + Shift + P — пауза','Typing · Ctrl + Shift + P to pause'):
        parked?t('Выберите то же окно, чтобы сохранить места','Choose the same window to keep player seats'):
        onPause?why:waiting&&own.text?typingDevice:waiting?'P'+own.slot+' · '+labels[own.mode]:'';
      if($('playState').textContent!==label)$('playState').textContent=label;
      $('playState').title=isHost?all:label;
      $('playDetail').hidden=!detail;
      if(own?.cause!=='network'||!recoveryDeadline)$('playDetail').textContent=detail;
      const stopAll=canStopAll();
      $('playReview').hidden=stopAll||!waiting;
      stopButton.hidden=!stopAll&&waiting;
      stopButton.querySelector('span').textContent=stopAll?t('Остановить управление','Stop control'):
        returning?t('Отменить возврат','Cancel return'):typing?endControl:t('Вернуть ход','Return turn');
      stopButton.querySelector('kbd').hidden=stopAll;
      stopButton.title=stopAll?'Ctrl + Shift + F9':'Ctrl + Shift + F8';
      stopButton.setAttribute('aria-keyshortcuts',stopAll?'Control+Shift+F9':'Control+Shift+F8');
    }
    stageChanged();
    if(!enabled()){
      if(!dialog.hidden)close();
      if(!state.controlLost&&!reserved())release();
      return;
    }
    if(dialog.hidden)return;
    people(list,isHost,own);
    const current=$('playCurrent');
    current.hidden=true;
    if(returning&&restoring){
      $('playContext').textContent=title;
      $('playSeatLobby').hidden=$('playGuest').hidden=$('playHost').hidden=launcher.hidden=true;
      picker.stop();showPreview(false);
      current.hidden=false;
      current.querySelector('strong').textContent=$('playState').textContent;
      current.querySelector('p').textContent=$('playDetail').textContent;
      $('playReturn').textContent=manual?resume.textContent:paused;
      $('playGiveBack').textContent=stopButton.querySelector('span').textContent;
      return;
    }
    $('playGiveBack').textContent=own?.text||own?.textDisabled?endControl:t('Вернуть ход','Return turn');
    if(viewer){
      $('playContext').textContent=t('Игровая сессия','Game session');
      $('playSeatLobby').hidden=$('playGuest').hidden=$('playHost').hidden=launcher.hidden=true;
      picker.stop();showPreview(false);
      return;
    }
    $('playInvite').hidden=state.session?.role!=='host';
    launcher.hidden=!!own||!!grants.length||!!snapshot.sharing||!!state.sharing;
    if(!hotkey.disabled)hotkey.checked=!!snapshot.launcher;
    $('playHost').hidden=!isHost;$('playGuest').hidden=isHost||!own;
    if(!isHost){
      xbox.reset();
      if(waiting){$('playSeatLobby').hidden=launcher.hidden=true;$('playContext').textContent=person(waiting.peer);}
      if(!own){picker.stop();showPreview(false);return;}
      if(own.phase!=='offered'){
        $('playGuest').hidden=true;
        current.hidden=false;picker.stop();showPreview(false);
        $('playContext').textContent=person(own.peer);
        current.querySelector('strong').textContent=(own.text||own.textDisabled?assistTitle:'P'+own.slot)+' · '+chip(own);
        current.querySelector('p').textContent=own.text?typingDevice:details[own.mode]+(own.textDisabled?t(' · Для печати получите новое разрешение',' · Request typing access again'):'');
        $('playReturn').textContent=resume.hidden?t('К трансляции','Back to stream'):resume.textContent;
        return;
      }
      const name=person(own.peer),ready=watching();
      showPreview(ready,own.text);
      $('playContext').textContent=ready?(own.text?assistTitle:t('Приглашение на ход','Turn invitation')):t('Сначала откройте трансляцию','Open the stream first');
      $('playInitial').textContent=Array.from(name)[0]?.toUpperCase()||'•';
      $('playOffer').textContent=name;
      $('playOffer').title=name;
      $('playSeat').hidden=!!own.text;
      $('playSeat').textContent='P'+own.slot;
      dialog.querySelector('.play-keys > div:last-child span').textContent=own.text?endControl:t('Вернуть ход','Return turn');
      $('playWatch').textContent=own.text?t('Смотреть окно','View window'):t('Смотреть игру','Watch game');
      $('playDevice').textContent=own.text?typingDevice:own.keysForPad?t('Клавиши · ','Keys · ')+details.actions:details[own.mode];
      $('playConsent').textContent=ready&&own.mode==='xbox'?
        t('Оба стика, курки и кнопки передаются на системный геймпад ведущего. Для продолжения после паузы нажмите «Продолжить».','Both sticks, triggers and buttons go to a system controller on the host PC. After a pause select Resume.'):
        ready&&own.text?
        t('Щёлкните в поле на странице или в документе. Если ведущий разрешил поиск в Chrome, щёлкните по тексту адресной строки, введите запрос и нажмите Enter. Пауза отменяет печать.','Click a field on the page or in a document. If the host allowed Chrome search, click the text in the address bar, type a query and press Enter. Pausing ends typing access.'):
        ready&&own.keysForPad?
        t('Ваш геймпад будет нажимать клавиши. Проверьте устройство и кнопки. Для отдельного геймпада попросите ведущего выбрать XInput.',
          'Your controller will send key presses. Check your device and buttons. Ask the host for XInput if you need a separate controller.'):
        ready?
        t('Зелёная рамка покажет, когда управление у вас.','A green border shows when you have control.'):
        t('Откройте показ и проверьте окно. Управление включится только с вашего согласия.','Open the stream and check the window. You decide whether to take control afterwards.');
      $('playKeyPause').hidden=!own.retain;
      $('playKeyPause').querySelector('kbd').textContent=own.text?'Ctrl + Shift + P':'P';
      dialog.querySelector('.play-keys kbd').textContent=own.text?'Ctrl + Shift + F':'F';
      $('playAccept').hidden=!ready;
      const inputReady=picker.update(own,ready);
      $('playAccept').disabled=busy||!ready||!inputReady;
      $('playWatch').hidden=watching();
      if(ready&&$('playWatch').disabled){
        $('playWatch').disabled=false;status.textContent='';
        if(!$('playStartLarge').hidden)large.focus({preventScroll:true});
        else $('playDecline').focus({preventScroll:true});
      }else if(!watching()&&state.selectedPeerId!==gameHost())$('playWatch').disabled=false;
      return;
    }
    picker.stop();showPreview(false);
    const selected=snapshot.sharing&&state.sharing&&state.playToken;
    const parkedSeats=!selected&&grants.length>0;
    $('playContext').textContent=selected&&restricted?t('Показ окна','Window sharing'):assisting?t('Управление окном','Control one window'):parkedSeats?t('Места игроков сохранены','Player seats reserved'):
      !selected?t('Вы ведущий','You are hosting'):grants.length?t('Игроки и управление','Players and controls'):t('Управление','Controls');
    $('playIntro').hidden=!parkedSeats;
    $('playIntro').textContent=t('Выберите прежнее окно, чтобы сохранить места.','Choose the same window to keep player seats.');
    $('playSourceLabel').textContent=selected?t('В эфире','Live'):t('Игра или приложение','Game or application');
    $('playTarget').textContent=selected?state.shareTitle:parkedSeats?t('Показ на паузе','Sharing paused'):t('Окно не выбрано','No window selected');
    $('playTarget').title=$('playTarget').textContent;
    $('playChoose').textContent=selected?t('Сменить окно','Change window'):parkedSeats?t('Возобновить показ','Resume sharing'):t('Выбрать окно','Choose window');
    $('playChoose').classList.toggle('button-primary',!selected);
    $('playChoose').classList.toggle('button-secondary',!!selected);
    dialog.classList.toggle('game-selected',!!selected);
    $('playSafety').hidden=!!(selected&&restricted);
    $('playSafety').textContent=assisting?t('Только выбранное окно. При переключении ввод приостанавливается. Не открывайте пароли, терминалы и приватные данные.','Only the selected window. Switching away pauses input. Keep passwords, terminals and private data closed.'):gameSafety;
    $('playHelp').hidden=!selected||!restricted||!!dialog.closest('#playOverlay');
    $('playShortcuts').hidden=restricted||!selected&&!grants.length;
    const overlay=$('playOverlayInfo'),offline=snapshot.overlay==='unavailable';
    overlay.hidden=!selected||restricted||assisting;
    overlay.querySelector('span').textContent=offline?t('Оверлей недоступен. Назначайте управление здесь.','Overlay unavailable. Assign controls here.'):t('Оверлей в игре','In-game overlay');
    overlay.querySelector('kbd').hidden=offline;
    overlay.querySelector('kbd').textContent=t('Shift + Ё','Shift + `');
    const rows=$('playGrants');
    const pendingSeats=(snapshot.recovering||[]).filter(r=>r.role==='host');
    const displayed=grants.concat(pendingSeats.map(r=>({...r,grant:r.prior,phase:'returning'})));
    const order=JSON.stringify([assisting,...displayed.map(g=>[g.peer,g.channel,g.grant,g.slot,g.mode,g.phase,g.cause,person(g.peer)])]);
    if(rosterKey!==order){
      rosterKey=order;
      const focused=document.activeElement;
      rows.replaceChildren();
      for(const g of displayed){
        const row=document.createElement('div'),seat=document.createElement('b'),name=document.createElement('strong');
        const info=document.createElement('div'),phase=document.createElement('span'),end=document.createElement('button');
        row.className='play-grant';row.dataset.phase=g.phase;
        seat.textContent=assisting?Array.from(person(g.peer))[0]?.toUpperCase()||'•':'P'+g.slot;
        if(assisting)seat.setAttribute('aria-hidden','true');
        name.textContent=name.title=person(g.peer);name.dir='auto';
        phase.textContent=g.phase==='returning'?t('Восстанавливаем связь…','Reconnecting…'):chip(g)+' · '+labels[g.mode];info.append(name,phase);
        end.textContent=t('Отозвать','Revoke');end.className='button button-secondary';
        end.setAttribute('aria-label',end.textContent+' · '+person(g.peer)+(assisting?'':' · P'+g.slot));
        grantFocus.mark(end,'revoke',g);
        end.onclick=()=>stop(g);row.append(seat,info,end);rows.append(row);
      }
      grantFocus.restore(focused,rows,$('playClose'));
    }
    for(const [i,g] of grants.entries()){
      const line=rows.children[i]?.querySelector('span');
      if(!line)continue;
      let ms=line.parentElement.querySelector('.play-ms');
      if(!ms){ms=document.createElement('small');ms.className='play-ms';line.after(ms);}
      delay(ms,g.responseMs);
      const device=labels[g.mode]+(Number.isInteger(g.xboxIndex)?' · #'+(g.xboxIndex+1):'')+(g.text?t(' · Печать',' · Typing'):g.textDisabled?t(' · Печать отключена',' · Typing ended'):'');
      line.textContent=chip(g)+' · '+device;
      if(g.textBlocked)line.textContent+=t(' · Выберите поле на странице или в документе',' · Click a field on the page or in a document');
    }
    const eligible=list.filter(p=>!p.grant);
    const verified=!restricted&&state.playToken===seatToken&&capability==='yes';
    $('playOptionTitle').textContent=assisting?t('Параметры курсора','Cursor options'):t('Параметры игры','Play options');
    $('playOptions').hidden=!verified||!selected;
    $('playQuickSeats').parentElement.hidden=$('playQuickHint').hidden=assisting;
    const settings=[snapshot.quickSeats&&!assisting?t('Места','Seats'):'',snapshot.namedCursor?t('Имена','Names'):''].filter(Boolean);
    $('playOptionSummary').textContent=settings.join(' · ');
    if(!savingOptions){
      $('playQuickSeats').checked=!!snapshot.quickSeats;$('playNamedCursor').checked=!!snapshot.namedCursor;
    }
    const reason=viewOnly?reasons['view-only']:state.playToken===seatToken?reasons[capability]:null;
    $('playSupport').textContent=selected&&!verified?(reason||t('Проверяем совместимость окна…','Checking window compatibility…')):'';
    $('playSupport').hidden=!$('playSupport').textContent;
    $('playGrant').hidden=!selected||!verified||!eligible.length||!!pendingSeats.length;
    const usingTurns=turns.hostView(list,!!(selected&&verified&&!assisting),pendingSeats.some(p=>p.allowed));
    $('playGrants').hidden=usingTurns&&!pendingSeats.length;
    if(usingTurns)$('playContext').textContent=t('Доступ к управлению','Control access');
    if(usingTurns){$('playGrant').hidden=$('playRequests').hidden=true;}
    // One-click offers already show the proposed seat and device. Keep
    // alternatives accessible without displaying a second offer by default.
    const compact=!assisting&&!$('playGrant').hidden&&eligible.some(p=>p.request&&quick(p)==='offer');
    if(!compact)showManual=false;
    manualButton.hidden=!compact;
    manualButton.textContent=showManual?t('Скрыть настройку','Hide manual controls'):t('Настроить вручную','Adjust manually');
    manualButton.setAttribute('aria-expanded',String(showManual));
    if(compact&&!showManual)$('playGrant').hidden=true;
    $('playEmpty').hidden=usingTurns||!verified||!selected||!!eligible.length||!!displayed.length;
    const slotIds=new Set(grants.map(g=>g.slot));
    const taken=displayed.length>0;
    for(const input of modes){
      const gameOnly=assisting&&input.value==='xbox';
      input.parentElement.hidden=gameOnly;
      input.disabled=taken||gameOnly;
    }
    $('playSlot').closest('label').hidden=assisting;
    $('playGrant').classList.toggle('assist-window',assisting);
    const selectedMode=mode();
    const slots=selectedMode==='xbox'?[2,3,4,1]:Array.from({length:8},(_,i)=>(i+1)%8+1).filter(slot=>!slotIds.has(slot));
    const choice=recipient.resolve(list);
    const candidate=choice&&!choice.grant?choice:null;
    const entries=eligible.map(p=>[p.channel,person(p.peer)]);
    if(!candidate)entries.unshift(['',assisting?t('Выберите друга','Choose a friend'):t('Выберите игрока','Choose a player')]);
    selectOptions($('playPeer'),entries);
    $('playPeer').value=candidate?.channel||'';
    selectOptions($('playSlot'),slots.map(n=>[String(n),'P'+n]));
    $('playSlot').disabled=!slots.length||!selectedMode;
    const reviewing=!!candidate?.request;
    const keysInstead=candidate?.request?.mode==='pad'&&selectedMode==='actions';
    const xboxReady=xbox.update(selectedMode==='xbox'&&verified&&!dialog.hidden&&!$('playGrant').hidden&&selected?state.playToken:null,candidate,$('playSlot').value);
    const canType=verified&&selectedMode==='both'&&candidate?.commands===true;
    const key=canType?JSON.stringify([state.playToken,candidate.channel,candidate.request?.id,$('playSlot').value]):'';
    if(key!==permissionKey||!canType)$('playText').checked=false;
    const canSearch=canType&&chromeToken===state.playToken&&$('playText').checked&&!$('playGrant').hidden;
    searchRow.hidden=!canSearch;
    if(!canSearch)searchOptIn.checked=false;
    permissionKey=key;
    $('playTextRow').hidden=!canType;
    $('playTextRow').querySelector('span').textContent=assisting?t('Разрешить печать до паузы','Allow typing until paused'):
      t('Разрешить печать до паузы в обычных полях Windows и на страницах браузера','Allow typing until paused in supported Windows and web fields');
    $('playPadHint').textContent=!selectedMode?t('Сначала верните ход у текущего игрока.','Revoke the current turn first.'):
      canSearch?(searchOptIn.checked?
        t('Друг сможет щёлкнуть по адресной строке Chrome и искать по Enter до паузы. В подсказках может быть ваша история.','Your friend can click the Chrome address bar and search with Enter until you pause. Suggestions may show your history.'):
        t('На странице Enter запускает поиск. Адресная строка закрыта.','Enter runs a search on the page. The address bar is off limits.')):
      assisting&&canType?($('playText').checked?
        t('Друг сможет печатать в документе или в поле на странице. Адресная строка и пароли недоступны.','Your friend can type in documents or fields on a page. The address bar and password fields are off limits.'):
        t('Чтобы друг мог набирать текст в документе или на странице, разрешите печать.','Enable typing so your friend can enter text in documents or on web pages.')):
      selectedMode==='xbox'?t('Только для локальной игры. При потере фокуса геймпад отключается.','For local play only. Leaving the game disconnects the controller.'):
      selectedMode==='pointer'?t('Левая и правая кнопки, прокрутка. Esc оставляет ход у гостя.','Left and right buttons, scrolling. Esc keeps the turn with the guest.'):
      (keysInstead?t('Геймпад → клавиши · ','Controller → keys · '):'')+details[selectedMode]+
      (candidate?.commands?t(' и Esc.',' and Esc.'):'')+
      ($('playText').checked&&canType?t(' Открывайте только доверенные страницы без личных данных.',' Only share trusted pages without private data.'):keysInstead||assisting?'':t(' Можно использовать геймпад.',' A controller can send these keys.'));
    $('playOfferBtn').textContent=assisting?t('Предложить управление','Offer control'):selectedMode==='xbox'?t('Предложить XInput · P','Offer XInput · P')+$('playSlot').value:keysInstead&&$('playSlot').value&&!candidate.seatPending?
      t('Предложить клавиши · P','Offer keys · P')+$('playSlot').value:candidate?.seatPending?t('Подключение…','Connecting…'):reviewing&&$('playSlot').value?
      t('Предложить место P','Offer seat P')+$('playSlot').value:t('Предложить ход','Offer a turn');
    $('playOfferBtn').disabled=$('playGrant').hidden||busy||!selected||!verified||!candidate||candidate.seatPending||!slots.length||!selectedMode||selectedMode==='xbox'&&!xboxReady;
    if(deferredReview&&selected&&verified){
      const pending=deferredReview;deferredReview=null;
      if(pending.request.id===candidate?.request?.id)review(candidate);
    }
  }
  function changed(s){
    const previousDirect=directWatch();
    const previous=local(),couldPlay=!!waitingTurn()||!!previous?.sharedTurn;
    const priorRequests=new Set(snapshot.peers.map(p=>p.request?.id).filter(Boolean));
    const requested=snapshot.peers.find(p=>p.peer===gameHost())?.request;
    const wasOffered=new Set(snapshot.peers.filter(g=>g.phase==='offered').map(g=>g.grant));
    const removed=snapshot.peers.filter(old=>!s.peers.some(row=>row.channel===old.channel));
    const oldGame=snapshot.game;
    const bids=new Set(snapshot.peers.filter(p=>p.proposed).map(p=>p.bid));
    const waiting=new Set(snapshot.pairs?.filter(p=>p.phase==='incoming').map(p=>p.key));
    const previousDelegation=delegation();
    snapshot=s;
    const next=delegation();
    if(previousDelegation?.id!==next?.id||previousDelegation?.peer!==next?.peer||
        previousDelegation?.host!==next?.host||previousDelegation?.waiting!==next?.waiting)
      delegationChanged?.(previousDelegation,next);
    state.media?.playRecovery?.(s.peers);
    if(enabled()){
      for(const row of s.pairs||[])if(row.phase==='incoming'&&!waiting.has(row.key))
        toast(row.name+t(' предлагает прямую связь для игры',' wants to connect for play'));
      if(s.game?.phase==='live'&&oldGame?.phase!=='live'&&!previousDelegation?.waiting)
        toast(host()?t('Вы ведёте игру. Выберите окно в «Играть вместе».','You host the game now. Choose a window in Play together.'):
          t('Игру ведёт ','Game hosted by ')+person(gameHost()));
      if(s.game?.phase==='local'&&['live','returning','releasing'].includes(oldGame?.phase))
        toast(t('Игра возвращена создателю комнаты.','Game hosting returned to the room creator.'));
      if(state.session.role==='host')for(const p of s.peers)if(p.proposed&&!bids.has(p.bid))
        toast(person(p.peer)+t(' предлагает свою игру',' offered to host a game'));
    }
    for(const row of removed)state.media?.playLost?.(row);
    // A fresh authenticated grant can arrive before the updated roster.
    // Carry only the local decision here. Focus and live video are checked
    // independently before any controller can resume.
    const mine=local()||s.peers.find(p=>p.gameRole==='guest'&&p.peer===gameHost()&&p.grant&&
      !!accepted&&(p.resumedFrom===accepted||p.grant===accepted));
    if(enabled()&&host()){
      // Once the offer is visible we may keep this same person selected
      // for a retry. Never auto-select someone else.
      const offered=s.peers.find(p=>p.grant&&p.channel===$('playPeer').value);
      if(offered)recipient.pick(offered);
      for(const row of s.peers)if(row.request&&!priorRequests.has(row.request.id)){
        toast(person(row.peer)+t(' просит место P',' requests seat P')+row.request.slot);
      }
    }else if(requested&&!mine&&s.peers.some(p=>p.peer===gameHost()&&p.seatRequests&&!p.request)){
      toast(t('Заявка на место закрыта.','Seat request closed.'));
    }
    offerClock(mine?.phase==='offered'?mine:null);
    recoveryClock(mine);
    if(accepted&&mine?.resumedFrom===accepted){
      if(mine.direct&&previousDirect&&previousDirect.peer!==mine.peer)preserveDirectWatch?.(previousDirect);
      if(mine.direct)returnView=false;
      needFrame=true;frames.clear();
      accepted=mine.grant;
      gameView(mine.peer,mine);
    }
    if(accepted&&accepted!==mine?.grant){
      if(reserved()){needFrame=true;frames.clear();returnView=false;disarmSurface(true);gameView(null);}
      else disarmSurface();
    }
    if(mine?.resumable&&['network','await'].includes(mine.cause))needFrame=true;
    if(mine?.phase!=='paused')frames.clear();
    if(mine?.phase==='paused'){
      if(mine.mode==='xbox'&&!mine.resumable&&previous?.phase!=='paused')manual=true;
      if(!mine.resumable&&(mine.cause==='network'||mine.cause==='await')&&
         (previous?.round!==mine.round||previous?.cause!==mine.cause))manual=true;
      if(mine.cause==='screen'&&!manual)returnView=true;
      if(armed)disarmSurface(true);
    }
    if(!!mine?.textBlocked!==!!previous?.textBlocked)showBar();
    if(mine?.textDisabled&&!previous?.textDisabled)toast(t('Печать отключена. Для продолжения попросите новое разрешение.','Typing ended. Request permission again to type.'));
    if(mine?.phase==='offered'&&!dialog.hidden)status.textContent='';
    if(mine?.phase==='active'&&armed!==mine.grant){
      if(accepted!==mine.grant){stop(mine);return;}
      if(manual||editing()||!watching()||!document.hasFocus()){
        suspend(manual||editing()?'manual':!watching()?'view':'focus');return;
      }
      armed=mine.grant;needFrame=false;
      showBar();gameView(mine.peer);
      const mini=$('playMini');
      const draw=controller?.profile?.mini?controllerFigure(mini,controller.model):null;
      let shown=-Infinity;
      disarm=armGameSurface({element:$('playSurface'),video,mode:mine.mode,controller,
        preview:draw?pad=>{
          mini.hidden=!pad;
          const now=performance.now();
          if(pad&&now-shown>=16){shown=now;draw(pad);}
        }:null,
        centerHint:waiting=>{centerPad=waiting;showBar();refresh();},
        typing:()=>local()?.text===true,
        sendKey:state=>{
          const s=local();
          if(!s?.commands||s.phase!=='active'||s.grant!==mine.grant||s.round!==mine.round||!armed||
              document.activeElement!==$('playSurface')||document.hidden||!document.hasFocus())return;
          void command({op:'key',peer:s.peer,grant:s.grant,round:s.round,state});
        },
        live:watching,toggleFullscreen:()=>full.click(),stop:suspend,sample:sample=>void command({op:'sample',peer:mine.peer,grant:mine.grant,round:mine.round,state:sample})});

    }
    if(waitingTurn()&&!couldPlay&&enabled()){
      toast(t('Вам разрешили брать ход. Откройте показ игры.','You can take turns. Open the game stream.'));
      showBar();
    }
    if(s.reason&&enabled()&&!(s.reason==='stopped'&&(waitingTurn()||host()&&s.peers.some(p=>p.allowed)))){
      const hostSide=host()!==!!s.remote;
      let message=reasons[s.reason]||t('Доступ к игре отозван.','Game control revoked.');
      if(s.reason==='focus')message=hostSide?t('Ведущий переключился с игры.','The host switched away from the game.'):t('Гость переключился с игры.','The guest switched away from the game.');
      if(s.reason==='stopped')message=hostSide?t('Ведущий отозвал управление.','The host revoked control.'):t('Гость вернул ход.','The guest returned the turn.');
      if(!host()&&wasOffered.size&&!mine){
        if(!dialog.hidden)close();
        if(s.reason!=='declined')toast(s.reason==='timeout'?
          t('Время приглашения истекло. Попросите ведущего предложить ход ещё раз.','Invitation expired. Ask the host to offer another turn.'):message);
      }else if(!dialog.hidden)status.textContent=message;
      else if(s.reason!=='declined'&&!active().length&&visible()&&(host()?snapshot.sharing:watching())){
        $('playResult').textContent=message;
        $('playHint').textContent=host()?t('Для нового хода откройте оверлей в игре или выберите друга здесь.','To offer another turn, use the overlay in the game or choose a friend here.'):
          t('Только просмотр. Для управления нужно новое приглашение.','Viewing only. You need a new invitation to play.');
        $('playAgain').hidden=!host();$('playAgain').textContent=t('Выбрать игрока','Choose player');
        ended.hidden=false;
      }else if(s.reason!=='declined'||host())toast(message);
    }
    if(host()&&!dialog.hidden&&active().some(g=>wasOffered.has(g.grant)&&(g.phase==='waiting'||g.phase==='paused'&&g.cause==='host'))){
      toast(t('Вернитесь в игру. Ctrl + Shift + F9 останавливает управление.','Switch back to the game. Ctrl + Shift + F9 stops control.'));
    }
    refresh();
  }
  const chatTab=$('chatHeading'),playTab=$('playTab');
  const cover=roomOverlay({$,t,enabled,visible,show,close,turn:()=>local()?.grant,resume:()=>{
    // Only undo the guest pause created by opening this overlay. Network
    // recovery and controllers requiring a fresh confirmation stay paused.
    const mine=local();
    if(!manual||!mine?.retain||mine.grant!==accepted||armed||repairingPair()||!watching()||
       mine.mode==='xbox'&&!mine.resumable)return;
    // A fast close may beat the pause acknowledgement on a slow route.
    // Drop only the panel's pause intent. checkReturn still waits for the
    // host's guest-pause round and rechecks focus, video and permission.
    if(mine.phase==='active'||mine.phase==='paused'&&['away','guest'].includes(mine.cause)){
      manual=false;stageChanged();
    }
  }});
  const isGiveBack=e=>e.code==='F8'&&e.ctrlKey&&e.shiftKey&&!e.altKey&&!e.metaKey;

  function close(){
    cover.unmount();
    if(dialog.hidden)return;
    tabs.select('chatHeading');
    searchOptIn.checked=false;
    picker.stop();$('playWatch').disabled=false;large.checked=false;showPreview(false);
    $('playText').checked=false;permissionKey='';xbox.reset();
    sidebar();
  }
  function chat(){
    if(dialog.hidden)tabs.select('chatHeading');else close();
    sidebar(true);chatTab.focus({preventScroll:true});
  }
  function pauseForSettings(){
    if(accepted)suspend('manual');
  }
  function show(over=false){
    if(!enabled())return;
    if(armed)suspend('manual');
    if(dialog.hidden){status.textContent='';tabs.select('playTab');dialog.scrollTop=0;}
    if(over!==true)sidebar(true);
    refresh();
    if(!dialog.hidden){
      if(over!==true)playTab.focus({preventScroll:true});
      void checkSeats();
    }
  }
  $('playReturn').onclick=()=>{
    if(repairingPair()){(manual?resume:pauseButton).click();return;}
    close();sidebar(false);if(!resume.hidden)resume.click();
  };
  $('playGiveBack').onclick=()=>release();
  $('playPeer').onchange=()=>{
    recipient.pick(players().find(p=>p.channel===$('playPeer').value&&!p.grant));
    deferredReview=null;status.textContent='';refresh();
  };
  searchOptIn.onchange=$('playText').onchange=$('playSlot').onchange=$('playMode').onchange=()=>{
    refresh();
    // Only follow an explicit user choice. Network updates never scroll the panel.
    const action=$('playOfferBtn'),form=$('playGrant');
    if(!form.hidden&&form.offsetHeight<dialog.clientHeight-20)
      action.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
  };
  for(const name of ['gamepadconnected','gamepaddisconnected'])window.addEventListener(name,event=>{
    if(dialog.hidden)return;
    if(name==='gamepaddisconnected')picker.unplug(event.gamepad?.index);
    if(host())void checkSeats();else refresh();
  });
  window.addEventListener('gamepaddisconnected',event=>{
    if(event.gamepad?.index===controller?.index&&controller&&accepted)release('pad');
  });
  btn.onclick=$('playReview').onclick=show;
  $('playStop').onclick=()=>canStopAll()?void command({op:'emergency'}):release();
  $('playClose').onclick=()=>{close();sidebar(false);btn.focus({preventScroll:true});};
  $('playChoose').onclick=()=>{
    if(!snapshot.sharing&&!active().length){
      const requests=players().filter(p=>p.request);
      deferredReview=requests.length===1?requests[0]:null;
      if(deferredReview)recipient.pick(deferredReview);
    }
    close();choose();
  };
  $('playInvite').onclick=()=>{close();invite();};
  $('playWatch').onclick=()=>{
    if(!local()||busy)return;
    view(gameHost());
    $('playWatch').disabled=true;
    status.textContent=local()?.text?t('Ждём изображение окна…','Waiting for the shared window…'):t('Ждём изображение игры…','Waiting for game video…');
    refresh();
  };
  $('playDecline').onclick=()=>{stop(local(),'decline');close();};
  $('playAccept').onclick=async()=>{
    const s=local();
    if(!enabled()||s?.phase!=='offered'||!watching()||busy)return;
    controller=picker.choice();
    if((s.mode==='xbox'||picker.required())&&!controller){refresh();return;}
    const expand=large.checked&&!$('playStartLarge').hidden;
    busy=true;manual=returnView=false;accepted=s.grant;close();
    if($('roomPage').classList.contains('compact-room'))sidebar(false);
    // Start draining a spectator buffer during the handshake. Gameplay
    // still requires a live picture, host confirmation and local focus.
    gameView(s.peer,s);
    if(!await command({op:'accept',peer:s.peer,grant:s.grant,...(s.text?{text:true}:{}),...(s.mode==='xbox'?{confirmXbox:true}:controller?{mappedPad:true}:{})})){
      if(accepted===s.grant)disarmSurface();
      toast(t('Приглашение недоступно. Запросите новый ход.','Invitation unavailable. Ask for another turn.'));
    }else if(expand&&local()?.grant===s.grant&&accepted===s.grant&&watching()&&!document.fullscreenElement&&document.hasFocus()){
      // The windowed turn stays available if the OS refuses full screen.
      await stage.requestFullscreen().catch(()=>toast(t('Остались в окне. Для полного экрана нажмите F.','Still in windowed mode. Press F for full screen.')));
    }
    busy=false;refresh();
  };
  $('playOfferBtn').onclick=async()=>{
    const s=recipient.resolve(players().filter(p=>!p.grant));
    if(!s||s.channel!==$('playPeer').value||busy||!state.playToken||!mode()||$('playOfferBtn').disabled)return;
    status.textContent='';busy=true;refresh();
    const result=await command({op:'offer',token:state.playToken,peer:s.peer,channel:s.channel,request:s.request?.id,
      slot:Number($('playSlot').value),mode:mode(),...(mode()==='xbox'&&$('playXboxConsent').checked?{confirmXbox:true}:{}),...(!$('playTextRow').hidden&&$('playText').checked?
        {text:true,...(!searchRow.hidden&&searchOptIn.checked&&chromeToken===state.playToken?{addressBar:true}:{})}:{})});
    if(result!==true)status.textContent=result==='shortcut'?t('Сочетание Ctrl + Shift + F9 занято. Управление не выдано.','Ctrl + Shift + F9 is in use. Control was not granted.'):
      t('Участник или место недоступны. Проверьте соединение.','Player or seat unavailable. Check the connection.');
    busy=false;refresh();
  };
  window.addEventListener('blur',()=>suspend('focus'));
  window.addEventListener('focus',stageChanged);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)suspend('focus');else stageChanged();});
  video.addEventListener('timeupdate',()=>{
    stageChanged();
    if(waitingTurn()&&$('playQuickTurn').hidden===watching())refresh();
  });
  document.addEventListener('keydown',e=>{
    if(!e.isTrusted||e.defaultPrevented||e.repeat)return;
    // The local stop shortcut also works in the short gap after a
    // resume request and before the input surface has regained focus.
    if(isGiveBack(e)&&!editing()&&(reserved()||accepted&&local()?.grant===accepted)){
      e.preventDefault();release();return;
    }
    if(!visible())return;
    if(isGiveBack(e)&&!editing()&&waitingTurn()&&watching()){
      e.preventDefault();void takeTurn();return;
    }
    if(local()?.phase!=='paused'&&!reserved()&&!repairingPair())return;
    if(isGiveBack(e)){e.preventDefault();release();return;}
    if(editing())return;
    if(e.code==='KeyP'&&!e.altKey&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&
       (e.target===document.body||stage.contains(e.target))){
      if(manual&&!resume.hidden){e.preventDefault();resume.click();}
      else if(!manual&&!pauseButton.hidden){e.preventDefault();pauseButton.click();}
    }
  });
  video.addEventListener('playing',refresh);
  video.addEventListener('resize',()=>{if(!dialog.hidden&&!host())refresh();});
  function interrupt(){
    // The main process alone decides whether the admission survived.
    // Keep local intent (including an explicit pause) but no input or video.
    frames.clear();returnView=false;disarmSurface(true);gameView(null);
    if(reserved())toast(t('Место сохранено. Ctrl + Shift + F8 отменяет возврат.','Seat reserved. Ctrl + Shift + F8 cancels the return.'));
    if(!dialog.hidden)close();
    showPreview(false);offerClock(null);recoveryClock(null);
    btn.hidden=bar.hidden=ended.hidden=true;
  }
  function reset(){
    showManual=false;
    $('playOptions').open=$('playPeople').open=false;
    seats.reset();turns.reset();recipient.reset();deferredReview=null;checkId++;xbox.reset();
    hosting.reset();picker.stop();release();controller=null;seatToken=capability='';chromeToken=null;searchOptIn.checked=false;snapshot={peers:[],sharing:false};state.playToken=null;
    if(!dialog.hidden)close();
    offerClock(null);recoveryClock(null);showPreview(false);rosterKey='';$('playGrants').replaceChildren();
    btn.hidden=bar.hidden=ended.hidden=true;clearTimeout(hideTimer);
  }
  const playing=(peer,channel)=>active().find(g=>g.peer===peer&&g.channel===channel&&g.phase==='active');
  // Bind the proposed recipient to this connection before the window picker opens.
  // A reconnect or a changed request requires the host to choose again.
  function windowRecipient(peer){
    const choice=recipientSelection();
    const list=players();
    choice.pick(peer?list.find(p=>p.peer===peer):list.length===1?list[0]:null);
    return choice;
  }
  function prepareWindow(choice){
    if(!host()||active().length)return;
    deferredReview=null;recipient.pick(choice?.resolve(players()));permissionKey='';$('playText').checked=false;
    modes.find(m=>m.value==='both').checked=true;
    xbox.reset();
  }
  return {show,chat,close,pauseForSettings,cover,playing,role,delegation,directWatch,windowRecipient,prepareWindow,hasControl:()=>!!active().length,hasSeats:()=>host()&&(active().some(g=>g.retain&&g.phase!=='offered')||snapshot.recovering?.some(p=>p.active&&p.role==='host')),refresh,interrupt,reset,release,changed,leaveView,viewSelected,stageChanged,wire(event){
    return command(event);
  }};
}
