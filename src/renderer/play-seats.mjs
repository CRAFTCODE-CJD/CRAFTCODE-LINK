// Never silently replace a player or turn a cancelled request into a
// direct invitation. A new pick is required after a selection goes stale.
export function recipientSelection(){
  let choice=null;
  function pick(p){choice=p?{peer:p.peer,channel:p.channel,request:p.request?.id}:false;}
  function resolve(list){
    if(choice===null&&list.length)pick(list.length===1?list[0]:null);
    if(!choice)return null;
    const p=list.find(s=>s.peer===choice.peer&&s.channel===choice.channel);
    if(!p||p.request?.id!==choice.request){choice=false;return null;}
    return p;
  }
  return {resolve,pick,reset(){choice=null;}};
}

// Roster order changes during play. Keep the keyboard on the same action
// for the same grant or request, never the player now occupying its row.
// Opaque permission and channel IDs stay outside the DOM.
export function seatFocus(){
  const keys=new WeakMap();
  function mark(button,action,p){
    keys.set(button,JSON.stringify([action,p.peer,p.channel,p.grant,p.request?.id]));
  }
  function restore(previous,list,fallback){
    const key=keys.get(previous);
    if(!key)return;
    const same=[...list.querySelectorAll('button')].find(b=>!b.disabled&&keys.get(b)===key);
    (same||fallback).focus({preventScroll:true});
  }
  return {mark,restore};
}

// A wish list, never a permission. Only the existing invitation panel can
// accept controls, after the player sees the host's final choice and video.
export function seatPanel({$,t,command,refresh,person,labels,review,quick,issues=()=>[],reconnect}){
  const lobby=$('playSeatLobby'),methods=$('playMethods'),places=$('playPlaces');
  const preferences=$('playPreferences'),guide=$('playSeatGuide'),ask=$('playAsk');
  const list=$('playRequests'),btn=$('playBtn'),status=$('playStatus');
  const names={actions:t('Клавиши','Keys'),pointer:t('Мышь','Mouse'),both:t('Мышь и клавиши','Mouse and keys'),pad:t('Геймпад','Controller')};
  const radios=[],requestFocus=seatFocus();
  let slot=2,pending=false,lastRoster='',guest=null,guestIssue=null;
  const retryText={
    lost:t('Связь с игрой прервалась. Если ход не вернулся, нажмите «Переподключить».','Game connection lost. If your turn does not return, select Reconnect.'),
    access:t('Не удалось подтвердить связь с другом. Проверьте подключение LINK и повторите.','Could not verify the connection to your friend. Check your LINK connection and try again.'),
    busy:t('Повторите через секунду.','Try again in a second.'),
    timeout:t('Ответа нет. Обновите LINK на обоих ПК или заново войдите в комнату.','No response. Update LINK on both PCs or rejoin the room.'),
    waiting:t('Проверяем связь с другом…','Checking the connection to your friend…')
  };
  const retryLabel=issue=>issue==='waiting'?t('Подключение…','Connecting…'):t('Переподключить','Reconnect');
  $('playMethodLabel').textContent=t('Чем хотите играть?','How would you like to play?');
  $('playPlaceLabel').textContent=t('Желаемое место','Preferred seat');
  for(const input of $('playMode').querySelectorAll('input')){
    const item=input.parentElement.cloneNode(true),copy=item.querySelector('input');
    // A request expresses a preference only. The host chooses how to supply it.
    if(copy.value==='xbox')copy.value='pad';
    copy.name='seatMethod';copy.checked=copy.value==='actions';copy.disabled=false;
    item.querySelector('span').textContent=names[copy.value];
    methods.append(item);radios.push(copy);
  }
  const mode=()=>radios.find(r=>r.checked)?.value;
  for(let n=1;n<=8;n++)places.add(new Option('P'+n,String(n)));
  preferences.onchange=event=>{
    if(event.target.name==='seatPlace')slot=Number(event.target.value);
    refresh();
  };
  function drawGuest(peer,problem){
    guest=peer;guestIssue=problem;
    if(problem){
      $('playContext').textContent=t('Подключение к игре','Game connection');
      $('playSeatHost').textContent=$('playSeatHost').title=person(problem.peer);
      $('playSeatSummary').textContent=t('Звонок продолжится в этой комнате','Your call stays in this room');
      preferences.hidden=true;
      guide.textContent=retryText[problem.issue];
      ask.textContent=retryLabel(problem.issue);ask.disabled=problem.issue==='waiting';
      ask.classList.remove('button-secondary');ask.classList.add('button-primary');
      return;
    }
    const request=peer?.request;
    const place=request?.slot||slot;
    $('playContext').textContent=request?t('Заявка на P','Seat request · P')+place:t('Войти в игру','Join a game');
    const host=$('playSeatHost');
    host.textContent=host.title=peer?person(peer.peer):t('Соединение…','Connecting…');
    $('playSeatSummary').textContent=request?t('Ждём ответа · ','Waiting for host · ')+names[request.mode]:t('Ведущий','Host');
    preferences.hidden=!!request;
    if(places.value!==String(slot))places.value=String(slot);
    const ready=!!peer?.seatRequests;
    ask.disabled=pending||!peer;
    ask.classList.toggle('button-primary',!request);
    ask.classList.toggle('button-secondary',!!request);
    ask.textContent=request?t('Отменить заявку','Cancel request'):!ready?t('Проверить связь','Check connection'):
      t('Попросить место P','Request seat P')+slot;
    guide.textContent=!peer?t('Ждём подключения к игровой сессии.','Waiting for the game connection.'):
      !ready?t('Пока нет ответа. Для заявок нужен обновлённый LINK у ведущего. Он может пригласить вас сам.','No response yet. Seat requests require an updated host. The host can still invite you.'):
      request?t('Место можно изменить по предложению ведущего. Управление включится только после вашего согласия.','The host can suggest another seat. You have the final say before controls are enabled.'):
      mode()==='pad'?t('XInput доступен на P1–P4. Также можно играть геймпадом вместо клавиатуры.','XInput is available on P1–P4. You can also use a controller for keyboard input.'):
      mode()==='pointer'?t('Левая и правая кнопки мыши. Вернуть ход — Ctrl + Shift + F8.','Left and right click. Return your turn with Ctrl + Shift + F8.'):
      mode()==='actions'?t('Стрелки, пробел, Enter, Home и End.','Arrow keys, Space, Enter, Home and End.'):
      labels[mode()]+t('. Заявка не даёт доступа к игре.','. A request does not grant control.');
  }
  ask.onclick=async()=>{
    if(guestIssue&&!lobby.hidden){status.textContent='';reconnect(guestIssue.peer);return;}
    const s=guest;if(!s||pending||lobby.hidden)return;
    const action=s.request?{op:'seatDismiss',request:s.request.id}:s.seatRequests?{op:'seatRequest',mode:mode(),slot}:{op:'seatProbe'};
    pending=true;ask.disabled=true;status.textContent='';
    const ok=await command({...action,peer:s.peer,channel:s.channel});
    pending=false;
    if(!ok&&guest?.channel===s.channel)status.textContent=t('Запрос недоступен. Проверьте соединение и повторите.','Request unavailable. Check your connection and try again.');
    refresh();
  };
  function drawRequests(requests,sharing,problems){
    const key=JSON.stringify([sharing,requests.map(p=>[p.peer,p.channel,p.request.id,person(p.peer),p.suggested,quick(p)]),problems.map(p=>[p.peer,p.issue,person(p.peer)])]);
    if(lastRoster===key)return;
    const previous=document.activeElement;
    lastRoster=key;list.replaceChildren();list.hidden=!requests.length&&!problems.length;
    for(const s of requests){
      const {id,mode,slot}=s.request;
      const row=document.createElement('div'),badge=document.createElement('b'),info=document.createElement('div');
      const label=document.createElement('strong'),hint=document.createElement('span');
      const open=document.createElement('button'),deny=document.createElement('button');
      const assigned=s.suggested||slot,action=quick(s);
      row.className='play-seat-person';badge.textContent='P'+assigned;
      label.textContent=label.title=person(s.peer);label.dir='auto';
      hint.textContent=(assigned!==slot?'P'+slot+' → P'+assigned:action==='busy'?t('Ждёт ход','Waiting'):t('Просит место','Seat requested'))+' · '+names[mode];
      info.append(label,hint);
      open.type=deny.type='button';open.className='button button-secondary';deny.className='close-button';
      open.textContent=action==='busy'?t('Занято','Busy'):
        action==='offer'?t('Предложить P','Offer P')+assigned:action==='pad'?'XInput':t('Настроить','Review');
      open.disabled=action==='busy';open.classList.toggle('button-primary',action==='offer');
      open.setAttribute('aria-label',open.textContent+' · '+label.textContent+' · '+names[mode]);
      open.onclick=()=>review(s,action);
      deny.textContent='×';deny.title=t('Отклонить заявку','Decline request');
      deny.setAttribute('aria-label',deny.title+' · '+label.textContent);
      deny.onclick=async()=>{
        deny.disabled=true;
        if(!await command({op:'seatDismiss',peer:s.peer,channel:s.channel,request:id}))deny.disabled=false;
      };
      requestFocus.mark(open,'review',s);
      requestFocus.mark(deny,'decline',s);
      row.append(badge,info);
      // The window picker is shared by the room. Keep one entry point even
      // when several people request seats before the stream is ready.
      if(sharing)row.append(open);
      row.append(deny);list.append(row);
    }
    for(const {peer,issue} of problems){
      const row=document.createElement('div'),info=document.createElement('div'),retry=document.createElement('button');
      const label=document.createElement('strong'),hint=document.createElement('span');
      row.className='play-seat-person';label.textContent=label.title=person(peer);label.dir='auto';
      hint.textContent=retryText[issue];hint.setAttribute('role','status');
      retry.type='button';retry.className='button button-secondary';retry.disabled=issue==='waiting';
      retry.textContent=retryLabel(issue);retry.setAttribute('aria-label',retry.textContent+' · '+label.textContent);
      retry.onclick=()=>reconnect(peer);
      requestFocus.mark(retry,'retry',{peer});
      info.append(label,hint);row.append(info,retry);list.append(row);
    }
    requestFocus.restore(previous,list,$('playClose'));
  }
  function update(list,isHost,available,open,hasOffer,hostId,sharing){
    const requests=isHost?list.filter(p=>p.request):[];
    const other=!isHost&&list.find(s=>s.peer===hostId);
    const count=requests.length;
    btn.classList.toggle('has-request',available&&!!(count||other?.request));
    const text=t('Играть вместе','Play together')+(count?t(' · Заявки: ',' · Requests: ')+count:'');
    btn.title=text;btn.setAttribute('aria-label',text);
    lobby.hidden=!open||isHost||hasOffer;
    if(!open)return;
    const problems=issues();
    if(!lobby.hidden)drawGuest(other,problems.find(row=>row.peer===hostId));
    if(isHost){
      drawRequests(requests,!!sharing,problems);
      list.hidden=!requests.length&&!problems.length;
    }
  }
  return {update,reset(){lastRoster='';guest=guestIssue=null;slot=2;radios[0].checked=true;list.replaceChildren();list.hidden=lobby.hidden=true;}};
}
