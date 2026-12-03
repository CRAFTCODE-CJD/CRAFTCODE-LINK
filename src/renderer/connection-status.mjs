import {tr,language} from './locale.mjs';

const clock=new Intl.DateTimeFormat(language,{hour:'numeric',minute:'2-digit',second:'2-digit'});
const stamp=value=>Number.isSafeInteger(value)&&value>0&&value<=8640000000000000;
const describe=(name,state,text)=>({name,state,text:tr(text)});
const actionLabels={strictProxy:'Настройки соединения',directStatus:'Изменить статус',directNic:'Выбрать локальную сеть',directDht:'Настройки поиска'};

// Discovery describes this device's search services, not the availability of
// another person, a WebRTC stream, or the game adapter. The only confirmation
// of a friend connection here is the authenticated, visible contact snapshot.
export function connectionStatus(data={}, {strict=false,systemOnline=globalThis.navigator?.onLine!==false,refreshing=false}={}){
  const friends=(data.friends||[]).filter(c=>c.state==='friend');
  const connected=friends.filter(c=>c.online===true).length;
  const total=friends.length;
  const pending=connected<total;
  const internet=data.dht===true,lan=typeof data.lan==='string'&&data.lan.length>0;
  const mode=data.paused?'paused':strict?'strict':data.privacy?.status==='invisible'?'invisible':!internet&&!lan?'off':'active';
  const paths=[];
  if(mode==='paused')paths.push(describe('policy','paused','Поиск приостановлен'));
  else if(mode==='strict')paths.push(describe('policy','paused','Прямой поиск отключён в режиме «Только через ретранслятор».'));
  else if(mode==='invisible')paths.push(describe('policy','paused','Поиск приостановлен в невидимом режиме.'));
  else if(mode==='off')paths.push(describe('policy','off','Поиск друзей выключен на этом ПК.'));
  else{
    if(internet){
      paths.push(systemOnline===false?describe('internet','offline','На этом ПК нет подключения к сети по данным системы.'):
        data.discovery==='ready'?describe('internet','ready','Интернет-поиск доступен.'):
        data.discovery==='retry'?describe('internet','retry','Не удалось подключиться к интернет-поиску. LINK попробует снова.'):
        describe('internet','waiting','Подключаемся к интернет-поиску LINK…'));
      if(data.relay?.configured&&systemOnline!==false){
        paths.push(data.relay.state==='ready'?describe('relay','ready','Резервный поиск доступен.'):
          data.relay.state==='retry'?describe('relay','retry','Резервный поиск пока недоступен. LINK попробует снова.'):
          describe('relay','waiting','Подключаем резервный поиск…'));
      }
    }
    // The operating system's online hint does not disable a selected local
    // interface. A VPN adapter or an isolated LAN can be usable without an
    // internet route. Do not infer either readiness or failure from its name.
    if(lan)paths.push(data.lanReady===true?describe('lan','ready','Поиск в выбранной локальной сети включён.'):
      describe('lan','retry','Выбранная локальная сеть пока недоступна.'));
  }
  const searchReady=paths.some(p=>p.state==='ready');
  const searchAttention=paths.some(p=>p.state!=='ready');
  const contactsText=total?tr('Друзья на связи · {online} из {total}.').replace('{online}',connected).replace('{total}',total)+
    (!connected?' '+tr('Связь с друзьями пока не установлена.'):''):'';
  const next=[];
  if(refreshing)next.push(tr('Запрашиваем повторный поиск…'));
  if(pending&&mode==='active'&&searchReady){
    next.push(tr('Доступность поиска не подтверждает связь с конкретным другом.'));
    if(paths.some(p=>p.name==='lan'&&p.state==='ready')&&!paths.some(p=>p.name!=='lan'&&p.state==='ready'))
      next.push(tr('Для связи оба устройства должны выбрать одну локальную сеть.'));
    else next.push(tr('Попросите друга открыть LINK. Поиск продолжается автоматически.'));
  }
  const events=[];
  if(stamp(data.lastRouteChange))events.push(tr('Сеть изменилась в {time}.').replace('{time}',clock.format(data.lastRouteChange)));
  if(stamp(data.lastContactRefresh))events.push(tr('Повторный поиск запрошен в {time}.').replace('{time}',clock.format(data.lastContactRefresh)));
  const missingLan=!internet&&lan&&data.lanReady!==true&&!data.nics?.some(n=>n.name===data.lan);
  // The action opens the relevant existing controls instead of changing any
  // setting. An explicit retry is still allowed after an OS-offline hint.
  const target=mode==='strict'?'strictProxy':mode==='invisible'?'directStatus':mode==='off'?'directDht':missingLan&&mode==='active'?'directNic':null;
  const action=data.paused||!data.me?null:{target,label:tr(actionLabels[target]||'Обновить связь')};
  const rowKey=JSON.stringify([mode,searchReady,internet,paths.map(p=>[p.name,p.state])]);
  return {mode,internet,paths,searchReady,connected,total,contactsText,next,events,action,rowKey,
    attention:total>0&&(pending||searchAttention||refreshing)};
}

export function contactConnectionNotice(contact,summary){
  if(!summary||contact?.state!=='friend'||contact.online===true)return null;
  const unconfirmed=tr('Подтверждённое соединение с другом пока не установлено. LINK не знает, вышел ли он из приложения.');
  if(summary.mode==='off')return {state:'off',label:tr('Поиск выключен'),detail:unconfirmed};
  if(summary.mode!=='active')return {state:'paused',label:tr('Поиск приостановлен'),detail:unconfirmed};
  if(!summary.searchReady)return {state:'waiting',label:tr('Ожидаем подключения'),detail:unconfirmed};
  const reasons={
    'double-nat':'Прямая связь ограничена обеими сетями',nat:'Прямая связь ограничена сетью',
    timeout:'Истекло время подключения','not-found':'Контакт пока не найден',unavailable:'Последняя попытка не удалась'
  };
  // The transport exports a bounded last dial result per contact. Never
  // treat it as the remote person's presence, or apply another friend's result.
  if(summary.internet&&Object.hasOwn(reasons,contact.connectionIssue))
    return {state:'issue',label:tr(reasons[contact.connectionIssue]),detail:tr('Последний результат подключения не подтверждает, что друг вышел из приложения.')};
  return {state:'unconfirmed',label:tr('Связь не подтверждена'),detail:unconfirmed};
}

export function connectionMessage(data,strict=false){
  const s=connectionStatus(data,{strict});
  return [...s.paths.map(p=>p.text),s.contactsText,...s.next,...s.events].filter(Boolean).join(' ');
}

// Keep one polite status region. Updating only when meaningful text changes
// avoids redundant announcements on ordinary presence/roster refreshes.
export function paintConnectionStatus(element,summary){
  const rows=[
    ['search',tr('Поиск друзей'),summary.paths.map(p=>p.text).join(' ')],
    ['friends',tr('Связь с друзьями'),summary.contactsText],
    ['next','',summary.next.join(' ')],
    ['events','',summary.events.join(' ')]
  ].filter(([, ,text])=>text);
  const key=JSON.stringify(rows);
  if(element.dataset.connectionSummary===key)return;
  element.dataset.connectionSummary=key;
  const doc=element.ownerDocument;
  element.replaceChildren(...rows.map(([layer,label,text])=>{
    const row=doc.createElement('span');row.className='presence-status-line';row.dataset.connectionLayer=layer;
    if(label){const heading=doc.createElement('strong');heading.textContent=label+': ';row.append(heading);}
    const value=doc.createElement('span');value.textContent=text;row.append(value);return row;
  }));
}
