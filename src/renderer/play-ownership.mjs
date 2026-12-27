// The control panel presents main-process decisions. A role change has no
// capture side effect: the new host must still pick and start their own source.
export function hostingPanel({$,t,person,command,refresh,state,status}){
  const area=$('playHosting'),btn=$('playBtn');
  let key='',pending=null;
  function update(snapshot,open,offered,enabled){
    const game=snapshot.game,creator=state.session?.role==='host';
    const peers=snapshot.peers.filter(p=>p.bid&&state.peers.some(row=>row.id===p.peer));
    const incoming=creator?peers.filter(p=>p.proposed):[];
    const pairs=snapshot.pairs||[],invited=pairs.some(p=>p.phase==='incoming');
    if(enabled&&(incoming.length||invited)){
      btn.classList.add('has-request');
      btn.title=invited?t('Играть вместе · Запрос на подключение','Play together · Connection request'):t('Играть вместе · Предлагают игру','Play together · Hosting request');
      btn.setAttribute('aria-label',btn.title);
    }
    const active=game?.phase==='live',local=game?.phase==='local';
    const muted=state.media?.allowed?.(state.media.selfSlot,'screen')===false;
    area.hidden=!enabled||!open||!game||offered||local&&!(creator?incoming.length:peers.length);
    if(area.hidden){key='';return;}
    // The creator is a viewer during recovery, so neither seat panel is
    // visible. Offer transport repair only for the previous host in this room.
    const retryIssue=()=>(creator||game?.delegation?.waiting)&&game.phase==='reconnecting'&&game.recoveryPeer&&
      !snapshot.peers.some(p=>p.peer===game.recoveryPeer)&&state.peers.some(p=>p.id===game.recoveryPeer)&&
      state.media?.reconnectPlay&&state.media.playIssues?.().find(p=>p.peer===game.recoveryPeer)?.issue;
    const issue=retryIssue();
    const returning=snapshot.recovering?.find(r=>r.direct&&r.role==='guest');
    const next=JSON.stringify([game,pairs,creator,muted,issue,returning?.active,!!pending,state.captureBusy,!!snapshot.sharing,snapshot.peers.some(p=>p.grant),
      peers.map(p=>[p.channel,p.bid,p.proposed,person(p.peer)])]);
    if(next===key)return;
    const focus=area.contains(document.activeElement);
    key=next;area.replaceChildren();
    function row(name,detail){
      const section=document.createElement('div'),copy=document.createElement('div');
      section.className='play-hosting-row';
      const title=document.createElement('strong'),note=document.createElement('span');
      title.dir='auto';title.textContent=title.title=name;note.textContent=detail;
      copy.append(title,note);section.append(copy);area.append(section);
      return section;
    }
    function button(container,ep,op,label,primary=false,disabled=false){
      const b=document.createElement('button');b.type='button';b.dataset.action=op;
      b.className='button '+(primary?'button-primary':'button-secondary');b.textContent=label;
      b.disabled=disabled||!!pending||!!state.captureBusy;
      if(ep.key)b.dataset.pair=({pairRequest:'request',pairAccept:'accept',pairEnd:'end'})[op];
      if(ep.key||creator&&!active)b.setAttribute('aria-label',label+' · '+person(ep.peer));
      b.onclick=async()=>{
        if(pending||b.disabled)return;
        status.textContent='';
        const action=pending=ep.key?{op,peer:ep.peer,key:ep.key}:{op,bid:ep.bid,peer:ep.peer,channel:ep.channel};
        for(const child of area.querySelectorAll('button'))child.disabled=true;
        const ok=await command(action);
        if(action!==pending)return;
        if(!ok)status.textContent=t('Условия изменились. Проверьте, кто сейчас ведёт игру.','The session changed. Check who is hosting.');
        pending=null;key='';refresh();
        if(area.isConnected&&!$('playDialog').hidden&&document.activeElement===document.body)
          (area.querySelector('button:enabled')||$('playClose')).focus({preventScroll:true});
      };
      container.append(b);
    }
    const peer=peers.find(p=>p.peer===game.peer);
    if(active&&peer){
      const group=row(creator?t('Игру ведёт ','Game hosted by ')+person(game.peer):t('Смена ведущего','Switch hosts'),
        t('При возврате показ игры и все ходы завершатся. Звонок продолжится.','Returning ends game sharing and all turns. The call stays connected.'));
      button(group,peer,'gameReturn',creator?t('Вернуть себе','Take back'):t('Вернуть роль','Hand back'));
    }else if(game.phase==='joined'){
      // The new route has its own leave action below. Only the creator
      // and the chosen host can return the hosting role.
    }else if(!local){
      if(game.phase==='watch'&&returning)row(t('Восстанавливаем связь с ведущим','Reconnecting to the game host'),
        returning.active?t('Ход сохранён. Ждём новый кадр игры.','Your turn is reserved. Waiting for a new frame.'):
          t('Ваше место сохранено. После подключения дождитесь своего хода.','Your seat is reserved. Wait for your turn after reconnecting.'));
      else if(game.phase==='watch')row(t('Только просмотр','Viewing only'),
        t('Игру ведёт другой участник. Для управления нужна прямая связь с ведущим.','Another member is hosting. Playing requires a direct link to the game host.'));
      else if(game.phase==='reconnecting'){
        const detail=!issue?t('Ждём подтверждения от прежнего ведущего. Если он вышел, начните игру в новой комнате.','Waiting for the previous host to confirm release. If they left, start the game in a new room.'):
          issue==='waiting'?t('Проверяем связь с прежним ведущим…','Checking the connection to the previous host…'):
          issue==='access'?t('Не удалось подтвердить связь с прежним ведущим. Проверьте подключение LINK и повторите.','Could not verify the connection to the previous host. Check your LINK connection and try again.'):
          issue==='timeout'?t('Прежний ведущий не ответил. Повторите попытку или начните игру в новой комнате.','The previous host did not respond. Try again or start a game in a new room.'):
          issue==='busy'?t('Повторите через секунду.','Try again in a second.'):
          t('Восстановите связь с прежним ведущим. Для нового хода понадобится приглашение.','Reconnect to the previous host. A new turn requires an invitation.');
        const recovering=game.delegation?.waiting;
        const target=creator?t('Ждём связи с ведущим игры.','Waiting for the game host.'):
          t('Ждём связи с создателем комнаты.','Waiting for the room creator.');
        const group=recovering?row(t('Возвращаемся к игре','Reconnecting to the game'),
          target+' '+(issue==='timeout'||issue==='access'?
            t('Проверьте подключение и повторите попытку.','Check your connection and try again.'):
            t('До проверки связи ввод приостановлен.','Controls are paused until the connection is verified.'))):
          row(t('Управление остановлено','Controls stopped'),detail);
        if(issue){
          const retry=document.createElement('button');
          retry.type='button';retry.className='button button-secondary';retry.dataset.action='reconnect';
          retry.textContent=issue==='waiting'?t('Подключение…','Connecting…'):t('Переподключить','Reconnect');
          retry.setAttribute('aria-label',retry.textContent+' · '+person(game.recoveryPeer));
          retry.disabled=issue==='waiting';
          retry.onclick=()=>{
            if(retry.disabled||area.hidden||!area.contains(retry)||!!$('playDialog').hidden||retryIssue()!==issue)return;
            status.textContent='';
            state.media.reconnectPlay(game.recoveryPeer);
          };
          group.append(retry);
        }
      }
      else if(game.phase==='failed')row(t('Смена остановлена','Hosting change stopped'),
        t('Не удалось подтвердить отключение управления. Закройте игру и перезапустите LINK.','Control release could not be verified. Close the game and restart LINK.'));
      else row(t('Меняем ведущего…','Switching hosts…'),
        t('Ждём подтверждения отключения управления. Звонок продолжается.','Waiting for control release. Your call stays connected.'));
    }else if(creator){
      for(const ep of incoming){
        const group=row(person(ep.peer)+t(' предлагает свою игру',' offered to host a game'),
          snapshot.sharing||snapshot.peers.some(p=>p.grant)?
            t('Показ игры и все ходы завершатся. Комната останется у вас.','Game sharing and turns will end. You keep the room.'):
            t('Друг сам выберет окно игры. Комната останется у вас.','Your friend chooses the game window. You keep the room.'));
        button(group,ep,'gameApprove',t('Передать роль','Hand over'),true);
        button(group,ep,'gameDismiss',t('Отклонить','Decline'));
      }
    }else{
      const ep=peers[0];
      const group=row(ep.proposed?t('Предложение отправлено','Offer sent'):t('Игра на вашем ПК?','Game on your PC?'),
        muted?t('В этой комнате показ доступен только создателю.','Only the room creator can share here.'):
          ep.proposed?t('Ждём решения создателя комнаты.','Waiting for the room creator.'):
          t('После согласия друга вы сами выберете окно игры.','Choose the game window after your friend agrees.'));
      button(group,ep,ep.proposed?'gameDismiss':'gamePropose',
        ep.proposed?t('Отменить','Cancel offer'):t('Предложить свою игру','Offer to host'),false,muted&&!ep.proposed);
    }
    for(const p of pairs){
      const linked=p.phase==='linked',asking=p.phase==='incoming';
      const allowed=t('После согласия LINK обменяется сетевыми адресами. Управление выдаётся отдельно.','If you both agree, LINK exchanges network addresses. Control needs separate approval.');
      const message=linked?(p.host?t('Прямая связь · Можно предложить ход','Connected · You can offer a turn'):t('Прямая связь · Можно попросить место','Connected · You can request a seat')):
        p.phase==='connecting'?t('Устанавливаем связь…','Connecting…'):
        p.phase==='outgoing'?t('Ждём ответа друга','Waiting for your friend'):
        p.phase==='declined'?t('Друг отклонил запрос. ','Request declined. ')+allowed:
        p.phase==='failed'?t('Подключиться не удалось. ','Connection failed. ')+allowed:allowed;
      const group=row(p.name+(asking?t(' предлагает подключиться',' wants to connect'):p.host?'':t(' · Ведущий',' · Game host')),message);
      group.classList.add('play-pair-row');group.dataset.phase=p.phase;
      if(asking)button(group,p,'pairAccept',t('Подключиться','Connect'),true);
      if(['available','declined','failed'].includes(p.phase))
        button(group,p,'pairRequest',p.phase==='failed'?t('Повторить','Retry'):
          p.host?t('Предложить связь','Invite to connect'):t('Подключиться к игре','Connect to game'),!p.host);
      else button(group,p,'pairEnd',asking?t('Отклонить','Decline'):linked?t('Отключить связь','Disconnect'):t('Отменить','Cancel'));
    }
    if(focus)(area.querySelector('button:enabled')||$('playClose')).focus({preventScroll:true});
  }
  return {update,reset(){area.hidden=true;area.replaceChildren();pending=null;key='';}};
}
