'use strict';
const $=id=>document.getElementById(id);
let data,tab='room',working=false,noticeTimer;
const t=(ru,en)=>data.en?en:ru;
function node(tag,text,cls=''){
  const el=document.createElement(tag);el.textContent=text;el.className=cls;return el;
}
function hotkeyText(acc){
  if(!acc)return t('Shift + Ё','Shift + `');
  return acc.split('+').map(part=>part==='Control'?t('Ctrl','Ctrl'):part==='`'?t('Ё','`'):part).join(' + ');
}
function button(label,fn,cls='',disabled=false){
  const el=node('button',label,cls);el.type='button';el.disabled=disabled||working;
  el.onclick=e=>{if(e.isTrusted&&!working)fn();};return el;
}
function notice(text=''){
  clearTimeout(noticeTimer);$('status').textContent=text;$('status').hidden=!text;
  if(text)noticeTimer=setTimeout(()=>notice(),5000);
}
function switchTab(name){tab=name;notice();draw();}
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
  const result=await window.gamePanel.act({op,id}).catch(()=>false);
  working=false;
  if(result===true){
    notice(op==='invite'?t('Приглашение отправлено. Дождитесь входа в комнату.','Invitation sent. Wait for your friend to join.'):
      t('Управление отозвано.','Control revoked.'));
  }else notice(t('Действие недоступно. Проверьте друга и состояние комнаты.','Action unavailable. Check your friend and the room.'));
  draw();
}
function row(item,description,action){
  const el=node('div','','row'),name=node('strong',item.name),info=node('div','','who');
  name.dir='auto';name.title=item.name;
  info.append(name,node('small',description));
  el.append(node('span',Array.from(item.name)[0]?.toUpperCase()||'•','avatar'),info);
  if(action)el.append(action);
  return el;
}
function draw(){
  document.documentElement.lang=data.en?'en':'ru';
  $('title').textContent=t('Играть вместе','Play together');
  $('toggle').textContent=hotkeyText(data.hotkey);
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
    list.append(node('p',t('Друг войдёт зрителем. Управление выдаётся только через системный ввод Remote Play 2.0.','Friends join as viewers. Control is only granted through Remote Play 2.0 system input.'),'note'));
    for(const f of data.friends)list.append(row(f,t('В сети','Online'),button(f.sent?t('Отправлено','Sent'):t('Пригласить','Invite'),()=>act('invite',f.id),'',data.busy||f.sent)));
    if(!data.friends.length)list.append(node('p',t('Сейчас нет других друзей в сети.','No other friends are online.')));
    return;
  }
  if(!data.sharing)list.append(node('p',t('Показ игры ещё не начат. Выберите окно в LINK.','Game sharing has not started. Choose a window in LINK.'),'note'));
  for(const item of data.players){
    const state=!item.slot?t('Только просмотр','Viewer'):('P'+item.slot+' · '+(item.phase==='active'?t('Управляет','Playing'):
      item.stalled?t('Задержка сети','Network delay'):item.phase==='paused'?t('Пауза','Paused'):t('Ожидание','Waiting')));
    const line=row(item,state+(item.updateRequired?' · '+t('Требуется обновление LINK','LINK update required'):''),
      item.slot?button(t('Отозвать','Revoke'),()=>act('revoke',item.id),'danger'):null);
    line.dataset.phase=item.phase;
    list.append(line);
  }
  list.append(node('p',t('Удалённое управление использует системный ввод HIDMaestro; старый оконный ввод удалён. Обновите Remote Play (LINK) на обоих ПК.','Remote control uses HIDMaestro system input; the old window input was removed. Update Remote Play (LINK) on both PCs.'),'note'));
  if(!data.players.length){
    list.append(node('p',t('Пригласите друга в комнату. Когда он войдёт, здесь можно будет пригласить его смотреть игру.','Invite a friend to the room. When they join, you can invite them to watch the game here.'),'note'));
    if(data.friends.length)list.append(button(t('Пригласить друга','Invite a friend'),()=>switchTab('invite'),'primary empty-invite'));
  }
  else list.append(node('p',t('Скрыть панель и продолжить игру — Shift + Ё.','Press Shift + ` again to hide the panel and keep playing.')));
}
window.gamePanel.subscribe(model=>{data=model;draw();});
