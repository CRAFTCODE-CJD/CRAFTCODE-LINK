'use strict';
const $=id=>document.getElementById(id);
let data,tab='room',selected='',choice='actions',slot=2,working=false,noticeTimer;
const t=(ru,en)=>data.en?en:ru;
function node(tag,text,cls=''){
  const el=document.createElement(tag);el.textContent=text;el.className=cls;return el;
}
function button(label,fn,cls='',disabled=false){
  const el=node('button',label,cls);el.type='button';el.disabled=disabled||working;
  el.onclick=e=>{if(e.isTrusted&&!working)fn();};return el;
}
function notice(text=''){
  clearTimeout(noticeTimer);$('status').textContent=text;$('status').hidden=!text;
  if(text)noticeTimer=setTimeout(()=>notice(),5000);
}
function switchTab(name){tab=name;selected='';notice();draw();}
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
}
$('close').onclick=()=>window.gamePanel.act({op:'close'}).catch(()=>{});
async function act(op,id){
  working=true;draw();
  const result=await window.gamePanel.act({op,id,mode:choice,slot}).catch(()=>false);
  working=false;
  if(result===true){
    selected='';
    notice(op==='invite'?t('Приглашение отправлено. Дождитесь входа в комнату.','Invitation sent. Wait for your friend to join.'):
      op==='offer'?t('Ход предложен. Ждём ответа друга.','Turn offered. Waiting for your friend.'):t('Управление отозвано.','Control revoked.'));
  }else if(result==='shortcut')notice(t('Ctrl + Shift + F9 занято. Управление не выдано.','Ctrl + Shift + F9 is in use. Control was not granted.'));
  else notice(t('Действие недоступно. Проверьте друга и место.','Action unavailable. Check your friend and seat.'));
  draw();
}
function row(item,description,action){
  const el=node('div','','row'),name=node('strong',item.name),info=node('div','','who');
  name.dir='auto';name.title=item.name;
  info.append(name,node('small',description));
  el.append(node('span',Array.from(item.name)[0]?.toUpperCase()||'•','avatar'),info,action);
  return el;
}
const icons={
  "actions": "M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2Z M6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M9 15h6",
  "pointer": "M12 2a7 7 0 0 1 7 7v6a7 7 0 0 1-14 0V9a7 7 0 0 1 7-7Z M12 2v8m-7 0h14",
  "both": "M3 5h17q1 0 1 1v5M3 5q-1 0-1 1v10q0 1 1 1h7 M6 9h.1M10 9h.1M14 9h.1M6 13h4 M13 12l8 3-3 1 3 4-2 1-3-4-2 3Z",
  "pad": "M8 6h8c3 0 4 2 5 7l.5 3c.4 3-2 4-4 2l-2.5-3H9l-2.5 3c-2 2-4.4 1-4-2l.5-3c1-5 2-7 5-7Z M6 11h4m-2-2v4m7-1h.1m2-2h.1"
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
function assign(p){
  const list=$('list'),names={actions:t('Клавиши','Keys'),pointer:t('Мышь','Mouse'),both:t('Мышь и клавиши','Mouse and keys'),pad:t('Геймпад','Controller')};
  const taken=data.players.filter(s=>s.slot),busy=taken.some(s=>s.mode!=='pad');
  const modes=Object.keys(names).filter(m=>m==='pad'?data.pads!==null:!busy);
  const back=button(t('Назад','Back'),()=>{selected='';draw();});
  list.append(row(p,t('Управление игрока','Player controls'),back));
  if(!modes.length){
    list.append(node('p',t('Мышь и клавиши уже заняты. Сначала отзовите выданный ход.','Mouse and keys are in use. Revoke the current turn first.'),'note'));return;
  }
  if(!modes.includes(choice))choice=modes[0];
  const options=node('div','','modes'),places=node('div','','slots');
  for(const mode of modes)options.append(option(names[mode],()=>{choice=mode;draw();},choice===mode,false,icons[mode]));
  const all=[1,2,3,4,5,6,7,8].slice(0,choice==='pad'?4:8);
  const free=all.filter(n=>!taken.some(s=>s.slot===n)&&(choice!=='pad'||data.pads&(1<<(n-1))));
  if(!free.includes(slot))slot=free.find(n=>n>1)??free[0];
  for(const n of all)places.append(option('P'+n,()=>{slot=n;draw();},slot===n,!free.includes(n)));
  const submit=button(t('Предложить ход','Offer a turn'),()=>act('offer',p.id),'primary',!slot);submit.id='offer';
  const details=choice==='pad'?t('Совместимый геймпад.','Compatible controller.'):
    [choice!=='actions'?t('Две кнопки мыши','Two mouse buttons'):'',choice!=='pointer'?t('Стрелки, пробел, Enter, Home и End','Arrows, Space, Enter, Home and End'):'',choice!=='pointer'?t('Гость может использовать геймпад для этих клавиш.','Guest can use a controller for these keys.'):''].filter(Boolean).join(' · ');
  list.append(node('p',t('Разрешить ввод','Allow input'),'slot-label'),options,node('p',details,'mode-info'),node('p',slot?t('Место игрока','Player seat'):t('Нет свободных мест','No free seats'),'slot-label'),places,submit);
}
function draw(){
  document.documentElement.lang=data.en?'en':'ru';
  $('title').textContent=t('Играть вместе','Play together');
  $('toggle').textContent=t('Shift + Ё','Shift + `');
  $('close').ariaLabel=t('Закрыть','Close');
  $('safety').textContent=t('Остановить управление','Stop control');
  sideLabel();
  $('room').querySelector('span').textContent=t('В комнате','In room');
  $('room').querySelector('b').textContent=String(data.players.length);
  $('invite').querySelector('span').textContent=t('Пригласить друга','Invite a friend');
  for(const name of ['room','invite']){
    $(name).classList.toggle('selected',tab===name);
    $(name).setAttribute('aria-pressed',String(tab===name));
  }
  const list=$('list');list.replaceChildren();
  if(tab==='invite'){
    list.append(node('p',t('Друг войдёт зрителем. Передать ход можно во вкладке «В комнате».','Friends join as viewers. Offer a turn from the In room tab.'),'note'));
    for(const f of data.friends)list.append(row(f,t('В сети','Online'),button(f.sent?t('Отправлено','Sent'):t('Пригласить','Invite'),()=>act('invite',f.id),'',data.busy||f.sent)));
    if(!data.friends.length)list.append(node('p',t('Сейчас нет других друзей в сети.','No other friends are online.')));
    return;
  }
  const p=data.players.find(item=>item.id===selected&&!item.slot);
  if(p)return assign(p);
  selected='';
  for(const item of data.players){
    const state=!item.slot?t('Только просмотр','Viewer'):('P'+item.slot+' · '+(item.phase==='active'?t('Управляет','Playing'):
      item.stalled?t('Задержка сети','Network delay'):item.phase==='paused'?t('Пауза','Paused'):item.phase==='offered'?t('Ждём ответа','Invited'):t('Подключение','Connecting')));
    const line=row(item,state,item.slot?button(t('Отозвать','Revoke'),()=>act('revoke',item.id),'danger'):
      button(t('Предложить ход','Offer a turn'),()=>{selected=item.id;notice();draw();},'primary'));
    if(item.slot){
      const mode={actions:t('Клавиши','Keys'),both:t('Мышь и клавиши','Mouse and keys'),pointer:t('Мышь','Mouse'),pad:t('Геймпад','Controller')}[item.mode];
      if(mode)line.querySelector('small').append(' · '+mode);
      if(Number.isInteger(item.responseMs)){
        const response=node('small',t('Отклик управления ','Control response ')+item.responseMs+t(' мс',' ms'));
        response.className='response-time';
        line.querySelector('small').after(response);
      }
    }
    line.dataset.phase=item.phase;
    list.append(line);
  }
  if(!data.players.length){
    list.append(node('p',t('Пригласите друга в комнату. Когда он войдёт, здесь можно будет предложить ему ход.','Invite a friend to the room. When they join, you can offer them a turn here.'),'note'));
    if(data.friends.length)list.append(button(t('Пригласить друга','Invite a friend'),()=>switchTab('invite'),'primary empty-invite'));
  }
  else list.append(node('p',t('Скрыть панель и продолжить игру — Shift + Ё.','Press Shift + ` again to hide the panel and keep playing.')));
}
window.gamePanel.subscribe(model=>{data=model;draw();});
