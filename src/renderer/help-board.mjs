import {tr} from './locale.mjs';

// The room renderer can request an isolated window or refuse a pending
// invitation. It never receives edits, document grants or handles.
export function bindHelpBoard({$,state,api,toast}){
  const card=$('boardInvite'),dialog=$('boardDialog'),confirm=$('boardContinue'),cancel=$('boardCancel');
  let session=null,peer='',snapshot=null,version=0,working=false;
  const eligible=id=>!!(id&&api.helpBoard&&state.session?.direct&&!state.session.groupVoice&&
    !state.playToken&&!state.controlLost&&state.peers.length===2&&
    state.peers.some(p=>p.id===id&&p.id!==state.session.selfId));

  function paint(){
    const s=snapshot;
    card.hidden=!s||s.state!=='incoming'||dialog.open;
    if(!card.hidden){
      $('boardInviter').textContent=s.name;
      $('boardOpen').disabled=$('boardDecline').disabled=working;
    }
    if(!dialog.open)return;
    $('boardFriend').textContent=s?.name||'';
    const available=s?.state==='idle'||s?.state==='incoming';
    $('boardDetails').textContent=!s?tr('Проверяем соединение…'):
      s.state==='idle'?tr('Друг сможет добавить текст и поставить отметку на чистой доске LINK. Сначала он примет приглашение, затем вы разрешите правки.'):
      s.state==='incoming'?tr('Друг приглашает вас на доску LINK. После открытия вы сможете принять приглашение или отказаться.'):
      s.state==='open'||s.state==='outgoing'?tr('Доска помощи уже открыта.'):
      tr('Для доски нужен звонок двух друзей в LINK. Проверьте версии приложения и доступность приглашений у обоих.');
    confirm.hidden=!available;
    confirm.disabled=working||!available;
    confirm.textContent=working?tr('Открываем…'):s?.state==='incoming'?tr('Открыть доску'):tr('Пригласить на доску');
    cancel.textContent=s?.state==='incoming'?tr('Отклонить'):tr('Закрыть');
  }

  function refresh(force=false){
    const id=state.peers.find(p=>p.id!==state.session?.selfId)?.id;
    const target=eligible(id)?id:'';
    if(!force&&session===state.session&&peer===target)return;
    const changed=session!==state.session;
    session=state.session;
    if(changed||peer!==target||!target){
      snapshot=null;
      if(dialog.open)dialog.close();
    }
    peer=target;
    const generation=++version;
    paint();
    if(!target)return;
    const apply=s=>{
      if(version!==generation||session!==state.session||!eligible(target))return;
      if(dialog.open&&snapshot?.ticket&&snapshot.ticket!==s?.ticket)dialog.close();
      snapshot=s?.peer===target&&s.ticket?s:{state:'unavailable'};
      paint();
    };
    api.helpBoard({op:'status'}).then(apply,()=>apply(null));
  }
  async function choose(op){
    const s=snapshot;
    if(working||!s?.ticket||session!==state.session||!eligible(s.peer))return;
    working=true;
    paint();
    try{
      const result=await api.helpBoard({op,ticket:s.ticket});
      if(op!=='cancel'&&(!result||!['incoming','outgoing','open'].includes(result.state))){
        toast(tr('Не удалось открыть доску. Проверьте звонок и повторите попытку.'),true);
      }
    }catch{toast(tr('Не удалось открыть доску. Проверьте звонок и повторите попытку.'),true);}
    finally{
      working=false;
      if(dialog.open)dialog.close();
      refresh(true);
    }
  }
  $('boardOpen').onclick=()=>choose('join');
  $('boardDecline').onclick=()=>choose('cancel');
  confirm.onclick=()=>choose(snapshot?.state==='incoming'?'join':'invite');
  cancel.onclick=()=>{
    if(snapshot?.state==='incoming')return choose('cancel');
    dialog.close();
  };
  dialog.addEventListener('close',paint);
  return {eligible,refresh,show(id){
    if(!eligible(id)||dialog.open)return;
    snapshot=null;
    dialog.showModal();
    refresh(true);
  }};
}
