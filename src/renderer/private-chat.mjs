import {createChatView} from './chat-view.mjs';
import {language, tr} from './locale.mjs';
import {contactStatusLabel} from './contact-list.mjs';
import {paintAvatar} from './profile-appearance.mjs';
import {paintGroupMark} from './group-mark.mjs';
import {chatAttachments,downloadCleanupOption} from './chat-attachments.mjs';
import {appendChatText} from './chat-glyphs.mjs';
import {identityVerification} from './identity-verification.mjs';

const clock = new Intl.DateTimeFormat(language, {hour:'2-digit', minute:'2-digit'});
const day = new Intl.DateTimeFormat(language, {day:'numeric', month:'short'});
const fullDate=new Intl.DateTimeFormat(language,{dateStyle:'long'});
const collator = new Intl.Collator(language, {sensitivity:'base', numeric:true});
const lastContact=new Intl.DateTimeFormat(language,{dateStyle:'medium',timeStyle:'short'});
function mutedUntil(c){
  const until=c?.chat?.mutedUntil,now=Date.now();
  return until==='forever'||(Number.isSafeInteger(until)&&until>now&&until<=now+86400000)?until:0;
}
function label(tag, style, value) {
  const el=document.createElement(tag);
  el.className=style; el.textContent=value;
  return el;
}

export function privateChats({$,direct,api,state,composer,confirmAction,onError,openGroup,openList,selected:onSelected,messageCue}) {
  let owner=null, ownerDevice=null, selected=null, visible=false, contacts=[], sequence=0, readThrough=null;
  let latest=[], listKey='', readRequest=null, loadError=false, loading=false;
  let historyView={}, hasMore=false, hasLater=false, searchHit=null, pendingJump=null;
  function resetHistory(view={}){historyView=view;searchHit=pendingJump=null;}
  let clearingFiles=null;
  const drafts=new Map(),replyDrafts=new Map();
  const attachments=chatAttachments({scope:fileScope,refresh:()=>load(),onError});
  const request=(op, fields={})=>api.direct({op,profileId:owner,...fields});
  const friend=()=>contacts.find(c=>c.id===selected);
  const security=identityVerification({api,onError,scope:()=>{
    const contact=friend();
    return visible&&contact?{profileId:owner,id:selected,name:contact.name,
      revision:JSON.stringify([contact.online,contact.routes,contact.devices])}:null;
  }});
  $('dmSecurity').onclick=()=>{$('dmActions').open=false;security.open();};
  $('dmMuteChoice').onchange=async()=>{
    const choice=$('dmMuteChoice'),mode=choice.value,scope=searchScope();
    choice.value='';
    if(!scope||!mode)return;
    choice.disabled=true;
    try{
      await api.direct({op:'chat-mute',owner:scope.profileId,device:scope.device,id:scope.id,mode});
      await direct.sync();
    }catch(error){onError(error);}
    finally{choice.disabled=false;}
  };
  const input=$('dmInput'), log=$('dmLog'), scroll=$('dmScroll');
  const replyDraft=label('div','dm-reply-draft','');replyDraft.id='dmReplyDraft';replyDraft.hidden=true;
  const draftQuote=makeQuote(),cancelReply=label('button','dm-reply-cancel','×');cancelReply.type='button';
  cancelReply.setAttribute('aria-label',tr('Отменить ответ'));cancelReply.title=tr('Отменить ответ');
  replyDraft.append(draftQuote,cancelReply);$('dmForm').before(replyDraft);
  function makeQuote(){
    const button=label('button','dm-reply-quote','');button.type='button';
    button.append(label('strong','dm-reply-author',''),label('span','dm-reply-excerpt',''));
    return button;
  }
  function paintQuote(button,quote,scope,draft=false){
    const who=quote.direction==='out'?tr('Вы'):scope.name;
    const text=quote.clip==='voice'?tr('Голосовое сообщение'):quote.clip==='circle'?tr('Видеосообщение'):quote.text;
    button.children[0].textContent=draft?tr('Ответ текстом')+' · '+who:who;
    button.children[0].dir=button.children[1].dir='auto';button.children[1].textContent=text;
    button.title=tr('Открыть исходное сообщение');button.setAttribute('aria-label',button.title+' · '+who+' · '+text);
    button.onclick=()=>jumpToMessage(quote.id,scope).catch(onError);
  }
  function paintReplyDraft(){
    const quote=replyDrafts.get(selected),scope=searchScope();
    replyDraft.hidden=!quote||!scope;
    if(replyDraft.hidden){draftQuote.children[0].textContent=draftQuote.children[1].textContent='';draftQuote.onclick=null;draftQuote.removeAttribute('aria-label');}
    else paintQuote(draftQuote,quote,scope,true);
  }
  function discardReply(id=selected,focus=false){
    if(replyDrafts.delete(id)&&id===selected){chat.invalidateDraft();if(visible)showInfo();if(focus)input.focus({preventScroll:true});}
  }
  cancelReply.onclick=()=>discardReply(selected,true);
  input.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&!event.isComposing&&replyDrafts.has(selected)){event.preventDefault();event.stopPropagation();discardReply();}
  });
  function chooseReply(id,scope){
    const active=searchScope();
    if(!sameScope(active,scope)||input.disabled)return;
    const target=latest.find(m=>m.id===id&&!m.missedCall);
    if(!target)return;
    composer?.clearFor('dm');$('dmAttach').open=false;
    replyDrafts.set(selected,{id,direction:target.direction,text:Array.from(target.text.replace(/\s+/gu,' ').trim()).slice(0,160).join(''),clip:target.attachment?.clip});
    chat.invalidateDraft();showInfo();input.focus({preventScroll:true});
  }
  const chat=createChatView({log,input,scroll,form:$('dmForm'),send:$('dmSend'),
    searchOptions:{conversation:$('dmConversation'),before:$('dmCall'),api,scope:searchScope,jump:jumpToMessage},
    tools:{$,prefix:'dm',
      record:kind=>{const scope=fileScope();if(scope.current())return composer.record(kind,scope);},

      draft:{area:$('dmConversation'),
        scope:()=>visible && !replyDrafts.has(selected) && (friend()?.chat?.canQueueFiles||friend()?.chat?.files) && !$('strictProxy').checked ?
          {type:'dm',id:selected,profile:owner,key:owner+'/'+ownerDevice+'/'+selected}:null,
        async publish(target,file,caption,draftId){
          const sent=await api.offerSelectedFile(target,file,caption,draftId);
          if(visible && target.profile===owner && target.id===selected){resetHistory();await load('end');}
          return sent;
        }
      }
    },
    maxLength:4000,maxMessages:128,dayDividers:true,onError,
    messageActions(card,add){const scope=searchScope();if(scope&&!input.disabled&&latest.some(m=>m.id===card.dataset.id&&!m.missedCall))add(tr('Ответить'),()=>chooseReply(card.dataset.id,scope));},
    decorate(card,m){
      if(m.missedCall){
        const peer=selected,profile=owner,device=ownerDevice;
        card.classList.remove('text-message');card.classList.add('dm-missed-call');
        const icon=$('dmCall').querySelector('svg').cloneNode(true);
        const arrow=document.createElementNS(icon.namespaceURI,'path');
        arrow.setAttribute('d','M14 4l6 6m-6 0 3-3 4-4M14 6v4h4');
        icon.append(arrow);card.querySelector('.link-chat-body').prepend(icon);
        const again=label('button','dm-call-back',tr('Перезвонить'));
        again.type='button';
        again.onclick=()=>{
          if(visible&&selected===peer&&owner===profile&&ownerDevice===device&&!state.session&&!$('dmCall').disabled)
            $('dmCall').click();
        };
        card.append(again);return;
      }
      attachments.decorate(card,m);
      const scope=searchScope();if(m.replyTo&&scope){
        const quote=makeQuote();paintQuote(quote,m.replyTo,scope);card.classList.add('has-reply');card.prepend(quote);
      }
    },
    rowVersion:m=>JSON.stringify([m.attachment?.state,m.attachment?.resumeAvailable,m.replyTo]),
    updateRow:attachments.updateRow,
    async onSend(text,clientId) {
      const id=selected, person=owner,device=ownerDevice,target=replyDrafts.get(id);
      if(!friend() || !visible)return false;
      await request('chat-send',{id,text,clientId,...(target?{profileDevice:device,replyTo:target.id}:{})});
      if(owner===person&&device===ownerDevice&&replyDrafts.get(id)===target)replyDrafts.delete(id);
      if(id===selected && owner===person&&device===ownerDevice){resetHistory();await load();}
      return true;
    }});
  const emoji=$('dmEmoji');
  function fileScope(){
    const id=selected,profileId=owner;
    const current=()=>selected===id && owner===profileId && !!friend() && visible;
    const doFile=(action,fields={})=>api.direct({op:'chat-attachment',id,profileId,action,...fields});
    return {context:'dm',name:friend()?.name,current,doFile,
      api:({op,id:messageId,requestId})=>doFile(op,messageId?{messageId}:{requestId}),
      async sendClip(kind,bytes){
        if(!current() || $('strictProxy').checked)throw Error(tr('Профиль LINK изменился. Откройте диалог снова.'));
        await doFile('clip',{kind,bytes});if(current()){resetHistory();await load('end');}
      }};
  }
  let backgroundChat=null;
  function markRead() {
    if(!visible||!selected||loading||backgroundChat===selected||!friend()?.chat?.unread||document.hidden||!document.hasFocus()||document.querySelector('dialog[open]'))return;
    const bounds=scroll.getBoundingClientRect(),unread=new Set(latest.filter(m=>m.direction==='in'&&m.unread).map(m=>m.id));
    const ids=[];
    for(const row of log.children){
      if(!unread.has(row.dataset.id))continue;
      const rect=row.getBoundingClientRect(),amount=Math.min(bounds.bottom,rect.bottom)-Math.max(bounds.top,rect.top);
      if(rect.height>0&&amount>=Math.min(rect.height,24))ids.push(row.dataset.id);
    }
    const id=selected,person=owner,key=ids.join('/');
    if(!ids.length||readThrough===key||readRequest===key)return;
    readRequest=key;
    request('chat-read',{id,ids}).then(result=>{
      if(selected===id&&owner===person&&result?.readApplied!==false)readThrough=key;
    }).catch(onError).finally(()=>{if(readRequest===key)readRequest=null;});
  }
  let wide=false,wideProfile=true,narrowProfile=false,sharedKey='';
  const profile=$('dmProfile'),profileToggle=$('dmProfileToggle'),conversation=$('dmConversation');
  const closeProfile=$('dmCloseProfile'),thread=conversation.querySelector('.dm-thread-body');
  function searchScope(){
    const data=direct.raw(),contact=friend();
    return visible&&owner&&contact&&direct.active()&&data.me?.id===owner&&data.me?.device===ownerDevice&&
      data.friends.some(c=>c.id===selected&&c.state==='friend')&&!data.blocked?.some(c=>c.id===selected)?
      {profileId:owner,device:ownerDevice,id:selected,name:contact.name}:null;
  }
  const sameScope=(left,right)=>!!left&&!!right&&left.profileId===right.profileId&&left.device===right.device&&left.id===right.id;
  async function jumpToMessage(id,scope){
    if(!sameScope(searchScope(),scope))return;
    resetHistory({around:id});searchHit=pendingJump=id;loading=true;showInfo();await load();
  }
  function profileLayout(){
    const focused=document.activeElement;
    const hadProfileFocus=profile.contains(focused);
    if(visible&&!conversation.hidden)wide=conversation.clientWidth>=740;
    const show=visible&&!!friend()&&(wide?wideProfile:narrowProfile);
    profile.hidden=!show;
    conversation.classList.toggle('with-profile',show);
    conversation.classList.toggle('compact-profile',!wide);
    profileToggle.setAttribute('aria-expanded',String(show));
    if(visible&&friend()&&hadProfileFocus&&(!show||(wide&&focused===closeProfile))){
      profileToggle.focus({preventScroll:true});
    }
    if(show)sharedGroups();
  }
  function sharedGroups(){
    const groups=direct.raw().groups?.items||[],list=$('dmSharedList');
    const key=JSON.stringify([owner,selected,groups.map(g=>[g.id,g.epoch,g.revision,g.avatarRev])]);
    if(sharedKey===key)return;
    sharedKey=key;list.replaceChildren();$('dmSharedGroups').hidden=true;
    if(!groups.length||$('strictProxy').checked)return;
    request('group-shared-with',{person:selected}).then(items=>{
      if(sharedKey!==key||!Array.isArray(items))return;
      for(const group of items){
        const button=document.createElement('button'),mark=document.createElement('span');
        button.type='button';paintGroupMark(mark,group);
        button.append(mark,label('span','',group.name));button.onclick=()=>openGroup(group.id);
        list.append(button);
      }
      $('dmSharedGroups').hidden=!items.length;
    }).catch(()=>{if(sharedKey===key)sharedKey='';});
  }
  profileToggle.onclick=()=>{
    if(wide)wideProfile=!wideProfile;else narrowProfile=!narrowProfile;
    profileLayout();
    if(!wide&&narrowProfile)closeProfile.focus({preventScroll:true});
  };
  function dismissProfile(){
    narrowProfile=false;
    profileLayout();
    profileToggle.focus({preventScroll:true});
  }
  closeProfile.onclick=dismissProfile;
  thread.addEventListener('focusin',()=>{
    if(!wide&&narrowProfile){narrowProfile=false;profileLayout();}
  });
  new ResizeObserver(profileLayout).observe(conversation);
  conversation.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&!wide&&!profile.hidden&&!conversation.querySelector('details[open]')){
      event.preventDefault();dismissProfile();
    }
  });
  function showInfo() {
    chat.validateTools();
    security.sync();
    paintReplyDraft();
    const c=friend();
    $('dmConversation').hidden=!c; $('dmIdle').hidden=!!c;
    $('messagesPage').classList.toggle('has-dialog',!!c);
    profileLayout();
    if(!c){sharedKey='';if($('dmSharedList').childElementCount)$('dmSharedList').replaceChildren();return;}
    paintAvatar($('dmAvatar'),c.name,c.avatar);
    $('dmTitle').textContent=c.name;
    const muted=mutedUntil(c);
    const muteSummary=muted==='forever'?tr('Без звука до ручного включения'):
      muted?tr('Без звука до {date}').replace('{date}',()=>lastContact.format(muted)):tr('Уведомления включены');
    if($('dmMuteStatus').textContent!==muteSummary)$('dmMuteStatus').textContent=muteSummary;
    const online=c.online===true;
    const seen=!online&&c.status==='offline'&&Number.isFinite(c.lastSeen)&&c.lastSeen>0&&c.lastSeen<=Date.now();
    $('dmPresence').textContent=seen?tr('Последний раз в сети · {date}').replace('{date}',()=>lastContact.format(c.lastSeen)):contactStatusLabel(c);
    $('dmPresence').classList.toggle('available',online);
    $('dmIntro').hidden=loading||loadError||hasMore;
    for(const id of ['dmIntroAvatar','dmProfileAvatar'])paintAvatar($(id),c.name,c.avatar);
    $('dmProfileAvatar').dataset.online=String(online);
    $('dmProfileAvatar').dataset.status=c.status||'';
    $('dmIntroName').textContent=$('dmProfileName').textContent=c.name;
    $('dmProfileStatus').textContent=$('dmPresence').textContent;
    $('dmProfileCover').dataset.cover=c.cardStyle?.cover||'default';
    $('dmAboutText').textContent=c.cardStyle?.about||'';
    $('dmAbout').hidden=!c.cardStyle?.about;
    const date=new Date(c.added);
    const dated=Number.isFinite(c.added)&&c.added>0&&Number.isFinite(date.getTime());
    $('dmFriendSince').hidden=!dated;
    if(dated){
      const time=$('dmFriendSince').querySelector('time');time.dateTime=date.toISOString();time.textContent=fullDate.format(date);
    }
    input.placeholder=tr('Сообщение · {name}').replace('{name}',()=>c.name);
    const data=direct.raw();
    const callText=tr(state.session?'Пригласить в звонок':'Позвонить');
    $('dmCall').title=callText; $('dmCall').setAttribute('aria-label',callText);
    $('dmCall').disabled=!online || !!data.outgoing || !!data.incoming || !!state.starting ||
      $('strictProxy').checked || !!(state.session && (state.session.internet || state.session.groupVoice || state.session.role!=='host'));
    for(const button of log.querySelectorAll('.dm-call-back')){
      button.hidden=!!state.session;
      button.disabled=$('dmCall').disabled;
      button.title=online?'':tr('Не в сети');
    }
    const strict=$('strictProxy').checked;
    const replying=replyDrafts.has(selected);
    const canAttach=!replying && !strict && !loading && !loadError && (c.chat?.canQueueFiles===true||c.chat?.files===true);
    $('dmFileHint').hidden=canAttach;
    $('dmFileHint').textContent=canAttach?'':tr(replying?'Сначала отправьте или отмените текстовый ответ.':'Подключите устройство друга с поддержкой вложений.');
    const note=clearingFiles?.owner===owner?'Удаляем скачанные файлы…':loadError?'Не удалось открыть историю.':loading?'Загрузка переписки…':strict?'Личные сообщения LINK недоступны в строгом режиме.':!online?
      'Сообщения будут доставлены, когда друг появится в сети.':!c.chat?.supported?
      'Для доставки личных сообщений другу нужна версия LINK с чатами.':'';
    $('dmNotice').textContent=tr(note); $('dmNotice').hidden=!note;
    $('dmRetry').hidden=!loadError;
    $('dmEarlier').hidden=!hasMore || loadError || loading;
    $('dmPast').hidden=!hasLater;
    $('dmLater').disabled=loading;
    $('dmLatest').disabled=loading;
    $('dmClear').disabled=clearingFiles?.owner===owner || loading || (!loadError && !latest.length && !c.chat?.downloads);
    chat.setEnabled(!loadError && !loading && !strict,canAttach);
  }
  async function load(position) {
    const id=selected, revision=++sequence;
    if(!id || !visible)return;
    try {
      const history=await request('chat-history',{id,profileDevice:ownerDevice,...historyView});
      if(revision!==sequence || selected!==id || !visible)return;
      if(historyView.around&&history.found===false){
        const wanted=pendingJump;
        resetHistory();loading=true;
        if(wanted)onError(Error(language==='en'?'This message is no longer available on this PC.':'Этого сообщения больше нет на этом ПК.'));
        return load('end');
      }
      latest=history.messages;
      hasMore=history.hasMore===true;
      hasLater=history.hasLater===true;
      chat.replace(latest.map(m=>({id:m.id,missedCall:m.missedCall,text:m.missedCall?tr('Пропущенный вызов'):m.attachment?.clip==='voice'?tr('Голосовое сообщение'):m.attachment?.clip==='circle'?tr('Видеосообщение'):m.text,attachment:m.attachment,time:m.time,own:m.direction==='out',
        status:m.direction==='out'?m.status:null,replyTo:m.replyTo})));
      attachments.reconcile();loadError=false; loading=false; showInfo();
      if(position==='end')scroll.scrollTop=scroll.scrollHeight;
      if(position==='start')scroll.scrollTop=0;
      for(const row of log.querySelectorAll('.dm-search-hit'))row.classList.remove('dm-search-hit');
      if(searchHit){
        const row=[...log.children].find(el=>el.dataset.id===searchHit);
        if(row){
          row.classList.add('dm-search-hit');
          if(pendingJump){row.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});row.focus({preventScroll:true});pendingJump=null;}
        }
      }
      markRead();
    } catch(error) {
      if(revision!==sequence)return;
      loading=false; loadError=true; showInfo(); onError(error);
    }
  }
  function select(id,focus=true) {
    if(id && !contacts.some(c=>c.id===id))return;
    if(selected!==id) {
      attachments.clear();composer?.clearFor('dm');$('dmAttach').open=false;
      const previous=chat.reset(drafts.get(id));
      if(selected && friend() && previous)drafts.set(selected,previous); else drafts.delete(selected);
      selected=id; sequence++; latest=[]; resetHistory(); hasMore=hasLater=false; readThrough=readRequest=null; loadError=false; loading=!!id;
      sharedKey='';narrowProfile=false;
      $('dmActions').open=false; emoji.open=false;
    }
    drawList(); showInfo();
    if(id){
      void load().then(()=>{if(focus && selected===id && visible && document.activeElement===$('dmTitle'))input.focus({preventScroll:true});});
      if(focus)$('dmTitle').focus({preventScroll:true});
    } else if(focus)$('dmSearch').focus({preventScroll:true});
  }
  function drawList() {
    const query=$('dmSearch').value.trim().toLocaleLowerCase();
    const rows=contacts.filter(c=>c.name.toLocaleLowerCase().includes(query)).sort((a,b)=>
      (b.chat?.last?.time||0)-(a.chat?.last?.time||0) || Number(!!b.online)-Number(!!a.online) || collator.compare(a.name,b.name));
    const key=JSON.stringify([owner,selected,query,rows.map(c=>[c.id,c.name,c.avatarRev,c.online,c.status,c.inCall,c.chat?.last,c.chat?.unread,mutedUntil(c)])]);
    if(listKey===key)return;
    listKey=key;
    const previous=document.activeElement?.closest('.dm-entry')?.dataset.person;
    const buttons=rows.map(c=>{
      const b=document.createElement('button'); b.type='button'; b.className='dm-entry'; b.dataset.person=c.id;
      if(c.id===selected)b.setAttribute('aria-current','true');
      const avatar=label('span','dm-avatar','');paintAvatar(avatar,c.name,c.avatar);
      avatar.dataset.online=String(!!c.online);
      avatar.dataset.status=c.status||'';
      const last=c.chat?.last, copy=document.createElement('span');
      copy.className='dm-entry-copy';
      const preview=label('span','dm-preview','');
      if(last?.missedCall){
        preview.textContent=tr('Пропущенный вызов');
        preview.classList.toggle('dm-missed-preview',!!last.unread);
      }else appendChatText(preview,last?(last.direction==='out'?tr('Вы · '):'')+
        (last.clip==='voice'?tr('Голосовое сообщение'):last.clip==='circle'?tr('Видеосообщение'):last.text):contactStatusLabel(c));
      copy.append(label('strong','dm-entry-name',c.name),preview);
      if(mutedUntil(c)){
        const indicator=label('span','dm-muted',tr('Без звука'));indicator.title=tr('Уведомления чата отключены');copy.append(indicator);
      }
      const meta=document.createElement('span'); meta.className='dm-entry-meta';
      if(last){
        const when=new Date(last.time);
        meta.append(label('time','dm-stamp',when.toDateString()===new Date().toDateString()?clock.format(when):day.format(when)));
      }
      if(c.chat?.unread)meta.append(label('span','dm-unread',String(c.chat.unread)));
      b.append(avatar,copy,meta); b.onclick=()=>{onSelected?.();select(c.id);};
      direct.bindContactContext(b,c);
      return b;
    });
    $('dmList').replaceChildren(...buttons);
    if(previous)buttons.find(b=>b.dataset.person===previous)?.focus({preventScroll:true});
    $('dmListEmpty').hidden=!!buttons.length;
    $('dmListEmpty').textContent=tr(!owner?'Войдите в профиль LINK, чтобы открыть личные чаты.':
      query?'Совпадений нет. Измените поиск или фильтр.':'Здесь появятся ваши друзья.');
  }
  function sync(isVisible) {
    const data=direct.raw(), nextOwner=direct.active()?data.me.id:null;
    const nextDevice=nextOwner?data.me.device:null;
    const ownerChanged=nextOwner!==owner||nextDevice!==ownerDevice;
    const fresh=nextOwner?data.friends.filter(c=>c.state==='friend'):[];
    const entering=!visible && isVisible;
    if((visible && !isVisible) || ownerChanged){chat.closeTools();if(ownerChanged)attachments.clear();else attachments.close();composer?.clearFor('dm');}
    else if($('strictProxy').checked)composer?.clearFor('dm',true);
    visible=isVisible;
    if(ownerChanged){
      backgroundChat=null;
      owner=nextOwner;ownerDevice=nextDevice; selected=null; latest=[]; resetHistory(); hasMore=hasLater=false; sequence++; readThrough=readRequest=null; loadError=loading=false;
      drafts.clear();replyDrafts.clear();paintReplyDraft();chat.reset(); $('dmSearch').value=''; listKey='';
      $('dmStorage').open=$('dmActions').open=emoji.open=false;
      $('dmList').replaceChildren(); $('dmTitle').textContent='';paintAvatar($('dmAvatar'),'',null);
    }
    contacts=fresh;
    if(drafts.size||replyDrafts.size){
      const friends=new Set(contacts.map(c=>c.id));
      for(const id of drafts.keys())if(!friends.has(id))drafts.delete(id);
      for(const id of replyDrafts.keys())if(!friends.has(id))replyDrafts.delete(id);
    }
    if(selected && !friend()){
      const returnToList=visible&&conversation.contains(document.activeElement);
      drafts.delete(selected);select(null,false);
      if(returnToList){openList();$('dmSearch').focus({preventScroll:true});}
    }
    const unread=contacts.reduce((n,c)=>n+(c.chat?.unread||0),0);
    $('dmBadge').hidden=!unread; $('dmBadge').textContent=unread>99?'99+':String(unread);
    if(!visible){chat.validateTools();paintReplyDraft();return;}
    const bytes=data.chatStorage?.bytes||0;
    const clearing=!!owner && clearingFiles?.owner===owner;
    $('dmStorage').setAttribute('aria-busy',String(clearing));
    $('dmStorageSize').textContent=clearing?tr('Удаляем скачанные файлы…'):tr('История на этом ПК')+' · '+new Intl.NumberFormat(language,{style:'unit',unit:'kilobyte',maximumFractionDigits:1}).format(bytes/1000);
    $('dmClearAll').disabled=clearing || !owner || !(data.chatStorage?.messages || data.chatStorage?.downloads);
    drawList(); showInfo();
    if(entering && selected)void load();
    else markRead();
  }
  async function clear(all) {
    const person=owner, id=selected;
    const title=tr(all?'Очистить все личные чаты':'Очистить переписку');
    $('dmActions').open=$('dmStorage').open=false;
    const detail=all?tr('На этом ПК будут удалены сообщения всех личных чатов профиля LINK и отменена их ожидающая отправка.'):
      (friend()?.name||'')+' · '+tr('На этом ПК будут удалены сообщения этого чата и отменена их ожидающая отправка.');
    const {option,checkbox}=downloadCleanupOption('dmClearDownloads',all);
    if(!person || !await confirmAction(title,detail,title,true,option))return;
    if(owner!==person || (!all && selected!==id))return;
    chat.closeTools();
    attachments.close();
    const operation={owner:person};
    if(checkbox.checked){clearingFiles=operation;sync(visible);}
    let result;
    try{result=await request(all?'chat-clear-all':'chat-clear',{...(!all && {id}),deleteDownloads:checkbox.checked});}
    finally{if(clearingFiles===operation){clearingFiles=null;sync(visible);}}
    if(owner!==person)return;
    if(all){drafts.clear();replyDrafts.clear();}else{drafts.delete(id);replyDrafts.delete(id);}
    if(all || selected===id){sequence++; chat.reset(); latest=[]; resetHistory(); hasMore=hasLater=false; readThrough=null;}
    await direct.sync(); if(visible && selected)await load();
    if(result?.failed)onError(tr('Часть загрузок удалить не удалось. Закройте открытые файлы и повторите очистку.'));
    else if(result?.kept)onError(tr('Изменённые файлы и вложения, используемые в других чатах, сохранены.'));
  }
  $('dmClear').onclick=()=>clear(false).catch(onError);
  $('dmRemoveFriend').onclick=()=>{
    $('dmActions').open=false;
    const c=friend();if(c)direct.confirmContactChange(c,'forget').catch(onError);
  };
  $('dmProfileActions').onclick=()=>{const c=friend();if(c)direct.openContact(c);};
  $('dmClearAll').onclick=()=>clear(true).catch(onError);
  $('dmCall').onclick=()=>{if(friend() && !$('dmCall').disabled)request('call',{id:selected}).then(()=>direct.sync()).catch(onError);};
  $('dmBack').onclick=()=>{select(null,false);openList?.();};
  $('dmEarlier').onclick=()=>{
    if(!hasMore || !latest.length || loading)return;
    resetHistory({before:latest[0].id}); loading=true; showInfo(); void load('end');
  };
  $('dmLater').onclick=()=>{
    if(!hasLater || !latest.length || loading)return;
    resetHistory({after:latest.at(-1).id}); loading=true; showInfo(); void load('start');
  };
  $('dmLatest').onclick=()=>{resetHistory(); loading=true; showInfo(); void load('end');};
  $('dmSearch').oninput=drawList;
  $('dmRetry').onclick=()=>void load();
  scroll.addEventListener('scroll',markRead,{passive:true});
  window.addEventListener('focus',markRead);
  document.addEventListener('visibilitychange',markRead);
  for(const menu of [$('dmStorage'),$('dmActions')]){
    menu.addEventListener('keydown',e=>{if(e.key==='Escape' && menu.open){e.stopPropagation();menu.open=false;menu.querySelector('summary').focus();}});
    document.addEventListener('pointerdown',e=>{if(menu.open && !menu.contains(e.target))menu.open=false;});
  }
  return {select,sync,focused(){backgroundChat=null;markRead();},changed({id,profile,incoming,background,cleared,muted}){
    const data=direct.raw();
    const open=visible && selected===id;
    if(cleared&&profile===owner){
      if(id===null){drafts.clear();replyDrafts.clear();}else{drafts.delete(id);replyDrafts.delete(id);}
      if(id===null||selected===id){
        attachments.close();chat.reset();sequence++;latest=[];resetHistory();hasMore=hasLater=false;readThrough=readRequest=null;
        paintReplyDraft();
      }
    }
    if(incoming && profile===owner && open)backgroundChat=background?id:null;
    if(incoming && !muted && direct.active() && profile===data.me.id && data.friends.some(f=>f.state==='friend' && f.id===id&&!mutedUntil(f)) &&
       !data.blocked?.some(f=>f.id===id) && (background || !open || document.hidden || !document.hasFocus()))messageCue();
    if(visible && selected && (id===null || open))void load();
  }};
}
