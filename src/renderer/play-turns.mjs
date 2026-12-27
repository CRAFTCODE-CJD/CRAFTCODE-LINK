// A tap grants eligibility, not input. Only the guest who deliberately
// takes the currently free pass may send input while watching that stream.
export function turnPanel({$,t,command,refresh,person,toast,token,take}){
  const host=$('playTurns'),toggle=$('turnToggle'),options=$('turnOptions'),rows=$('turnPlayers');
  const guest=$('playTurnGuest'),button=$('turnTake'),quick=$('playQuickTurn');
  const label=t('Играть по очереди','Take turns'),claim=t('Взять ход','Take turn');
  const busy=t('Ход занят','Turn in use');
  let selected='',pending=false,previous=false,identity='';
  toggle.textContent=label;
  toggle.onclick=async()=>{
    if(pending)return;
    const closing=toggle.getAttribute('aria-pressed')==='true';
    selected=closing?'':token();
    if(closing&&previous){
      pending=true;toggle.disabled=true;
      await command({op:'emergency'});
      selected='';pending=false;toggle.disabled=false;
    }
    refresh();
  };
  button.onclick=quick.onclick=take;
  quick.title=claim+' · Ctrl + Shift + F8';
  async function change(row,allowed){
    if(pending||!token())return;
    pending=true;
    const ok=await command({op:'turnAllow',peer:row.peer,channel:row.channel,token:token(),allowed});
    pending=false;
    if(ok!==true)toast(ok==='shortcut'?t('Ctrl + Shift + F9 занято. Управление не выдано.','Ctrl + Shift + F9 is in use. Control was not granted.'):
      t('Участник или окно уже недоступны.','Player or window no longer available.'));
    refresh();
  }
  function hostView(list,verified,reserved=false){
    if(!token()||token()!==selected)selected='';
    const shared=reserved||list.some(p=>p.allowed);
    if(shared)selected=token();
    previous=shared;
    host.hidden=!verified||list.some(p=>p.grant&&!p.sharedTurn)||!list.some(p=>p.turns);
    const open=!host.hidden&&!!selected;
    options.hidden=!open;
    toggle.setAttribute('aria-pressed',String(open));
    toggle.title=open?t('Завершить игру по очереди','End turn sharing'):label;
    if(!open)return false;
    $('turnHint').textContent=t('Разрешите друзьям брать мышь и клавиши по одному. Взять и вернуть ход — Ctrl + Shift + F8.','Allow friends to use the mouse and keys one at a time. Take or return a turn with Ctrl + Shift + F8.');
    const key=JSON.stringify(list.map(p=>[p.channel,p.peer,person(p.peer),p.turns,p.allowed,p.sharedTurn,p.phase]));
    if(key!==identity){
      identity=key;
      const focus=rows.querySelector(':focus')?.dataset.connection;
      rows.replaceChildren(...list.map(p=>{
        const el=document.createElement('button'),name=document.createElement('strong'),state=document.createElement('span');
        el.type='button';el.className='turn-player';el.dataset.connection=p.channel;
        el.dataset.active=String(!!p.sharedTurn);
        el.setAttribute('aria-pressed',String(!!p.allowed));
        name.dir='auto';name.title=name.textContent=person(p.peer);
        state.textContent=!p.turns?t('Обновить LINK','Update LINK'):p.sharedTurn?
          (p.phase==='paused'?t('Пауза','Paused'):t('Играет','Playing')):p.allowed?t('Разрешено','Allowed'):t('Разрешить','Allow');
        el.disabled=!p.turns;
        el.title=(p.allowed?t('Запретить управление','Revoke access'):t('Разрешить мышь и клавиши','Allow mouse and keys'))+' · '+name.textContent;
        el.setAttribute('aria-label',el.title+' · '+state.textContent);
        el.onclick=()=>change(p,!p.allowed);
        el.append(name,state);return el;
      }));
      if(focus)([...rows.children].find(el=>el.dataset.connection===focus)||toggle).focus({preventScroll:true});
    }
    return true;
  }
  function guestView(row,watching,waiting){
    guest.hidden=!row;
    quick.hidden=!row||!watching;
    if(!row)return;
    $('turnTitle').textContent=label;
    $('turnDetail').textContent=t('Мышь и клавиши только в окне ведущего. Взять и вернуть ход — Ctrl + Shift + F8.','Mouse and keys in the host window only. Take and return a turn with Ctrl + Shift + F8.');
    quick.textContent=row.pass?claim:busy;
    button.textContent=watching?quick.textContent:t('Смотреть игру','Watch game');
    button.disabled=waiting||watching&&!row.pass;
    quick.disabled=waiting||!row.pass;
    if(watching){
      $('playState').textContent=row.pass?t('Мышь и клавиши','Mouse and keys'):t('Сейчас играет друг','A friend is playing');
      $('playState').title=label;
      $('playDetail').hidden=true;
      $('playStop').hidden=$('playReview').hidden=true;
      $('playBar').dataset.state='waiting';
    }
  }
  return {guestView,hostView,reset(){selected=identity='';previous=false;rows.replaceChildren();}};
}
