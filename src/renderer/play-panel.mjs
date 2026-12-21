import {language} from './locale.mjs';
import {armGameSurface} from './play-input.mjs';
import {controllerPicker} from './play-controller.mjs';
import {controllerFigure} from './input-diagrams.mjs';

const t=(ru,en)=>language==='en'?en:ru;
const title=t('Играть вместе','Play together');
const labels={
  pointer:t('Мышь · левая и правая кнопки','Mouse · left and right buttons'),
  actions:t('Стрелки, пробел, Enter, Home и End','Arrows, Space, Enter, Home and End'),
  both:t('Мышь и клавиши','Mouse and keys'),
  pad:t('Геймпад','Controller')
};
const details={...labels,both:t('Обе кнопки мыши, стрелки, пробел, Enter, Home и End','Both mouse buttons, arrows, Space, Enter, Home and End')};
const reasons={
  emergency:t('Управление остановлено ведущим.','The host stopped control.'),
  timeout:t('Ответа нет. Для нового хода нужно приглашение.','Timed out. A new invitation is needed.'),
  focus:t('Окно потеряло фокус. Управление остановлено.','Focus changed. Control stopped.'),
  unsupported:t('Это окно не поддерживает игровой ввод LINK. Просмотр доступен.','This window does not support LINK game controls. You can still watch.'),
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
export function playPanel({$,state,api,toast,choose,view,visible,invite,gameView}){
  let snapshot={peers:[],sharing:false},armed='',disarm=null,accepted='',controller=null,busy=false;
  let padMask=null,seatToken='',capability='',rosterKey='';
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
    if(!watching()){returnView=true;view(state.session.hostId);}
    stageChanged();
  };
  function showBar(){
    clearTimeout(hideTimer);bar.classList.remove('play-quiet');
    if(armed)hideTimer=setTimeout(()=>bar.classList.add('play-quiet'),2700);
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
  const host=()=>state.session?.role==='host';
  const enabled=()=>!!api.play&&state.environment?.platform==='win32'&&state.session?.direct&&!state.session.groupVoice&&!state.controlLost;
  const players=()=>snapshot.peers.filter(s=>state.peers.some(p=>p.id===s.peer));
  const person=id=>state.peers.find(p=>p.id===id)?.name||t('Участник','Participant');
  const active=()=>players().filter(s=>s.grant);
  const local=()=>!host()&&active().find(s=>s.peer===state.session?.hostId);
  const watching=()=>visible()&&state.selectedPeerId===state.session?.hostId&&!video.hidden&&video.videoWidth>0&&
    video.srcObject?.getVideoTracks().some(track=>track.readyState==='live'&&!track.muted)&&!video.paused&&!video.ended;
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
    void command({op,peer:s.peer,grant:s.grant,reason});
  }
  function disarmSurface(keep=false){
    const active=!!armed||!!accepted;
    disarm?.();disarm=null;armed='';
    $('playMini').hidden=true;$('playMini').replaceChildren();
    if(!keep){accepted='';manual=returnView=false;controller=null;}
    if(active){showBar();if(!keep)gameView(null);}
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
    if(id!==state.session.hostId){suspend('manual');return;}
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
    if(seatToken!==token){padMask=null;capability='';}
    seatToken=token;
    const value=await command({op:'seats',token});
    if(token!==state.playToken||!dialog.open)return;
    padMask=Number.isInteger(value)&&value>=0&&value<=15?value:null;
    capability=padMask!==null||value==='turn'?'yes':value==='unsupported'?'unsupported':'device';
    refresh();
  }
  const picker=controllerPicker($,t,selectOptions);
  function refresh(){
    const list=players(),grants=active(),own=local(),isHost=host();
    btn.hidden=!enabled()||(!isHost&&own?.phase!=='offered');
    if(!enabled()||grants.length||(isHost?!snapshot.sharing:state.selectedPeerId!==state.session.hostId))ended.hidden=true;
    btn.disabled=!!state.captureBusy||!state.ready;
    btn.classList.toggle('has-play',!!grants.length);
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
    if(!enabled()){
      if(dialog.open)dialog.close();
      release();return;
    }
    if(!dialog.open)return;
    $('playHost').hidden=!isHost;$('playGuest').hidden=isHost;
    if(!isHost){
      if(!own||own.phase!=='offered'){dialog.close();return;}
      const name=person(own.peer),ready=watching();
      showPreview(ready);
      $('playContext').textContent=ready?t('Приглашение на ход','Turn invitation'):t('Сначала откройте трансляцию','Open the stream first');
      $('playInitial').textContent=Array.from(name)[0]?.toUpperCase()||'•';
      $('playOffer').textContent=name;
      $('playOffer').title=name;
      $('playSeat').textContent='P'+own.slot;
      $('playDevice').textContent=details[own.mode];
      $('playConsent').textContent=ready?
        t('Зелёная рамка покажет, когда управление у вас.','A green border shows when you have control.'):
        t('Откройте показ, чтобы увидеть игру. Управление включится только с вашего согласия.','Open the stream to see the game. You decide whether to take control afterwards.');
      $('playKeyPause').hidden=!own.retain;
      $('playAccept').hidden=!ready;
      const inputReady=picker.update(own,ready);
      $('playAccept').disabled=busy||!ready||!inputReady;
      $('playWatch').hidden=watching();
      if(ready&&$('playWatch').disabled){
        $('playWatch').disabled=false;status.textContent='';
        if(!$('playStartLarge').hidden)large.focus({preventScroll:true});
        else $('playDecline').focus({preventScroll:true});
      }else if(!watching()&&state.selectedPeerId!==state.session.hostId)$('playWatch').disabled=false;
      return;
    }
    const selected=snapshot.sharing&&state.sharing&&state.playToken;
    const parkedSeats=!selected&&grants.length>0;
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
    const overlay=$('playOverlayInfo'),offline=snapshot.overlay==='unavailable';
    overlay.hidden=!selected;
    overlay.querySelector('span').textContent=offline?t('Оверлей недоступен. Назначайте управление здесь.','Overlay unavailable. Assign controls here.'):t('Оверлей в игре','In-game overlay');
    overlay.querySelector('kbd').hidden=offline;
    overlay.querySelector('kbd').textContent=t('Shift + Ё','Shift + `');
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
    const verified=state.playToken===seatToken&&capability==='yes';
    const reason=state.playToken===seatToken?reasons[capability]:null;
    $('playSupport').textContent=selected&&!verified?(reason||t('Проверяем совместимость окна…','Checking window compatibility…')):'';
    $('playSupport').hidden=!$('playSupport').textContent;
    $('playGrant').hidden=!selected||!verified||!eligible.length;
    $('playEmpty').hidden=!verified||!selected||!!eligible.length||!!grants.length;
    const slotIds=new Set(grants.map(g=>g.slot));
    const taken=grants.find(g=>g.mode!=='pad');
    const hasPads=padMask!==null&&state.playToken===seatToken;
    for(const input of modes){
      const pad=input.value==='pad';
      input.parentElement.hidden=pad&&!hasPads;
      input.disabled=pad?!hasPads:!!taken;
    }
    if(!mode()){
      const available=modes.find(input=>!input.disabled);
      if(available)available.checked=true;
    }
    const selectedMode=mode(),pad=selectedMode==='pad';
    const slots=Array.from({length:8},(_,i)=>(i+1)%8+1).filter(slot=>!slotIds.has(slot)&&(!pad||(padMask&(1<<(slot-1)))));
    selectOptions($('playPeer'),eligible.map(p=>[p.channel,person(p.peer)]));
    selectOptions($('playSlot'),slots.map(n=>[String(n),'P'+n]));
    $('playSlot').disabled=!slots.length||!selectedMode;
    $('playPadHint').textContent=!selectedMode?t('Мышь и клавиши заняты. Сначала отзовите ход у текущего игрока.','Mouse and keys are in use. Revoke the current turn first.'):
      !pad?details[selectedMode]+(selectedMode==='pointer'?'':t('. Гость может нажимать клавиши геймпадом.','. The guest can use a controller for these keys.')):slots.length?t('Показаны только свободные места P1–P4.','Only free seats P1–P4 are shown.'):t('Все места для геймпадов заняты.','All controller slots are in use.');
    $('playOfferBtn').disabled=busy||!selected||!verified||!eligible.length||!slots.length||!selectedMode;
  }
  function changed(s){
    const previous=local();
    const wasOffered=new Set(snapshot.peers.filter(g=>g.phase==='offered').map(g=>g.grant));
    snapshot=s;
    const mine=local();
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
    if(mine?.phase==='active'&&armed!==mine.grant){
      if(accepted!==mine.grant){stop(mine);return;}
      if(manual||editing()||!watching()||!document.hasFocus()){
        suspend(manual||editing()?'manual':!watching()?'view':'focus');return;
      }
      armed=mine.grant;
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
        live:watching,toggleFullscreen:()=>full.click(),stop:suspend,sample:sample=>void command({op:'sample',peer:mine.peer,grant:mine.grant,round:mine.round,state:sample})});

    }
    if(s.reason&&enabled()){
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
    refresh();
  }
  function show(){
    if(!enabled())return;
    status.textContent='';if(!dialog.open){dialog.showModal();dialog.scrollTop=0;}refresh();
    if(dialog.open){$('playClose').focus();void checkSeats();}
  }
  $('playMode').onchange=refresh;
  for(const name of ['gamepadconnected','gamepaddisconnected'])window.addEventListener(name,()=>{if(dialog.open)host()?void checkSeats():refresh();});
  window.addEventListener('gamepaddisconnected',event=>{
    if(event.gamepad?.index===controller?.index&&controller&&accepted)release('pad');
  });
  btn.onclick=$('playReview').onclick=show;
  $('playStop').onclick=()=>host()?void command({op:'emergency'}):release();
  $('playClose').onclick=()=>dialog.close();
  $('playChoose').onclick=()=>{dialog.close();choose();};
  $('playInvite').onclick=()=>{dialog.close();invite();};
  $('playWatch').onclick=()=>{
    if(!local()||busy)return;
    view(state.session.hostId);
    $('playWatch').disabled=true;
    status.textContent=t('Ждём изображение игры…','Waiting for game video…');
    refresh();
  };
  $('playDecline').onclick=()=>{stop(local(),'decline');dialog.close();};
  $('playAccept').onclick=async()=>{
    const s=local();
    if(!s||!watching()||busy)return;
    controller=picker.choice();
    if((s.mode==='pad'||picker.required())&&!controller){refresh();return;}
    const expand=large.checked&&!$('playStartLarge').hidden;
    busy=true;manual=returnView=false;accepted=s.grant;dialog.close();
    // Start draining a spectator buffer during the handshake. Gameplay
    // still requires a live picture, host confirmation and local focus.
    gameView(s.peer);
    if(!await command({op:'accept',peer:s.peer,grant:s.grant})){
      if(accepted===s.grant)disarmSurface();
      toast(t('Приглашение недоступно. Запросите новый ход.','Invitation unavailable. Ask for another turn.'));
    }else if(expand&&local()?.grant===s.grant&&accepted===s.grant&&watching()&&!document.fullscreenElement&&document.hasFocus()){
      // The windowed turn stays available if the OS refuses full screen.
      await stage.requestFullscreen().catch(()=>toast(t('Остались в окне. Для полного экрана нажмите F.','Still in windowed mode. Press F for full screen.')));
    }
    busy=false;refresh();
  };
  $('playOfferBtn').onclick=async()=>{
    const s=players().find(p=>p.channel===$('playPeer').value);
    if(!s||busy||!state.playToken||!mode()||$('playOfferBtn').disabled)return;
    status.textContent='';busy=true;refresh();
    const result=await command({op:'offer',token:state.playToken,peer:s.peer,channel:s.channel,
      slot:Number($('playSlot').value),mode:mode()});
    if(result!==true)status.textContent=result==='shortcut'?t('Сочетание Ctrl + Shift + F9 занято. Управление не выдано.','Ctrl + Shift + F9 is in use. Control was not granted.'):
      t('Участник или место недоступны. Проверьте соединение.','Player or seat unavailable. Check the connection.');
    busy=false;refresh();
  };
  window.addEventListener('blur',()=>suspend('focus'));
  window.addEventListener('focus',stageChanged);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)suspend('focus');else stageChanged();});
  video.addEventListener('timeupdate',stageChanged);
  document.addEventListener('keydown',e=>{
    if(!e.isTrusted||e.defaultPrevented||e.repeat||local()?.phase!=='paused'||!visible()||editing())return;
    if(e.code==='Escape'){e.preventDefault();release();return;}
    if(e.code==='KeyP'&&manual&&!resume.hidden&&!e.altKey&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&
       (e.target===document.body||stage.contains(e.target))){
      e.preventDefault();resume.click();
    }
  });
  dialog.addEventListener('close',()=>{
    if(dialog.open)return;
    picker.stop();$('playWatch').disabled=false;large.checked=false;showPreview(false);
  });
  video.addEventListener('playing',refresh);
  video.addEventListener('resize',()=>{if(dialog.open&&!host())refresh();});
  function reset(){
    picker.stop();release();padMask=controller=null;seatToken=capability='';snapshot={peers:[],sharing:false};state.playToken=null;
    if(dialog.open)dialog.close();
    offerClock(null);recoveryClock(null);showPreview(false);rosterKey='';$('playGrants').replaceChildren();
    btn.hidden=bar.hidden=ended.hidden=true;clearTimeout(hideTimer);
  }
  const playing=(peer,channel)=>active().find(g=>g.peer===peer&&g.channel===channel&&g.phase==='active');
  return {show,playing,hasSeats:()=>host()&&active().some(g=>g.retain&&g.phase!=='offered'),refresh,reset,release,changed,leaveView,viewSelected,stageChanged,wire(event){
    void command(event);
  }};
}
