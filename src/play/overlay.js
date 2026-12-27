'use strict';
const $=id=>document.getElementById(id);
let data,tab='room',selected='',choice='actions',slot=2,working=false,typing=false,noticeTimer,turnsOpen=false;
let layoutKey='',viewKey='';
const delays=new Map();
const t=(ru,en)=>data.en?en:ru;
function node(tag,text,cls=''){
  const el=document.createElement(tag);el.textContent=text;el.className=cls;return el;
}
function button(label,fn,cls='',disabled=false){
  const el=node('button',label,cls);el.type='button';el.disabled=disabled||working;
  el.onclick=e=>{if(e.isTrusted&&!working&&!el.disabled&&el.isConnected!==false)fn();};return el;
}
function notice(text=''){
  clearTimeout(noticeTimer);$('status').textContent=text;$('status').hidden=!text;
  if(text)noticeTimer=setTimeout(()=>notice(),5000);
}
function switchTab(name){if(tab===name&&!selected)return;tab=name;selected='';typing=false;notice();draw();}
let markTimer,markRef;
function drawMarker(){
  $('markBar').hidden=!data.marker;
  if(markRef===data.marker)return;
  markRef=data.marker;
  clearTimeout(markTimer);
  $('mark').disabled=false;
  $('markLabel').textContent=t('Идёт запись диагностики','Recording diagnostics');
  $('mark').querySelector('span').textContent=t('Добавить отметку','Add marker');
}
$('mark').onclick=async e=>{
  if(!e.isTrusted||!markRef||$('mark').disabled)return;
  const id=markRef;
  $('mark').disabled=true;
  const ok=await window.gamePanel.act({op:'marker',id}).catch(()=>false);
  if(id!==markRef)return;
  const label=$('mark').querySelector('span');
  label.textContent=ok?t('Отметка добавлена','Marker added'):t('Повторите позже','Try again later');
  markTimer=setTimeout(()=>{
    $('mark').disabled=false;
    label.textContent=t('Добавить отметку','Add marker');
  },1500);
};
$('room').onclick=()=>switchTab('room');
$('invite').onclick=()=>switchTab('invite');
$('side').onclick=async e=>{
  if(!e.isTrusted||!data)return;
  const left=!data.left;
  if(await window.gamePanel.act({op:'side',left}).catch(()=>false)){
    data.left=left;sideLabel();
  }
};
function sideLabel(){
  const el=$('side');
  el.ariaLabel=el.title=data.left?t('Переместить вправо','Move right'):t('Переместить влево','Move left');
  el.classList.toggle('left',!!data.left);
  $('panel').classList.toggle('left',!!data.left);
}
$('close').onclick=$('veil').onclick=e=>{
  if(e.isTrusted)window.gamePanel.act({op:'close'}).catch(()=>{});
};
$('details').onclick=e=>{if(e.isTrusted&&data?.details)openRoom(data.details);};
async function act(op,id,allowed){
  const action=op==='offer'?{op,id,mode:choice,slot,...(typing&&choice==='both'?{text:true}:{})}:
    op==='allow'?{op,id,allowed}:{op,id};
  working=true;draw();
  const result=await window.gamePanel.act(action).catch(()=>false);
  working=false;
  if(result===true){
    selected='';
    notice(op==='allow'?'':op==='invite'?t('Приглашение отправлено. Дождитесь входа в комнату.','Invitation sent. Wait for your friend to join.'):
      op==='offer'?t('Ход предложен. Ждём ответа друга.','Turn offered. Waiting for your friend.'):
      op==='dismiss'?t('Заявка отклонена.','Request declined.'):t('Управление отозвано.','Control revoked.'));
  }else if(result==='shortcut')notice(t('Ctrl + Shift + F9 занято. Управление не выдано.','Ctrl + Shift + F9 is in use. Control was not granted.'));
  else notice(t('Действие недоступно. Проверьте друга и место.','Action unavailable. Check your friend and seat.'));
  draw();
}
function updateDelay(delay,ms){
  if(delay.hidden===true&&!Number.isInteger(ms))return;
  delay.hidden=!Number.isInteger(ms);
  if(delay.hidden)return;
  const value=ms+t(' мс',' ms');
  if(delay.textContent===value)return;
  delay.textContent=value;
  delay.dataset.quality=ms<70?'good':ms<140?'fair':'slow';
}
function row(item,description,action){
  const el=node('div','','row'),name=node('strong',item.name),info=node('div','','who');
  name.dir='auto';name.title=item.name;
  const heading=node('div','','row-title');
  heading.append(name);
  if(item.managed){
    const delay=node('span','','response-time');
    delay.title=t('Отклик управления без задержки видео','Control response excluding video delay');
    updateDelay(delay,item.responseMs);heading.append(delay);
    delays.set(item.id,delay);
  }
  info.append(heading,node('small',description));
  const avatar=node('span',Array.from(item.name)[0]?.toUpperCase()||'•','avatar');
  avatar.setAttribute('aria-hidden','true');
  el.append(avatar,info);
  if(action){
    if(action.type==='button')action.setAttribute('aria-label',action.textContent+' · '+item.name);
    action.dataset.key='player/'+item.id+'/'+action.type+'/'+action.textContent;
    el.append(action);
  }
  return el;
}
const icons={
  "actions": "M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2Z M6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M9 15h6",
  "pointer": "M12 2a7 7 0 0 1 7 7v6a7 7 0 0 1-14 0V9a7 7 0 0 1 7-7Z M12 2v8m-7 0h14",
  "both": "M3 5h17q1 0 1 1v5M3 5q-1 0-1 1v10q0 1 1 1h7 M6 9h.1M10 9h.1M14 9h.1M6 13h4 M13 12l8 3-3 1 3 4-2 1-3-4-2 3Z",
};
function option(label,fn,selected,disabled=false,icon){
  const el=button(label,fn,selected?'selected':'',disabled);
  el.setAttribute('aria-pressed',String(selected));
  if(icon){
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    const path=document.createElementNS(svg.namespaceURI,'path');
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
    path.setAttribute('d',icon);svg.append(path);el.prepend(svg);
  }
  return el;
}
function controlNames(){
  return {actions:t('Клавиши','Keys'),pointer:t('Мышь','Mouse'),both:t('Мышь и клавиши','Mouse and keys'),pad:t('Геймпад','Controller'),xbox:'XInput'};
}
function turns(list){
  const admitted=data.players.filter(s=>s.allowed).length;
  const taken=data.players.some(s=>s.sharedTurn);
  const open=turnsOpen||data.shared===true;
  const title=t('Играть по очереди','Take turns');
  const modes=node('div','','turn-modes');
  modes.setAttribute('role','group');
  modes.setAttribute('aria-label',t('Режим управления','Control mode'));
  for(const shared of [false,true]){
    const toggle=option(shared?title:t('Один игрок','Single player'),()=>{
      if(open===shared)return;
      turnsOpen=shared;typing=false;notice();draw();
    },open===shared,!shared&&data.shared);
    toggle.id=shared?'turnMode':'singleMode';toggle.dataset.key=toggle.id;
    if(data.shared&&shared){
      toggle.append(node('b',String(admitted)));
      toggle.setAttribute('aria-label',title+' · '+t('допущено','allowed')+' '+admitted);
    }
    modes.append(toggle);
  }
  list.append(modes);
  if(!open)return false;
  const lead=node('div','','turn-guide');
  lead.append(node('strong',t('Взять или вернуть ход','Take or return a turn')),node('kbd','Ctrl + Shift + F8'),
    node('span',data.shared?t('Для режима «Один игрок» снимите все отметки.','Clear all checks to switch to Single player.'):
      t('Отметьте друзей, которым разрешаете мышь и клавиши.','Select friends who may use the mouse and keys.')));
  list.append(lead);
  const players=node('div','','turn-players');
  for(const item of data.players){
    const pending=item.seatPending&&!item.allowed;
    const label=!item.turns?t('Только просмотр','Viewer'):pending?t('Подключение…','Connecting…'):
      item.sharedTurn?item.phase==='active'?t('Сейчас управляет','In control'):
      item.phase==='paused'?t('Ход на паузе','Turn paused'):t('Берёт ход…','Taking a turn…'):
      item.allowed?taken?t('Ждёт хода','Waiting for a turn'):t('Может взять ход','Can take a turn'):t('Без управления','No control');
    let check;
    if(item.turns){
      check=node('input','','turn-check');
      check.type='checkbox';check.checked=item.allowed;check.disabled=working||pending;
      check.setAttribute('aria-label',t('Разрешить брать ход','Allow turns')+' · '+item.name);
      check.onclick=e=>{
        // A script-created click can produce a trusted change event. Only
        // the original click may request a new state from the host.
        e.preventDefault();
        if(e.isTrusted&&!working&&!check.disabled&&check.isConnected)void act('allow',item.id,!item.allowed);
      };
    }
    const line=row(item,(item.turnSlot?'P'+item.turnSlot+' · ':'')+label,check);
    if(check){
      const wrapper=node('label','','turn-person');
      wrapper.onclick=e=>{if(!e.isTrusted)e.preventDefault();};
      wrapper.append(line);players.append(wrapper);
    }else players.append(line);
    if(item.proposed)players.append(gameProposal(item));
    line.dataset.phase=item.sharedTurn?item.phase:item.allowed?'ready':'watch';
  }
  list.append(players);
  return true;
}
function assign(p){
  const list=$('list'),names=controlNames();
  const modes=data.reserved||data.players.some(s=>s.slot)?[]:['actions','pointer','both'];
  const back=button(t('Назад','Back'),()=>{selected='';typing=false;draw();});
  list.append(row(p,p.request?t('Просит P','Requests P')+p.request.slot+' · '+names[p.request.mode]:t('Управление игрока','Player controls'),back));
  const deny=button(t('Отклонить заявку','Decline request'),()=>act('dismiss',p.id),'danger');
  if(!modes.length){
    typing=false;
    if(p.request)list.append(deny);
    list.append(node('p',t('Мышь и клавиши уже заняты. Сначала отзовите выданный ход.','Mouse and keys are in use. Revoke the current turn first.'),'note'));return;
  }
  if(!modes.includes(choice))choice=modes[0];
  const options=node('div','','modes'),places=node('div','','slots');
  for(const mode of modes){
    const pick=option(names[mode],()=>{choice=mode;typing=false;draw();},choice===mode,false,icons[mode]);
    pick.dataset.key=mode;options.append(pick);
  }
  if(!Number.isInteger(slot)||slot<1||slot>8)slot=2;
  for(let n=1;n<=8;n++){
    const pick=option('P'+n,()=>{slot=n;typing=false;draw();},slot===n);
    pick.dataset.key='P'+n;places.append(pick);
  }
  const keysInstead=choice==='actions'&&['pad','xbox'].includes(p.request?.mode);
  const submit=button(keysInstead?t('Предложить клавиши · P','Offer keys · P')+slot:
    p.request?t('Предложить место P','Offer seat P')+slot:t('Предложить ход','Offer a turn'),()=>act('offer',p.id),'primary');submit.id='offer';
  const actions=node('div','','decision');
  if(p.request)actions.append(deny);
  actions.append(submit);
  const details=keysInstead?t('Геймпад гостя управляет клавишами. Отдельный контроллер не создаётся.','The guest can map a controller to keys. No extra controller is created.'):
    [choice!=='actions'?t('Обе кнопки мыши','Both mouse buttons'):'',choice!=='pointer'?t('Стрелки, пробел, Enter, Home и End','Arrows, Space, Enter, Home and End'):'',choice!=='pointer'?t('Гость может использовать геймпад для этих клавиш.','Guest can use a controller for these keys.'):''].filter(Boolean).join(' · ');
  list.append(node('p',t('Разрешить ввод','Allow input'),'slot-label'),options,node('p',details,'mode-info'));
  if(choice==='both'&&p.typing){
    const type=node('label','','type-permission'),check=node('input','');
    check.type='checkbox';check.id='typePermission';check.disabled=working;check.checked=typing;
    type.onclick=e=>{if(!e.isTrusted)e.preventDefault();};
    check.onclick=e=>{
      if(!e.isTrusted||working||!check.isConnected)e.preventDefault();else typing=check.checked;
    };
    type.append(check,node('span',t('Разрешить печать в обычных полях до паузы','Allow typing in standard fields until paused')));
    list.append(type);
  }
  list.append(node('p',t('Место игрока','Player seat'),'slot-label'),places,actions);
}
async function openRoom(id){
  if(working)return;
  working=true;
  const ok=await window.gamePanel.act(id?{op:'openRoom',id}:{op:'openRoom'}).catch(()=>false);
  working=false;
  if(!ok)notice(t('Предложение или комната уже недоступны.','The offer or room is no longer available.'));
  draw();
}
function proposals(list){
  for(const item of [...data.connections,...data.players.filter(p=>data.launcher&&p.proposed)]){
    const review=button(t('Рассмотреть в LINK','Review in LINK'),()=>openRoom(item.id),'primary');
    review.setAttribute('aria-label',review.textContent+' · '+item.name);
    const card=row(item,item.proposed?t('Предлагает свою игру','Offers to host a game'):
      t('Предлагает прямую связь для игры','Wants to connect for play'),review);
    card.classList.add('proposal');list.append(card);
  }
}
function gameProposal(item){
  // Keep the review action outside the turn-permission label. Navigating to
  // LINK must not change who is allowed to play.
  const prompt=node('div','','game-proposal');
  const review=button(t('Рассмотреть в LINK','Review in LINK'),()=>openRoom(item.id));
  review.setAttribute('aria-label',review.textContent+' · '+item.name);
  prompt.append(node('span',t('Предлагает свою игру','Offers to host a game')),review);
  return prompt;
}
function drawLauncher(list){
  const host=data.role==='host',guest=data.role==='guest';
  const canPropose=guest&&data.phase==='local',request=guest&&data.ownRequest;
  const requests=data.players.filter(s=>s.request);
  const reviewing=host&&(data.connections.length>0||data.players.some(s=>s.proposed));
  const title=host?(requests.length?t('Заявки на место','Seat requests'):t('Покажите свою игру','Share your game')):
    request?t('Заявка отправлена','Seat requested')+' · '+controlNames()[request.mode]:
    canPropose?t('Как хотите играть?','How do you want to play?'):guest?t('Выберите место','Pick a seat'):t('Только просмотр','Viewer');
  const lead=node('section','','prepare');
  lead.append(node('b',host?(requests.length||'▶'):request?'P'+request.slot:guest?'＋':'•'),node('strong',title));
  if(!reviewing||requests.length)list.append(lead);
  for(const p of requests){
    const summary=node('p','','preference'),name=node('strong',p.name);
    name.dir='auto';summary.append(name,node('small',controlNames()[p.request.mode]),node('span','P'+p.request.slot));list.append(summary);
  }
  const detail=host?t('Вы сами выберете окно, игрока и кнопки в LINK.','Choose the window, player and controls in LINK.'):
    request?t('Ведущий может предложить другое место. Отменить заявку можно в LINK.','The host may offer a different seat. You can cancel your request in LINK.'):
    canPropose?t('Присоединитесь к игре друга или предложите показать свою. Окно выбираете вы.','Join a friend’s game or offer to host your own. You choose the window.'):
    guest?t('Сейчас игру ведёт друг. Попросите у него место в LINK.','Your friend is hosting. Request a seat in LINK.'):
    data.phase==='watch'?t('Игру ведёт другой участник. Можно смотреть трансляцию.','Another participant is hosting. You can watch the stream.'):
    data.phase==='failed'?t('Смена ведущего не завершена. Проверьте состояние игры в LINK.','The host change failed. Check the game in LINK.'):
    t('Идёт смена ведущего. Управление приостановлено.','The game host is changing. Control is paused.');
  if(!reviewing||requests.length)list.append(node('p',detail,'mode-info'));
  const action=host?t('Открыть выбор игры','Open game selection'):
    request?t('Открыть заявку в LINK','View request in LINK'):
    canPropose?t('Попросить место или предложить игру','Request a seat or offer to host'):
    guest?t('Попросить место','Request a seat'):t('Открыть комнату','Open room');
  const launch=button(action,()=>openRoom(),reviewing?'empty-invite':'primary empty-invite');
  launch.id='openRoom';list.append(launch);
  if(host)for(const item of data.players){
    if(!item.proposed&&!item.request)list.append(row(item,t('Только просмотр','Viewer')));
  }
}
function draw(){
  const list=$('list'),y=list.scrollTop,focusKey=document.activeElement?.dataset?.key;
  const previous=viewKey;
  delays.clear();
  renderPanel(list);
  viewKey=tab+'/'+selected;
  list.scrollTop=viewKey===previous?y:0;
  if(focusKey&&viewKey===previous){
    const restored=Array.from(list.querySelectorAll('[data-key]')).find(el=>el.dataset.key===focusKey);
    if(restored&&!restored.disabled)restored.focus({preventScroll:true});
  }
}
function renderPanel(list){
  drawMarker();
  document.documentElement.lang=data.en?'en':'ru';
  $('title').textContent=t('Играть вместе','Play together');
  $('toggle').textContent=t('Shift + Ё','Shift + Backquote');
  $('close').ariaLabel=$('close').title=t('Закрыть','Close')+' · '+$('toggle').textContent;
  $('details').hidden=!data.details||(tab==='invite'&&data.canInvite);
  $('details').querySelector('span').textContent=selected&&data.players.find(p=>p.id===selected)?.xbox?
    t('Панель LINK · настройка XInput','LINK panel · XInput setup'):t('Все настройки в LINK','All controls in LINK');
  const manage=!data.launcher&&data.role==='host';
  $('toggle').hidden=!manage;
  $('memberCount').hidden=data.role!=='host'||data.canInvite;
  $('memberCount').textContent=t('Участники','Participants')+' · '+data.players.length;
  $('safety').textContent=manage?t('Остановить управление','Stop control'):t('Закрыть оверлей','Close overlay');
  document.querySelector('footer kbd').textContent=manage?'Ctrl + Shift + F9':$('toggle').textContent;
  document.querySelector('nav').hidden=!data.canInvite;
  $('invite').hidden=!data.canInvite;
  if(!data.canInvite)tab='room';
  sideLabel();
  $('room').querySelector('span').textContent=t('Участники','Participants');
  $('room').querySelector('b').textContent=String(data.players.length);
  $('invite').querySelector('span').textContent=t('Пригласить друга','Invite a friend');
  for(const name of ['room','invite']){
    $(name).setAttribute('aria-controls','list');
    $(name).classList.toggle('selected',tab===name);
    $(name).setAttribute('aria-pressed',String(tab===name));
  }
  list.replaceChildren();
  if(tab==='invite'){
    list.append(node('p',t('Друг войдёт в комнату без управления.','Your friend will join without control.'),'note'));
    for(const f of data.friends)list.append(row(f,t('В сети','Online'),button(f.sent?t('Отправлено','Sent'):t('Пригласить','Invite'),()=>act('invite',f.id),'',data.busy||f.sent)));
    if(!data.friends.length)list.append(node('p',t('Сейчас нет других друзей в сети.','No other friends are online.')));
    return;
  }
  if(data.launcher){proposals(list);return drawLauncher(list);}
  const p=!data.shared&&data.players.find(item=>item.managed&&!item.seatPending&&item.id===selected&&!item.slot);
  if(p&&!data.higherPrivileges)return assign(p);
  if(data.higherPrivileges)list.append(node('p',t('Для управления перезапустите игру без прав администратора и снова выберите окно в LINK. Просмотр доступен.',
    'To allow control, restart the game without administrator privileges and select the window in LINK again. Viewing is available.'),'note'));
  selected='';typing=false;
  if(data.reserved)list.append(node('p',t('Восстанавливаем связь. Место игрока сохранено.','Reconnecting. The player’s seat is reserved.'),'note'));
  proposals(list);
  let shared=false;
  if(manage&&!data.higherPrivileges&&(data.shared||data.players.some(item=>item.turns))){
    shared=turns(list);
  }else turnsOpen=false;
  if(!shared)participants(list);
  if(data.config){
    const prefs=node('div','','play-prefs');
    for(const [key,text] of [['quickSeats',t('Использовать выбор игроков','Use player preferences')],['namedCursor',t('Имя у курсора для всех','Cursor name for everyone')]]){
      const label=node('label',''),input=node('input','');
      input.type='checkbox';input.checked=data[key];input.disabled=working;input.dataset.key=key;
      const previous=data;
      label.onclick=e=>{if(!e.isTrusted)e.preventDefault();};
      input.onclick=async e=>{
        e.preventDefault();
        if(!e.isTrusted||working||previous!==data)return;
        working=true;
        const ok=await window.gamePanel.act({op:'options',id:data.config,
          named:key==='namedCursor'?!data.namedCursor:data.namedCursor,
          quick:key==='quickSeats'?!data.quickSeats:data.quickSeats}).catch(()=>false);
        working=false;if(!ok)notice(t('Проверьте выбранное окно.','Check the selected window.'));
        draw();
      };
      label.append(input,node('span',text));prefs.append(label);
    }
    list.append(prefs);
  }
}
function participants(list){
  const occupied=data.players.some(p=>p.slot);
  for(const item of [...data.players].sort((a,b)=>Number(!!b.request)-Number(!!a.request))){
    const append=line=>{list.append(line);if(item.proposed)list.append(gameProposal(item));};
    if(item.managed&&data.higherPrivileges&&!item.slot){
      append(row(item,t('Только просмотр','Viewer'),item.request?
        button(t('Отклонить заявку','Decline request'),()=>act('dismiss',item.id),'danger'):undefined));
      continue;
    }
    if(!item.managed){append(row(item,t('Только просмотр','Viewer')));continue;}
    if(item.seatPending&&!item.slot){append(row(item,t('Подключение…','Connecting…')));continue;}
    const state=item.request?t('Просит место P','Requests seat P')+item.request.slot+' · '+controlNames()[item.request.mode]:!item.slot?t('Только просмотр','Viewer'):('P'+item.slot+' · '+(item.phase==='active'?t('Управляет','Playing'):
      item.stalled?t('Задержка сети','Network delay'):item.phase==='paused'?t('Пауза','Paused'):item.phase==='offered'?t('Ждём ответа','Invited'):t('Подключение','Connecting')));
    const instant=data.quickSeats&&!data.reserved&&!occupied&&item.suggested&&
      ['actions','pointer','both'].includes(item.request?.mode);
    const line=row(item,state,item.slot?button(t('Отозвать','Revoke'),()=>act('revoke',item.id),'danger'):
      instant?button(t('Предложить P','Offer P')+item.suggested,()=>{
        selected='';typing=false;choice=item.request.mode;slot=item.suggested;void act('offer',item.id);
      },'primary'):(data.reserved||occupied&&!item.request)?undefined:button(item.request?t('Настроить','Review'):t('Предложить ход','Offer a turn'),()=>{
        selected=item.id;typing=false;choice=item.request?.mode||'actions';slot=item.suggested||item.request?.slot||2;notice();draw();
      },item.request?'primary':'offer-turn'));
    if(item.request)line.classList.add('requested');
    if(item.slot){
      const mode=controlNames()[item.mode];
      if(mode)line.querySelector('small').append(' · '+mode);
      if(Number.isInteger(item.xboxIndex))line.querySelector('small').append(' #'+(item.xboxIndex+1));
      if(item.text)line.querySelector('small').append(' · '+(item.textBlocked?t('Печать недоступна','Typing blocked'):t('Печать','Typing')));

    }
    line.dataset.phase=item.phase;
    append(line);
  }
  if(!data.players.length){
    if(!data.canInvite){list.append(node('p',t('Ждём подключения участника комнаты.','Waiting for a room participant to connect.'),'note'));return;}
    list.append(node('p',t('Пригласите друга в комнату. Когда он войдёт, здесь можно будет предложить ему ход.','Invite a friend to the room. When they join, you can offer them a turn here.'),'note'));
  }
}
window.gamePanel.subscribe(model=>{
  // Keep the entire consent surface intact while RTT samples arrive. Opaque
  // seat/request and config references remain part of the structural key.
  const key=JSON.stringify(model,(field,value)=>field==='responseMs'?undefined:value);
  if(key===layoutKey){
    for(const [index,item] of model.players.entries()){
      data.players[index].responseMs=item.responseMs;
      const badge=delays.get(item.id);
      if(badge)updateDelay(badge,item.responseMs);
    }
    return;
  }
  // Electron's context bridge can freeze the supplied model. Keep a local
  // copy of the fields changed by the latency and panel position updates.
  data={...model,players:model.players.map(p=>({...p}))};layoutKey=key;draw();
});
