import {createChatView,bindChatEmoji} from './chat-view.mjs';
import {tr} from './locale.mjs';
import {groupActions,make} from './group-actions.mjs';
import {groupFeed} from './group-feed.mjs';
import {ChatPlayer} from './chat-player.mjs';
import {fileCard} from './chat-attachments.mjs';
import {bindAttachmentDraft} from './attachment-draft.mjs';
import {paintGroupMark} from './group-mark.mjs';
import {paintAvatar} from './profile-appearance.mjs';
import {fileSize,transferMeter} from './transfer-progress.mjs';

const normalizeFile=value=>value.normalize('NFKC').toLowerCase().replaceAll('ё','е');
const fileStates={preparing:'Проверка сохранённой части',offline:'Устройство отправителя не в сети',paused:'Пауза',reconnecting:'Ожидает возобновления загрузки',available:'Доступно',offered:'Ожидает принятия',uploading:'Отправка',downloading:'Скачивание',saved:'Сохранено',failed:'Не удалось передать файл'};
const fileActions=[['canAccept','accept','Принять файл'],['canAccept','decline','Отклонить'],['canDownload','download','Скачать'],['canPause','pause','Пауза'],['canResume','resume','Продолжить'],['canCancel','cancel','Отменить'],['canReveal','reveal','Показать в папке'],['canWithdraw','withdraw','Отозвать файл']];
const fileStatus=f=>tr(f.live&&f.status==='available'?'У отправителя':fileStates[f.status]||'Доступно');
function fileMatches(file,author,words,filter){
  const label=normalizeFile([file.name,author,file.caption].join(' '));
  if(words.some(word=>!label.includes(word)))return false;
  switch(filter){
    case 'archive':return /\.(zip|7z|rar|tar(?:\.gz)?|iso|gz|bz2|xz|zst)$/i.test(file.name);
    case 'build':return /\.(exe|msi|msix|apk|aab|appimage|dmg|zip|7z|rar|iso|pak)$/i.test(file.name);
    case 'media':return /\.(png|jpe?g|gif|webp|avif|bmp|heic|tiff?|wav|mp3|web[am]|ogg|opus|m4[av]|mp4|mov|avi|mkv|flac|aac)$/i.test(file.name);
    case 'large':return file.size>32*1024**2;
    case 'saved':return !!file.canReveal;
    case 'pending':return file.status==='offered';
    case 'active':return ['preparing','paused','reconnecting','downloading','uploading'].includes(file.status);
    default:return true;
  }
}

export function groupPanel({$,direct,api,state,confirmAction,onError,openVoice,showGroup,openChat,selectionChanged}) {
  let owner=null,id=null,group=null,channel=null,visible=false,token=0,reading=false,queued=0,viewSeen,fileSeen,routeSeen,files=[],messages=[],before=null,more=false;
  const FILES=1,VIEW=2,HISTORY=4,FULL=VIEW|HISTORY|FILES;
  let historyError=null,fileError=null;
  let joining=null;
  const player=new ChatPlayer();
  const shelf=$('groupShelf'),search=$('groupFileSearch'),filter=$('groupFileFilter');
  function resetFilter(){search.value='';filter.value='all';$('groupFiles').scrollTop=0;}
  function closeFiles(){shelf.open=false;shelf.querySelector('summary').focus({preventScroll:true});}
  search.oninput=filter.onchange=()=>{drawFiles();$('groupFiles').scrollTop=0;};
  $('groupFilesClose').onclick=closeFiles;
  shelf.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&shelf.open){e.preventDefault();e.stopPropagation();closeFiles();}
  });
  document.addEventListener('pointerdown',e=>{if(shelf.open&&!shelf.contains(e.target))shelf.open=false;});
  const selections=new Map(),drafts=new Map(),keys=new Map(),busy=new Set();
  const empty={items:[],invites:[],transfers:[]};
  const source=()=>direct.active() && direct.raw().groups || empty;
  const isOnline=()=>!!group && (group.role==='owner'||group.online===true);
  const current=()=>({owner,id,group,channel,online:isOnline(),friends:direct.raw().friends||[]});
  const call=(op,args={})=>api.direct({op,...args});
  async function command(op,args={}){
    const stamp=owner,action=op+JSON.stringify(args);
    if(!stamp||!direct.active()||stamp!==direct.raw().me.id||busy.has(action))throw Error(tr('Дождитесь завершения операции.'));
    busy.add(action);
    try{
      const result=await call(op,args);
      if(owner===stamp)await direct.sync();
      return result;
    }finally{busy.delete(action);}
  }
  const showSelection=(next,preferred)=>{showGroup();selectGroup(next,preferred);};
  const actions=groupActions({$,context:current,command,confirmAction,selectGroup:showSelection,showParticipant:direct.participant,onError});
  const feed=groupFeed({$,openChat,showParticipant:direct.participant,manageMember:person=>actions.manageMember(person)});
  const draftKey=()=>owner+'/'+id+'/'+channel?.id;
  const {validate:validateAttachment,pick:pickFiles}=bindAttachmentDraft({area:$('groupText'),input:$('groupInput'),onError,scope:()=>visible && channel?.type==='text' && isOnline() && !group.transferring && !$('strictProxy').checked ?
    {type:'group',profile:owner,group:id,channel:channel.id,key:draftKey()}:null,
    async publish(target,file,caption,draftId){
      const result=await api.offerSelectedFile(target,file,caption,draftId);
      if(target.key===draftKey())await direct.sync().catch(onError);
      return result;
    },
    complete(target){
      if(visible&&target.key===draftKey()){resetFilter();drawFiles();shelf.open=true;}
    }});
  function switchChannel(next=null){
    player.clear();
    resetFilter();
    const old=channel && draftKey();
    channel=next;
    validateAttachment();
    const previous=chat.reset(channel && drafts.get(draftKey()));
    if(old){if(previous)drafts.set(old,previous);else drafts.delete(old);}
    messages=[];files=[];before=null;more=false;historyError=fileError=null;keys.delete('files');
    $('groupShelf').open=false;$('groupEmoji').open=false;$('groupFiles').replaceChildren();feedback(null);
  }
  function selectGroup(next,preferred){
    if(!source().items?.some(g=>g.id===next))return;
    if(next!==id){actions.close();switchChannel();group=null;id=next;token++;selectionChanged();}
    if(preferred){selections.set(next,preferred);if(channel?.id!==preferred){switchChannel();token++;}}
    draw();reload();
  }
  async function enterVoice(target){
    if(joining)return;
    joining=target.id;draw();
    try{await openVoice(id,target.id);}catch(error){onError(error);}
    finally{joining=null;draw();}
  }
  function chooseChannel(target){
    if(target.type==='voice' && isOnline() && !group.transferring)return enterVoice(target);
    if(channel?.id!==target.id){
      switchChannel(target);selections.set(id,target.id);token++;
    }
    showGroup();draw();reload();$('groupChannelName').focus({preventScroll:true});
  }
  const chat=createChatView({log:$('groupLog'),scroll:$('groupScroll'),form:$('groupComposer'),input:$('groupInput'),empty:$('groupEmptyChat'),send:$('groupSend'),
    dayDividers:true,maxLength:1200,onError,rowVersion:m=>{
      const f=m.file&&files.find(f=>f.id===m.file.id);
      return JSON.stringify([m.author,m.text,m.file,m.time,f?.status,f&&fileActions.map(([can])=>!!f[can]),m.file&&group.role]);
    },
    updateRow:(card,m)=>{
      const transfer=card.querySelector('.group-chat-transfer');
      if(transfer){
        const f=files.find(f=>f.id===m.file.id);
        if(f)updateTransfer(transfer,f);
      }
    },
    decorate:(card,m)=>{
      if(!m.file)return;
      const file=files.find(f=>f.id===m.file.id);
      const scope={group:id,channel:channel.id,file:m.file.id},key=draftKey();
      player.groupPreview(card,file,group.role==='owner',()=>{
        if(!visible||key!==draftKey())throw Error(tr('Группа недоступна.'));
        return call('group-file-preview',scope);
      },onError);
      const b=make('button',m.file.name||tr('Файл канала'),'button button-secondary');b.type='button';b.dataset.action='channel-file';
      b.onclick=()=>{
        resetFilter();drawFiles();shelf.open=true;
        const row=[...$('groupFiles').children].find(el=>el.dataset.file===m.file.id);
        (row?.querySelector('button')||row||shelf.querySelector('summary')).focus();
      };
      if(!file||card.querySelector('.preview-photo,.preview-voice,.preview-circle')){card.append(b);return;}
      const body=card.querySelector('.link-chat-body');
      if(m.text===file.name){body.hidden=true;body.replaceChildren();}
      card.dataset.filename=file.name;
      b.title=tr('Файлы канала');b.textContent=file.name;
      const actions=make('div','','chat-file-actions');
      addFileActions(actions,file,true);
      const meter=['downloading','uploading','paused','reconnecting','preparing'].includes(file.status)?make('div','','group-chat-transfer'):null;
      card.append(fileCard({name:file.name,title:b,size:file.size,state:file.status,status:fileStatus(file),actions,meter}));
    },
    onSend:async (text,nonce)=>{
      if(!channel||channel.type!=='text'||!isOnline())return false;
      await command('group-send',{id,channel:channel.id,text,nonce});return true;
    }});
  function once(key,value,fn){
    const encoded=JSON.stringify(value);if(keys.get(key)===encoded)return;
    keys.set(key,encoded);fn();
  }
  function little(parent,title,fn){
    const b=make('button',tr(title),'button button-secondary');b.type='button';b.onclick=()=>{b.disabled=true;Promise.resolve().then(fn).catch(onError).finally(()=>{b.disabled=false;});};parent.append(b);return b;
  }
  function invitations(list,transfers){
    const box=$('groupInvites'),focused=box.contains(document.activeElement)?document.activeElement.dataset.answer:null;
    box.replaceChildren();
    for(const [items,isTransfer] of [[list,false],[transfers,true]])for(const offer of items){
      const row=make('article','','invite-card'),avatar=make('span','','invite-avatar');
      paintGroupMark(avatar,offer);
      const copy=make('div','','invite-copy'),buttons=make('div','','invite-actions'),recipient=owner;
      copy.append(make('small',tr(isTransfer?'Предложение владения':'Приглашение в группу'),'invite-kind'),make('strong',offer.name));
      if(offer.fromName)copy.append(make('small',tr('Владелец группы')+' · '+offer.fromName));
      if(isTransfer)copy.append(make('small',tr('Этот компьютер станет хранилищем группы.')));
      for(const yes of [true,false]){
        const button=make('button',tr(yes?'Принять':'Отклонить'),'button '+(yes?'button-primary':'button-secondary'));
        button.type='button';
        button.dataset.answer=[offer.id,isTransfer,yes].join('/');
        button.onclick=async()=>{
          for(const b of buttons.children)b.disabled=true;
          try{
            if(isTransfer && yes && !await confirmAction(tr('Принять владение группой?'),offer.name+' · '+tr('Этот компьютер станет хранилищем группы.'),tr('Принять владение')))return;
            if(owner!==recipient)return;
            await command(isTransfer?'group-transfer-answer':'group-answer',{id:offer.id,accept:yes});
            if(yes && owner===recipient)showSelection(offer.id);
          }catch(error){onError(error);}finally{for(const b of buttons.children)b.disabled=false;}
        };
        buttons.append(button);
      }
      row.append(avatar,copy,buttons);box.append(row);
    }
    if(focused)([...box.querySelectorAll('button')].find(b=>b.dataset.answer===focused)||box.querySelector('button')||$('groupsTitle')).focus({preventScroll:true});
  }
  function occupants(data){
    if(!group)return {};
    const result=isOnline()?{...group.voiceRooms}:{};
    const session=state.session,voice=session?.groupVoice;
    if(voice?.group===id && !state.controlLost){
      const contacts=data.mixRoom===session.mixRoom?data.roomContacts:null;
      result[voice.channel]=state.peers.map(peer=>({id:peer.id===session.selfId?owner:contacts?.[peer.id],
        name:peer.name,seat:peer.id,micMuted:peer.micMuted,sharing:peer.sharing,own:peer.id===session.selfId}));
    }
    return result;
  }
  function participantList(channel,people,data){
    const list=make('ul','','group-voice-members');list.setAttribute('aria-label',channel.name);
    const screenIcon=$('navRoom').querySelector('svg'),muteIcon=$('groupMutedIcon').content.firstElementChild;
    for(const person of people){
      const row=make('li','','group-voice-member'),avatar=make('span','','group-voice-avatar');
      const photo=person.id===owner?data.me?.avatar:data.friends?.find(f=>f.id===person.id&&f.state==='friend')?.avatar;
      paintAvatar(avatar,person.name,photo);
      const label=person.name+(person.own?tr(' · вы'):'');
      row.dataset.groupSeat=person.seat;row.title=label;
      row.append(avatar,make('span',label,'group-voice-name'));
      for(const [shown,icon,status] of [[person.sharing,screenIcon,'Показывает экран'],[person.micMuted,muteIcon,'Микрофон выключен']]){
        if(!shown)continue;
        const glyph=icon.cloneNode(true);glyph.classList.add('group-voice-status');
        row.append(glyph,make('span',tr(status),'sr-only'));row.title+=' · '+tr(status);
      }
      list.append(row);
    }
    return list;
  }
  // A folded category keeps the current channel and any joined voice channel accessible.
  let categoryGroup;
  const folded=new Set();
  function drawChannels(people,data){
    const list=$('groupChannels'),active=document.activeElement?.dataset;
    const focusId=active?.groupChannel||active?.channelSettings;list.replaceChildren();
    if(!group)return;
    if(categoryGroup!==group.id){categoryGroup=group.id;folded.clear();}
    for(const type of ['text','voice']){
      const channels=group.channels.filter(c=>c.type===type);if(!channels.length)continue;
      const heading=make('h2','','group-section-title');
      const toggle=make('button','','channel-fold'),label=tr(type==='text'?'Текстовые каналы':'Голосовые каналы');
      toggle.type='button';toggle.dataset.category=type;
      toggle.append(make('span',label),make('small',String(channels.length)));
      const section=make('div','','channel-category');
      section.id='channels-'+type;
      toggle.setAttribute('aria-controls',section.id);
      function update(){
        const closed=folded.has(type);
        toggle.setAttribute('aria-expanded',String(!closed));
        section.classList.toggle('folded',closed);
      }
      toggle.onclick=()=>{
        if(folded.has(type))folded.delete(type);else folded.add(type);
        update();
      };
      heading.append(toggle);list.append(heading,section);update();
      if(active?.category===type)toggle.focus({preventScroll:true});
      for(const c of channels){
        const row=make('div','','group-channel-row'),b=make('button','','group-channel');
        b.type='button';b.dataset.groupChannel=c.id;b.setAttribute('aria-current',String(c.id===channel?.id));
        const joined=state.session?.groupVoice?.group===id&&state.session.groupVoice.channel===c.id;
        row.classList.toggle('is-selected',c.id===channel?.id);row.classList.toggle('is-connected',joined);
        if(type==='voice'){
          b.title=tr(joined?'Вернуться в звонок':'Войти в голосовой канал')+' · '+c.name;
          b.setAttribute('aria-label',b.title);b.disabled=joining!==null;
        }else b.title=c.name;
        if(type==='voice')b.append($('groupVoicePane').querySelector('svg').cloneNode(true));
        else {const mark=make('b','#');mark.setAttribute('aria-hidden','true');b.append(mark);}
        b.append(make('span',c.name));b.onclick=()=>chooseChannel(c);row.append(b);
        if(group.role==='owner'||group.role==='admin'){
          const edit=make('button','···','group-channel-settings');edit.type='button';edit.dataset.channelSettings=c.id;
          edit.title=tr('Настройки канала')+' · '+c.name;edit.setAttribute('aria-label',edit.title);edit.onclick=()=>actions.channel(c.id);row.append(edit);
          b.oncontextmenu=e=>{e.preventDefault();actions.channel(c.id);};
        }
        section.append(row);
        if(people[c.id]?.length)section.append(participantList(c,people[c.id],data));
        if(focusId===c.id)(active.groupChannel?b:row.querySelector('[data-channel-settings]'))?.focus({preventScroll:true});
      }
    }
  }
  function updateTransfer(transfer,f){
    const checking=f.status==='preparing';
    transferMeter(transfer,checking?f.verified:f.done,checking?f.verifyTotal:f.size,checking?0:f.bytesPerSecond,f.name);
  }
  function addFileActions(row,f,inChat=false){
    for(const [can,op,text] of fileActions){
      if(!f[can] || op==='cancel'&&f.canAccept)continue;
      if(inChat&&op==='download'&&f.canReveal)continue;
      const scope={group:id,channel:channel.id,file:f.id},person=owner;
      const button=little(row,text,async()=>{
        if(op==='withdraw' && !await confirmAction(tr('Отозвать файл?'),f.name,tr('Отозвать файл'),true))return;
        if(person!==owner||scope.group!==id||scope.channel!==channel?.id)return;
        await command('group-file-'+op,scope);
      });
      if(inChat)button.dataset.action=op;
      else button.dataset.groupFileAction=op;
    }
  }
  function drawFiles(){
    const box=$('groupFiles'),scroll=box.scrollTop,focused=document.activeElement?.closest('[data-group-file-action]');
    const previous=focused && [focused.parentElement.dataset.file,focused.dataset.groupFileAction];box.replaceChildren();
    const count=files.filter(file=>file.canAccept).length;
    $('groupFileRequests').hidden=!count;$('groupFileRequests').textContent=count||'';
    const shelfTitle=tr('Файлы канала')+(count?' · '+tr('Ожидает принятия')+' · '+count:'');
    const summary=$('groupShelf').querySelector('summary');summary.title=shelfTitle;summary.setAttribute('aria-label',shelfTitle);
    if(!files.length)box.append(make('p',tr('В канале пока нет файлов.'),'group-meta'));
    const words=normalizeFile(search.value).trim().split(/\s+/).filter(Boolean);
    let matches=0;
    for(const f of files){
      const row=make('div','','group-file'),info=make('div','','group-file-info');row.dataset.file=f.id;
      const status=fileStatus(f),author=group?.members.find(m=>m.id===f.author)?.name;
      if(!fileMatches(f,author,words,filter.value))continue;
      matches++;row.tabIndex=-1;
      const checking=f.status==='preparing',transferring=checking||['uploading','downloading','paused','reconnecting'].includes(f.status);
      info.append(make('strong',f.name),make('small',[author,transferring?'':fileSize(f.size),status].filter(Boolean).join(' · '),'group-meta'));row.append(info);
      if(f.caption)info.append(make('span',f.caption,'group-file-caption'));
      if(transferring){
        const transfer=make('div');updateTransfer(transfer,f);info.append(transfer);
      }
      addFileActions(row,f);box.append(row);
    }
    const countLabel=matches+' / '+files.length;
    if($('groupFileCount').textContent!==countLabel)$('groupFileCount').textContent=countLabel;
    if(files.length&&!matches){
      box.append(make('p',tr('Совпадений нет. Измените поиск или фильтр.'),'group-meta'));
      little(box,'Сбросить поиск и фильтр',()=>{resetFilter();drawFiles();search.focus();});
    }
    box.scrollTop=scroll;
    if(previous){const row=[...box.children].find(el=>el.dataset.file===previous[0]);
      (row?.querySelector('[data-group-file-action="'+previous[1]+'"]')||row?.querySelector('button')||$('groupShelf').querySelector('summary')).focus({preventScroll:true});}
  }
  function feedback(e){
    const box=$('groupFeedback');box.hidden=!e;
    box.textContent=e?String(e.message||e).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,''):'';
    $('groupRetry').hidden=!e;
  }
  function draw(){
    validateAttachment();
    const {invites=[],transfers=[]}=source(),badge=$('groupBadge'),count=owner?invites.length+transfers.length:0;
    badge.hidden=!count;badge.textContent=count||'';
    const data=direct.raw();
    feed.members(group,data,visible && !$('groupsPage').hidden && channel?.type==='text');
    if(!visible)return;
    once('header',[group?.id,group?.name,group?.avatarRev],()=>{
      $('groupsTitle').textContent=group?.name||tr('Группы');
      $('groupsTitle').title=group?.name||'';
      $('groupContextMark').hidden=!group;
      if(group)paintGroupMark($('groupContextMark'),group);
    });
    $('groupMembersButton').hidden=$('groupOptions').hidden=!group;
    if(group)$('groupMembersButton').querySelector('small').textContent=String(group.members.length);
    once('invites',[owner,invites,transfers],()=>invitations(owner?invites:[],owner?transfers:[]));
    const people=occupants(data);
    once('channels',[group?.id,group?.role,channel?.id,group?.channels,state.session?.groupVoice,joining,people],()=>drawChannels(people,data));
    const manager=group?.role==='admin'||group?.role==='owner',online=isOnline();
    $('groupAddChannel').hidden=!manager;$('groupAddChannel').disabled=!online||!!group?.transferring;
    $('groupWelcome').hidden=!!group;$('groupContent').hidden=!group;
    if(!group){
      $('groupWelcomeTitle').textContent=tr(id?'Открываем группу…':!owner?'Войдите в профиль LINK':'Пока нет групп');
      $('groupWelcomeText').textContent=tr(!owner?'Группы доступны в профиле LINK на этом ПК.':'Создайте группу для друзей или примите приглашение.');
      $('groupBegin').hidden=!!id;$('groupBegin').textContent=tr(owner?'Создать группу':'Открыть профиль LINK');
      if(id && $('groupFeedback').textContent){$('groupWelcomeText').textContent=$('groupFeedback').textContent;$('groupBegin').hidden=false;$('groupBegin').textContent=tr('Попробовать снова');}
      return;
    }
    $('groupChannelName').textContent=channel?(channel.type==='text'?'# ':'')+channel.name:tr('Каналы');
    $('groupConnection').textContent=tr(group.transferring?'Идёт передача владения':online?'':'Компьютер владельца вне сети. Сообщения и файлы станут доступны при подключении.');
    const text=channel?.type==='text',voice=channel?.type==='voice';
    $('groupText').hidden=!text;$('groupVoicePane').hidden=!voice;
    $('groupShelf').hidden=!text;
    $('groupVoiceTitle').textContent=voice?channel.name:'';
    $('groupVoiceJoin').disabled=!!joining||!online||group.transferring;
    $('groupVoiceJoin').textContent=tr(joining?'Подключение…':'Войти в голосовой канал');
    $('groupInput').disabled=!text||!online||!!group.transferring;$('groupAttach').disabled=$('groupInput').disabled||$('strictProxy').checked;
    $('groupAttach').title=$('strictProxy').checked?tr('В строгом режиме вложения недоступны.'):$('groupAttach').getAttribute('aria-label');
    $('groupEmoji').hidden=$('groupInput').disabled;
    if(text)$('groupInput').placeholder=tr('Сообщение в канал')+' #'+channel.name;
    $('groupEarlier').hidden=!more;$('groupLatest').hidden=!before;
    if(text){
      const shared=before?[]:files.filter(f=>f.live).map(f=>({
        id:'live-'+f.id,person:f.author,at:f.time,text:f.caption,
        file:{id:f.id,name:f.name+' · '+fileSize(f.size)+' · '+tr(f.sourceOnline===false?'Устройство отправителя не в сети':'У отправителя')}
      }));
      feed.messages(chat,shared.length?[...messages,...shared].sort((a,b)=>a.at-b.at):messages,group,data);
      player.reconcile();
      once('files',[id,channel.id,files,group.members.map(m=>m.name)],drawFiles);
    }
    actions.refresh();
  }
  function viewKey(item){
    return item&&JSON.stringify([item.id,item.owner,item.device,item.epoch,item.online,item.revision,item.viewVersion]);
  }
  async function reload(scope=FULL){
    if(!visible||!id||!owner)return;
    if(reading){queued|=scope;return;}
    reading=true;
    const generation=token,selected=id;
    const summary=source().items.find(item=>item.id===selected);
    let readHistory=!!(scope&HISTORY),readFiles=!!(scope&FILES);
    try{
      if(scope&VIEW){
        viewSeen=viewKey(summary);routeSeen=summary?.ownerRoute;
        const previous=group,priorChannel=channel;
        const info=await call('group-open',{id:selected});
        if(!visible||generation!==token||selected!==id)return;
        if(!info?.id)throw Error(tr('Группа недоступна.'));
        group=info;
        const next=info.channels.find(c=>c.id===selections.get(id)) || info.channels[0];
        if(channel?.id!==next?.id){switchChannel(next);if(next)selections.set(id,next.id);}
        else channel=next||null;
        const changedAccess=!previous||previous.epoch!==info.epoch||previous.owner!==info.owner||previous.device!==info.device||
          previous.role!==info.role||previous.online!==info.online||previous.transferring!==info.transferring||priorChannel?.id!==next?.id;
        // A legacy host sends only a group-wide revision. Refresh both lists in that case.
        readHistory ||= changedAccess || next?.messageCount===undefined || priorChannel?.messageCount!==next.messageCount || priorChannel?.lastMessage!==next.lastMessage;
        readFiles ||= changedAccess || next?.fileCount===undefined || priorChannel?.fileCount!==next.fileCount || priorChannel?.lastFile!==next.lastFile;
        draw();
      }
      if(channel?.type==='text' && isOnline() && !group.transferring){
        if(readFiles)fileSeen=summary?.fileVersions?.[channel.id]||0;
        const [history,list]=await Promise.allSettled([readHistory?call('group-history',{id,channel:channel.id,...(before?{before}:{})}):null,
          readFiles?call('group-file-list',{group:id,channel:channel.id}):null]);
        if(!visible||token!==generation)return;
        if(history.status==='rejected'){messages=[];more=false;before=null;historyError=history.reason;}
        else if(readHistory){messages=history.value.messages||[];more=!!history.value.more;historyError=null;}
        if(list.status==='rejected'){files=[];fileError=list.reason;}
        else if(readFiles){files=Array.isArray(list.value)?list.value:[];fileError=null;}
      }else{files=[];more=false;historyError=fileError=null;}
      feedback(historyError||fileError);draw();
    }catch(e){if(visible&&generation===token){actions.close();switchChannel();group=null;feedback(e);draw();}}
    finally{reading=false;if(queued){const next=queued;queued=0;void reload(next);}}
  }
  function sync(shown,roomVoice){
    const who=direct.active()?direct.raw().me.id:null;
    if(who!==owner){actions.close();switchChannel();drafts.clear();selections.clear();keys.clear();id=group=null;owner=who;token++;viewSeen=undefined;fileSeen=0;}
    const was=visible;visible=shown;
    if(!shown&&was){actions.close();player.close();token++;}
    const items=source().items||[];
    if(!items.some(g=>g.id===id)){const next=items[0]?.id||null;if(id!==next){actions.close();switchChannel();id=next;group=null;token++;}}
    if(roomVoice && items.some(g=>g.id===roomVoice.group) && (id!==roomVoice.group||selections.get(id)!==roomVoice.channel)){
      selectGroup(roomVoice.group,roomVoice.channel);return;
    }
    const item=items.find(g=>g.id===id);
    if(group)group.voiceRooms=item?.voiceRooms;
    draw();
    if(!shown||!item)return;
    const nextView=viewKey(item),nextFile=item.fileVersions?.[channel?.id]||0;
    let scope=!was||item.ownerRoute!==routeSeen?FULL:(nextView!==viewSeen?VIEW:0)|(nextFile!==fileSeen?FILES:0);
    if(scope){
      // Discard a response for an outdated view (including a revoked channel).
      if(reading&&(scope&VIEW)){token++;scope=FULL;}
      viewSeen=nextView;fileSeen=nextFile;routeSeen=item.ownerRoute;reload(scope);
    }
  }
  $('groupCreate').onclick=()=>{if(owner){showGroup();actions.create();}else direct.open('home');};
  $('groupBegin').onclick=()=>id?reload():owner?actions.create():direct.open('home');
  $('groupAddChannel').onclick=actions.addChannel;$('groupMembersButton').onclick=actions.members;$('groupOptions').onclick=actions.options;
  $('groupEarlier').onclick=()=>{if(more&&messages.length){before=messages[0].id;token++;reload();}};
  $('groupLatest').onclick=()=>{before=null;token++;reload();};
  $('groupRetry').onclick=()=>reload();
  const emoji=$('groupEmoji');
  bindChatEmoji({menu:emoji,choices:emoji.querySelector('.link-chat-emoji-choices'),input:$('groupInput')});
  $('groupAttach').onclick=pickFiles;
  $('groupVoiceJoin').onclick=()=>{if(channel?.type==='voice'&&isOnline()&&!group.transferring)enterVoice(channel);};
  function opensCall(groupId=id){
    const voice=state.session?.groupVoice;
    return !!voice && voice.group===groupId && selections.get(groupId)===voice.channel;
  }
  return {sync,select:selectGroup,opensCall,get selected(){return id;}};
}
