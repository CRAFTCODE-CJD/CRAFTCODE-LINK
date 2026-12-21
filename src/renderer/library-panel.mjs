import {gameGallery,viewer} from './library-media.mjs';
import {t,el,button,field,check,modal,guarded,confirm,confirmLaunch,storagePicker,art,channel,when,status,meter,describeError} from './library-ui.mjs';
import {publisher} from './library-publish.mjs';
import {bigScreen} from './library-pad.mjs';
import {fileSize} from './transfer-progress.mjs';

async function clearGameCache(prompt,request,review){
  const ticket={token:review.token};
  const box=el(prompt.body,'div','lib-cache-work');
  const gauge=el(box,'progress');gauge.max=review.bytes;gauge.value=0;
  gauge.ariaLabel=t('Освобождено','Freed');
  const text=el(box,'small','',t('Сверяем копии…','Verifying copies…'));
  const stop=button(box,t('Остановить','Stop'),async()=>{
    stop.disabled=true;
    try{await request('stop-cache',ticket);}
    catch{stop.disabled=false;}
  },'','stop-cache');
  stop.focus();
  let timer;
  const progress=async()=>{
    const state=await request('cache-progress',ticket).catch(()=>null);
    if(!state||!box.isConnected)return;
    gauge.value=state.bytes;
    text.textContent=state.stopping?t('Останавливаем…','Stopping…'):t('Освобождено ','Freed ')+fileSize(state.bytes);
    timer=setTimeout(progress,400);
  };
  timer=setTimeout(progress,300);
  try{return await request('clear-cache',ticket);}
  finally{clearTimeout(timer);box.remove();}
}

export function libraryPanel({$,api,libraryTogether,openChat,openGroup,openRoom,openGame}){
  const host=$('libraryPage'),badge=$('libraryBadge');
  const backdrop=el(host,'div','lib-backdrop');
  const head=el(host,'header','lib-line lib-head');
  const title=el(head,'h1','',t('Библиотека игр','Game library'));title.id='libraryTitle';title.tabIndex=-1;
  const room=button(head,t('Вернуться в звонок','Return to call'),()=>leave(openRoom),'quiet');
  const create=button(head,t('＋ Создать игру','＋ Create game'),()=>publish());
  const big=button(head,t('Большой экран','Big screen'),toggleFull);
  big.classList.add('lib-expand');
  const hint=el(host,'small','lib-hint'),tabs=el(host,'nav','lib-tabs'),groupLine=el(host,'div','lib-line lib-group');
  const filters=el(host,'div','lib-line lib-filters'),query=el(filters,'input');
  query.type='search';query.placeholder=query.ariaLabel=t('Игра или автор','Game or publisher');query.maxLength=100;
  const sort=el(filters,'select');sort.ariaLabel=t('Порядок игр','Sort games');
  for(const [v,label] of [['recent',t('Недавние','Recent')],['name',t('По названию','Title')],['size',t('По размеру','Size')]])sort.add(new Option(label,v));
  const compact=button(filters,'',()=>{list=!list;preferences();draw();});
  const search=button(head,t('Поиск и фильтры','Search & filters'),()=>{
    const open=host.classList.toggle('lib-searching');
    search.ariaExpanded=String(open);
    if(open){query.focus();query.select();}
    else{query.value='';draw();search.focus();}
  },'lib-tv-search');
  const settings=button(filters,t('Хранилище и сеть','Storage & network'),options,'quiet');
  const error=el(host,'div','lib-error');error.setAttribute('role','alert');
  const content=el(host,'div','lib-content');
  const message=el(host,'div','lib-message');message.setAttribute('role','status');
  let active=false,profile='',epoch=0,last='',pending=0,groupId=null,selected=null,tab='home',list=false,data=null;
  let timer,noticeTimer,returnTo=null,artTimer,focusGame,desktopPick;
  const onTV=()=>document.fullscreenElement===host;
  const tvPicks=new Map();
  const routes=[
    ['home',t('Обзор','Overview'),()=>true],['installed',t('Установленные','Installed'),g=>g.installed],
    ['invites',t('От друзей','From friends'),g=>!g.own&&!g.revoked],['own',t('Мои проекты','My projects'),g=>g.own],
    ['favorites',t('Избранное','Favorites'),g=>g.favorite],['updates',t('Обновления','Updates'),g=>g.update],
    ['downloads',t('Загрузки','Downloads'),g=>g.transfer||g.sharing]
  ];
  function preferences(){
    try{localStorage.setItem('link.library.layout',JSON.stringify({list,sort:sort.value}));}catch{}
  }
  try{
    const saved=JSON.parse(localStorage.getItem('link.library.layout')||'{}');
    list=saved.list===true;if(['name','size'].includes(saved.sort))sort.value=saved.sort;
  }catch{}
  function toast(text){clearTimeout(noticeTimer);message.textContent=text;noticeTimer=setTimeout(()=>message.textContent='',3600);}
  function leave(fn){
    if(document.fullscreenElement===host)document.exitFullscreen().catch(()=>{});
    fn();
  }
  async function toggleFull(){
    try{
      if(document.fullscreenElement===host)await document.exitFullscreen();
      else await host.requestFullscreen();
    }catch{toast(t('Полноэкранный режим недоступен','Full screen unavailable'));}
  }
  document.addEventListener('fullscreenchange',()=>{
    if(document.fullscreenElement&& !onTV())return;
    host.classList.toggle('lib-searching',onTV()&&!!query.value);
    search.ariaExpanded=String(host.classList.contains('lib-searching'));
    big.textContent=onTV()?t('Выйти из полноэкранного режима','Leave full screen'):t('Большой экран','Big screen');
    big.title=big.ariaLabel=big.textContent;
    if(active){draw();host.scrollTop=0;void refresh();}
  });
  function back(){
    if(host.classList.contains('lib-searching')&&!selected){search.click();return;}
    if(selected){
      selected=null;draw();
      if(returnTo){
        host.scrollTop=returnTo.top;
        [...content.querySelectorAll('button')].find(b=>b.dataset.control===returnTo.control)?.focus({preventScroll:true});
      }
    }else if(groupId)leave(()=>openGroup(groupId));
    else if(document.fullscreenElement===host)leave(()=>{});
  }
  bigScreen(host,{back,hint,search,tabs});
  host.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&!e.defaultPrevented&&!host.querySelector('dialog[open]')&&!e.target.matches('input,textarea,select')&&(selected||groupId)){
      e.preventDefault();back();
    }
  });
  query.oninput=()=>{draw();queueArt();};
  query.onkeydown=e=>{
    if(e.key==='Escape'){
      e.preventDefault();e.stopPropagation();
      if(query.value){query.value='';draw();queueArt();}
      else if(onTV())back();
    }else if(e.key==='Enter'||e.key==='ArrowDown'){
      e.preventDefault();content.querySelector('.lib-picker [aria-current=true],.lib-cover,.lib-hero button')?.focus();
    }
  };
  function queueArt(){
    clearTimeout(artTimer);
    artTimer=setTimeout(()=>{if(active)void refresh();},180);
  }
  host.addEventListener('scroll',queueArt,{passive:true});
  sort.onchange=()=>{preferences();draw();};
  function context(){
    const identity=profile,serial=epoch;
    return {host,data,groupId,
      async request(op,args={}){
        if(!identity||serial!==epoch&&op!=='discard')throw Error(t('Профиль изменился','Profile changed'));
        const value=await api.library({op,profile:identity,...args});
        if(serial!==epoch&&op!=='discard'){
          if(op==='import'&&value?.draft)await api.library({op:'discard',profile:identity,draft:value.draft}).catch(()=>{});
          throw Error(t('Профиль изменился','Profile changed'));
        }
        return value;
      },
      async after(key){
        if(epoch!==serial)return;
        if(key){selected=key;tab='own';query.value='';groupId=null;}
        await refresh(true);
      }
    };
  }
  function publish(g){
    if(!data?.active)return;
    if(g&&g.artCount>g.art.length){
      toast(t('Оформление игры ещё загружается. Повторите попытку через несколько секунд.','Game artwork is still loading. Try again in a few seconds.'));
      void refresh();return;
    }
    clearTimeout(noticeTimer);message.replaceChildren();
    publisher(context(),g);
  }
  async function call(op,g,args={}){
    const c=context(),result=await c.request(op,{key:g.key,...args});
    await c.after();return result;
  }
  function guard(fn){
    return async event=>{
      const b=event.currentTarget;
      if(b.disabled)return;
      b.disabled=true;
      try{await fn();}catch(e){if(host.contains(b))toast(describeError(e));}
      finally{b.disabled=false;}
    };
  }
  function options(){
    const {request,after}=context(),ui=modal(host,settings.textContent);
    el(ui.body,'h3','',t('Папки библиотек','Library folders'));
    const roots=el(ui.body,'div','lib-editor');
    function showRoot(root){el(roots,'div','lib-path',root.path+(Number.isFinite(root.free)?' · '+fileSize(root.free)+' '+t('свободно','free'):''));}
    data.roots.forEach(showRoot);
    button(ui.body,t('Добавить папку','Add folder'),()=>guarded(ui,async()=>{
      const root=await request('add-root');if(root){showRoot(root);await after();}
    }));
    const cache=el(ui.body,'section','lib-cache-review');
    const heading=t('Кэш игр','Game cache');
    el(cache,'h3','',heading);
    el(cache,'p','',t('Проверим, какие части загрузок уже есть в установленных играх. Ваши публикации, сохранения и версии для отката останутся на месте.','Check which downloaded parts are already present in installed games. Your publications, saves and rollback versions stay in place.'));
    const line=el(cache,'div','lib-line');
    const result=el(line,'small','',t('Проверка по запросу','Check on demand'));
    result.setAttribute('role','status');
    const skipped=n=>n?t(' · Пропущено игр: ',' · Games skipped: ')+n:'';
    const scan=button(line,t('Проверить кэш','Check cache'),()=>guarded(ui,async()=>{
      result.textContent=t('Ищем копии…','Looking for copies…');
      let review;
      try{review=await request('cache-size');}
      catch(e){result.textContent=t('Проверка не завершена','Check incomplete');throw e;}
      if(!review.bytes){
        result.textContent=t('Нет лишних копий','No redundant copies')+skipped(review.skipped);return;
      }
      const amount=t('Можно освободить до ','Free up to ')+fileSize(review.bytes);
      result.textContent=amount+skipped(review.skipped);
      if(!ui.dialog.open)return;
      const prompt=confirm(host,heading,body=>{
        el(body,'h3','',amount);
        el(body,'p','lib-confirm-text',t('Игр с копиями: ','Games with copies: ')+review.games+skipped(review.skipped));
        el(body,'p','lib-confirm-text',t('LINK сверит данные и удалит только совпадающие копии. Запущенные игры, раздачи и незаконченные загрузки пропускаются. Для восстановления повреждённых файлов позже может понадобиться автор в сети.','LINK verifies each copy before removing it. Running games, active shares and unfinished downloads are skipped. Repairing damaged files later may require the publisher to be online.'));
      },t('Очистить кэш','Clear cache'),async()=>{
        const cleared=await clearGameCache(prompt,request,review);
        result.textContent=(cleared.stopped?t('Остановлено · ','Stopped · '):'')+
          t('Освобождено ','Freed ')+fileSize(cleared.bytes)+skipped(cleared.skipped);
        await after();
      });
      prompt.dialog.addEventListener('close',()=>scan.focus(),{once:true});
    }),'quiet','cache-review');
    el(ui.body,'h3','',t('Фоновая передача','Background transfers'));
    const limits=data.limits||{};
    const speed=field(ui.body,t('Лимит, КиБ/с · 0 без ограничения','Limit, KiB/s · 0 for unlimited'),'kib',limits.kib||0,'number');
    speed.min=0;speed.max=1048576;speed.step=1;
    const play=check(ui.body,t('Пауза во время игры','Pause while playing'),limits.pausePlaying);
    const stream=check(ui.body,t('Пауза при показе экрана','Pause while sharing your screen'),limits.pauseStreaming);
    button(ui.footer,t('Сохранить','Save'),()=>guarded(ui,async()=>{
      if(!speed.reportValidity())return;
      await request('limits',{kib:Number(speed.value),pausePlaying:play.checked,pauseStreaming:stream.checked});
      ui.dialog.close();await after();
    }),'primary');
  }
  function location(g,move=false){
    const {request,after}=context();
    const label=move?t('Перенести','Move'):g.update?t('Обновить','Update'):t('Установить','Install');
    const ui=modal(host,label+' · '+g.title);
    el(ui.body,'strong','',g.author+' · '+channel(g)+' · '+(move?g.installedVersion:g.version));
    if(g.changes&&!move)el(ui.body,'p','',g.changes);
    const roots=[...data.roots];
    const {select,add}=storagePicker(ui.body,roots,g.rootId,request,estimate);
    if(!move&&(g.own||g.installed)){select.disabled=true;add.hidden=true;}
    const info=el(ui.body,'div','lib-estimate');
    if(!move&&!g.online&&!g.own)el(ui.body,'p','lib-warning',t('Источник не в сети. Загрузка этой версии начнётся, когда появится связь.','Source offline. This version will download when a source connects.'));
    const ok=button(ui.footer,!move&&!g.online&&!g.own?t('Скачать при подключении','Download when online'):label,()=>guarded(ui,async()=>{
      await request(move?'move':'install',{key:g.key,rootId:select.value});
      ui.dialog.close();await after();
    }),'primary');
    let revision=0;
    async function estimate(){
      const n=++revision;ok.disabled=true;info.replaceChildren();ui.error.textContent='';
      if(!select.value)return;
      if(move&&select.value===g.rootId){info.textContent=t('Выберите другую папку.','Choose a different folder.');return;}
      info.textContent=t('Расчёт места…','Checking space…');
      try{
        const result=await request('estimate',{key:g.key,rootId:select.value,move});
        if(n!==revision)return;
        const root=roots.find(r=>r.id===select.value);
        info.replaceChildren();
        for(const [name,size] of [[t('Скачать','Download'),result.download],[t('После установки','Installed size'),g.bytes],[t('Нужно свободно','Free space required'),result.required]]){
          const line=el(info,'div','lib-line');el(line,'span','',name);el(line,'strong','',fileSize(size));
        }
        ok.disabled=Number.isFinite(root.free)&&root.free<result.required||!!ui.busy;
        if(ok.disabled)ui.error.textContent=t('Недостаточно места. Выберите другой диск.','Not enough space. Choose another drive.');
      }catch(e){if(n===revision){info.textContent='';ui.error.textContent=describeError(e);}}
    }
    void estimate();
  }
  function launch(g,together=false){
    const c=context();
    confirmLaunch(host,g,async()=>{
      await c.request('launch',{key:g.key,buildId:g.installedBuildId,version:g.installedVersion});
      await c.after();
      if(together)leave(libraryTogether);
    },'',together);
  }
  function transferControls(parent,g){
    meter(parent,g);
    const state=g.transfer.status;
    if(['paused','failed'].includes(state))button(parent,t('Продолжить','Resume'),guard(()=>call('resume',g)),'primary');
    else if(['waiting','download'].includes(state))button(parent,t('Пауза','Pause'),guard(()=>call('pause',g)));
    if(['waiting','download','paused','failed'].includes(state))
      button(parent,t('Отменить загрузку','Cancel download'),()=>confirm(host,g.title,t('Отменить загрузку этой версии?','Cancel downloading this version?'),t('Отменить загрузку','Cancel download'),()=>call('cancel',g),true),'quiet');
  }
  function mainAction(parent,g){
    if(g.transfer)return transferControls(parent,g);
    if(g.running)return el(parent,'strong','',status(g));
    if(g.update&&!g.revoked)button(parent,t('Обновить','Update'),()=>location(g),'primary');
    if(g.installed){
      button(parent,g.update?t('Играть в текущую','Play current version'):t('Играть','Play'),()=>launch(g),g.update?'lib-start':'primary lib-start');
    }else if(!g.revoked&&!g.update)button(parent,t('Установить','Install'),()=>location(g),'primary');
  }
  function detail(key){
    returnTo={top:host.scrollTop,control:document.activeElement?.dataset.control};selected=key;
    draw();void refresh();host.scrollTop=0;
    const target=onTV()?content.querySelector('.lib-hero button:not(:disabled)'):content.querySelector('h2');
    target?.focus({preventScroll:true});
  }
  function hero(game,more,parent=content){
    const h=el(parent,'section','lib-hero');
    h.dataset.hero=game.key;
    if(parent===content)art(h,game,true);
    const top=el(h,'div','lib-byline');
    el(top,'span','lib-kind',channel(game));
    el(top,'span','',game.author);
    el(top,'span','',game.version);
    el(top,'span','lib-state',status(game));
    el(h,'h2','',game.title).tabIndex=-1;
    const info=[game.genre,game.players&&t('Игроки · ','Players · ')+game.players,game.controls,fileSize(game.bytes)].filter(Boolean);
    el(h,'div','lib-facts',info.join('   /   '));
    if(game.description)el(h,'p','',game.description);
    const line=el(h,'div','lib-line');mainAction(line,game);
    if(game.trailer&&(game.online||game.own))button(line,t('Трейлер','Trailer'),()=>viewer(context(),game,game.art.length),'lib-start','trailer:'+game.key);
    if(more)button(line,t('Подробнее','Details'),()=>detail(game.key),'','hero:'+game.key);
    button(line,game.favorite?'★':'☆',guard(()=>call('favorite',game)),'lib-star','favorite:'+game.key).ariaLabel=game.favorite?t('Убрать из избранного','Remove from favorites'):t('В избранное','Add to favorites');
  }
  function showcase(items,position){
    const shelf=el(content,'section','lib-showcase');
    const strip=el(shelf,'div','lib-picker');
    strip.ariaLabel=t('Выбор игры','Choose a game');
    strip.setAttribute('role','group');
    const stage=el(shelf,'div','lib-spotlight');
    const featured=items.find(g=>g.key===tvPicks.get(tab))||items.find(g=>g.key===desktopPick)||
      items.find(g=>g.installed&&g.lastPlayed)||items[0];
    const tiles=[];
    function display(game,tile){
      if(stage.dataset.gameKey===game.key)return;
      tvPicks.set(tab,game.key);
      stage.dataset.gameKey=game.key;
      stage.replaceChildren();
      hero(game,true,stage);
      for(const b of tiles)b.setAttribute('aria-current',String(tile===b));
      const src=game.art?.[1]||game.art?.[0]||'';
      const current=backdrop.dataset.custom==='true'?backdrop.lastElementChild?.querySelector('img')?.getAttribute('src'):'';
      if(backdrop.dataset.gameKey!==game.key||current!==src){
        const changed=backdrop.dataset.gameKey!==game.key;
        backdrop.dataset.gameKey=game.key;backdrop.dataset.custom=String(!!src);
        while(backdrop.childElementCount>1)backdrop.firstElementChild.remove();
        art(backdrop,game,true);
        const layer=backdrop.lastElementChild;
        layer.classList.toggle('lib-arrive',changed);
        const old=layer.previousElementSibling;
        if(old){
          const remove=()=>old.remove();
          layer.addEventListener('animationend',remove,{once:true});
          setTimeout(remove,550);
        }
      }
      if(game.online&&Math.min(2,game.artCount)>game.art.length)queueArt();
    }
    for(const game of items){
      const tile=button(strip,'',()=>detail(game.key),'lib-pick','pick:'+game.key);
      tiles.push(tile);tile.dataset.game=game.key;
      tile.title=tile.ariaLabel=game.title+' · '+status(game);
      art(tile,game);
      el(tile,'strong','',game.title);
      if(game.update||game.favorite||game.transfer)el(tile,'span','lib-pick-mark',game.transfer?'↓':game.update?'↑':'★');
      tile.onfocus=()=>display(game,tile);
      tile.onpointermove=event=>{
        if(event.pointerType!=='mouse'||!(event.movementX||event.movementY)||host.querySelector('dialog[open]')||
            document.activeElement.matches('input,textarea,select')||tile===document.activeElement)return;
        tile.focus({preventScroll:true});
      };
    }
    const chosen=tiles[items.indexOf(featured)];
    display(featured,chosen);
    const centered=Math.max(0,chosen.offsetLeft-strip.offsetLeft-strip.clientWidth/2+chosen.offsetWidth/2);
    strip.scrollLeft=position?.key===featured.key&&position.width===strip.clientWidth?position.left:centered;
    strip.onscroll=queueArt;
    strip.addEventListener('wheel',e=>{
      if(e.ctrlKey||e.shiftKey||e.deltaX||!e.deltaY||strip.scrollWidth<=strip.clientWidth)return;
      const before=strip.scrollLeft;
      strip.scrollLeft+=e.deltaY*(e.deltaMode===1?32:e.deltaMode===2?strip.clientWidth:1);
      if(strip.scrollLeft!==before)e.preventDefault();
    },{passive:false});
    focusGame=()=>strip.querySelector('[aria-current=true]')?.focus({preventScroll:true});
  }
  function details(g){
    button(content,t('← К библиотеке','← Back to library'),back,'quiet');
    hero(g,false);
    const line=el(content,'div','lib-line lib-manage');
    const action=(op,label,fn=guard(()=>call(op,g)),style='')=>button(line,label,fn,style,op);
    if(g.installed){
      if(libraryTogether&&!g.transfer)action('together',t('Играть вместе','Play together'),()=>g.running?leave(libraryTogether):launch(g,true));
      action('reveal',t('Открыть папку','Open folder'));
      if(!g.running&&!g.transfer){
        action('verify',t('Проверить файлы','Verify files'),guard(async()=>{
          const result=await call('verify',g);
          if(result.valid)toast(t('Файлы игры проверены','Game files verified'));
          else confirm(host,g.title,t('Некоторые файлы изменены или отсутствуют. Восстановить сборку?','Some files are missing or changed. Repair the build?'),t('Восстановить','Repair'),()=>call('repair',g));
        }));
        if(!g.revoked)action('repair',t('Восстановить','Repair'),()=>confirm(host,g.title,t('Проверить и восстановить файлы сборки?','Check and restore build files?'),t('Восстановить','Repair'),()=>call('repair',g)));
        action('move',t('Перенести','Move'),()=>location(g,true));
        if(g.rollback)action('rollback',t('Вернуть предыдущую версию','Restore previous version'),()=>confirm(host,g.title,t('Переключиться на предыдущую установленную версию?','Switch back to the previous installed version?'),t('Вернуть','Restore'),()=>call('rollback',g)));
        action('remove',t('Удалить игру','Uninstall'),()=>confirm(host,g.title,t('Удалить установленные файлы игры с этого устройства?','Remove installed game files from this device?'),t('Удалить игру','Uninstall'),()=>call('remove',g),true),'danger');
      }
    }
    if(g.own){
      if(!g.running&&!g.transfer)action('publish',t('Новая версия','New version'),()=>publish(g));
      if(!g.revoked)action('revoke',t('Отозвать доступ','Revoke access'),()=>confirm(host,g.title,t('Получатели не смогут скачивать эту публикацию. Установленные копии останутся у них.','Recipients will lose download access. Existing copies stay on their devices.'),t('Отозвать доступ','Revoke access'),()=>call('revoke',g),true),'danger');
    }else{
      if(g.installed&&!g.revoked&&!g.transfer)action('share',g.sharing?t('Остановить раздачу','Stop sharing'):t('Помочь с раздачей','Help distribute'),g.sharing?undefined:()=>confirm(host,g.title,
        t('Допущенные участники смогут получать проверенные части игры с этого устройства. Автор должен быть в сети для проверки доступа. При прямой передаче участники могут видеть сетевые адреса друг друга.','Authorized players can request verified parts of the game from this device. The publisher must be online to authorize downloads. A direct connection can reveal network addresses to peers.'),t('Разрешить раздачу','Allow sharing'),()=>call('share',g)));
      if(data.friends.some(p=>p.id===g.publisher)){
        action('chat',t('Написать автору','Message publisher'),()=>leave(()=>openChat(g.publisher)));
        action('feedback',t('Сообщить об ошибке','Report an issue'),()=>leave(()=>{
          openChat(g.publisher);
          const input=$('dmInput');
          if(input&&!input.value){
            input.value=g.title+' · '+(g.installedVersion||g.version)+'\n'+t('Шаги для повторения','Steps to reproduce')+'\n';
            input.dispatchEvent(new Event('input',{bubbles:true}));
          }
          input?.focus();
        }));
      }
    }
    gameGallery(content,context(),g);
    const meta=el(content,'div','lib-specs');
    for(const [label,value] of [
      [t('Автор','Publisher'),g.author],[t('Размер','Size'),fileSize(g.bytes)],
      [t('Установлена','Installed'),g.installedVersion],[t('Версия','Version'),g.version],
      [t('Жанр','Genre'),g.genre],[t('Игроки','Players'),g.players],[t('Управление','Controls'),g.controls],
      [t('Доступ до','Available through'),g.until?when(g.until):null],[t('Последний запуск','Last played'),g.lastPlayed?when(g.lastPlayed):null]
    ]){
      if(!value)continue;
      const item=el(meta,'div');el(item,'small','',label);el(item,'strong','',value);
    }
    for(const [label,value] of [[t('Об игре','About'),g.description],[t('Что изменилось','Release notes'),g.changes],[t('Системные требования','System requirements'),g.requirements]]){
      if(!value)continue;
      el(content,'h3','',label);el(content,'p','lib-text',value);
    }
    if(g.own)button(content,t('Доступ к игре','Game access'),()=>access(g),'quiet','access');
    if(!g.revoked)button(content,t('Скопировать приглашение','Copy invitation'),guard(async()=>{
      await api.copyText('link-game://'+g.key+'/'+(g.own?g.buildId:g.installedBuildId||g.buildId));
      toast(t('Ссылка скопирована. Доступ подтверждает автор.','Link copied. The publisher controls access.'));
    }),'quiet');
    if(g.installed){
      const team=el(content,'div','lib-line');
      button(team,t('Игровая LAN','Game LAN'),()=>leave(openGame),'quiet');
      button(team,t('Комната','Room'),()=>leave(openRoom),'quiet');
      if(g.installedBuildId)el(team,'small','',t('Сборка ','Build ')+g.installedBuildId.slice(0,8));
    }
  }
  function access(g){
    const ui=modal(host,t('Доступ к игре','Game access'));
    el(ui.body,'p','',t('Изменения применятся к этой версии. Уже полученные копии сохранятся.','Changes apply to this edition. Players keep copies they already received.'));
    const selected={};
    for(const key of ['friends','groups']){
      el(ui.body,'h3','',key==='friends'?t('Друзья','Friends'):t('Группы','Groups'));
      selected[key]=data[key].map(person=>check(ui.body,person.name,g[key]?.includes(person.id),person.id));
    }
    const until=field(ui.body,t('До даты включительно','Available through'),'until','','date');
    if(g.until){const d=new Date(g.until);until.value=new Date(g.until-d.getTimezoneOffset()*60000).toISOString().slice(0,10);}
    const ids=k=>selected[k].filter(c=>c.checked).map(c=>c.value);
    button(ui.footer,t('Сохранить','Save'),()=>guarded(ui,async()=>{
      await call('audience',g,{friends:ids('friends'),groups:ids('groups'),until:until.value?new Date(until.value+'T23:59:59').getTime():0});
      ui.dialog.close();
    }),'primary');
  }
  async function invitation({key,buildId}){
    await refresh(true);
    if(!active||!data)return;
    const g=data.games.find(item=>item.key===key&&!item.revoked);
    if(g){
      detail(key);
      if((g.installedBuildId||g.buildId)!==buildId)toast(t('Приглашение для другой сборки. Сравните версии перед матчем.','Invitation for a different build. Compare versions before playing.'));
      return;
    }
    const id=key.split('/')[0],friend=data.friends.find(f=>f.id===id);
    if(!friend){toast(t('Доступ не подтверждён. Свяжитесь с автором.','Access is unconfirmed. Contact the publisher.'));return;}
    confirm(host,t('Запросить доступ?','Request access?'),friend.name+' · '+t('Откроется черновик сообщения. Отправьте его самостоятельно.','Review and send the draft yourself.'),
      t('Открыть чат','Open chat'),()=>leave(()=>{
        openChat(id);const input=$('dmInput');
        if(input&&!input.value){
          input.value='link-game-request://'+key+'/'+buildId;
          input.dispatchEvent(new Event('input',{bubbles:true}));
        }
        input?.focus();
      }));
  }
  function section(label,items){
    if(!items.length)return;
    el(content,'h3','',label+' · '+items.length);
    const grid=el(content,'div','lib-grid'+(list||tab==='downloads'?' lib-list':''));
    for(const g of items){
      const card=el(grid,'article','lib-tile');
      const b=button(card,'',()=>detail(g.key),'lib-cover',g.key);b.dataset.game=g.key;
      art(b,g);
      const info=el(b,'span','lib-tile-meta');
      el(info,'strong','',(g.favorite?'★  ':'')+g.title);
      el(info,'small','',[g.author,g.version,channel(g)].filter(Boolean).join(' · '));
      el(info,'small',g.update?'lib-update':'',status(g)+(g.sharing?' · '+t('Раздача','Sharing'):''));
      const actions=el(card,'div','lib-line');
      if(tab==='downloads'||g.transfer)mainAction(actions,g);
      else if(g.update&&!g.running&&!g.revoked)button(actions,t('Обновить','Update'),()=>location(g),'primary','update:'+g.key);
      else if(g.installed&&!g.revoked&&!g.running){
        const start=button(actions,t('Играть','Play'),()=>launch(g),'lib-start','play:'+g.key);
        start.ariaLabel=t('Играть','Play')+' · '+g.title;
      }
    }
  }
  function empty(none){
    const splash=el(content,'div','lib-hero');
    art(splash,{title:'CRAFTCODE LINK'},true);
    el(splash,'small','',groupId?t('Игры группы','Group games'):'CRAFTCODE LINK');
    el(splash,'h2','',none?t('Игры для своих','Games for friends'):t('Здесь пока пусто','Nothing here yet'));
    el(splash,'p','',none?t('Приглашения от друзей появятся здесь. Есть своя игра? Соберите тестеров и поделитесь готовой сборкой.','Invitations from friends appear here. Have your own game? Invite players and share a build.'):t('Измените запрос или выберите другой раздел.','Change your search or choose a different section.'));
    const actions=el(splash,'div','lib-line');
    if(none)button(actions,t('Создать игру','Create game'),()=>publish(),'primary');
    else button(actions,t('Сбросить фильтры','Reset filters'),()=>{tab='home';groupId=null;query.value='';draw();},'primary');
  }
  function draw(restore=true){
    const focused=restore&&host.contains(document.activeElement)?document.activeElement?.dataset.control:null;
    const top=host.scrollTop,enabled=!!data?.active&&!!profile;
    const g=data?.games.find(g=>g.key===selected);
    if(!g)selected=null;
    const strip=restore&&content.querySelector('.lib-picker');
    const position=strip&&{key:strip.querySelector('[aria-current=true]')?.dataset.game,left:strip.scrollLeft,width:strip.clientWidth};
    focusGame=null;
    host.classList.remove('lib-browsing');
    compact.textContent=list?t('Обложки','Covers'):t('Список','List');
    tabs.hidden=filters.hidden=!enabled||!!selected;
    create.hidden=!enabled;search.hidden=!enabled||!!selected;
    groupLine.hidden=!groupId||!enabled;
    groupLine.replaceChildren();tabs.replaceChildren();content.replaceChildren();
    if(!enabled){
      backdrop.replaceChildren();delete backdrop.dataset.gameKey;
      el(content,'p','lib-text',!profile?t('Войдите в профиль LINK, чтобы открыть библиотеку.','Sign in to a LINK profile to open your library.'):data?t('Библиотека недоступна для этого профиля.','The library is unavailable for this profile.'):t('Открываем библиотеку…','Opening library…'));
      return;
    }
    if(groupId){
      button(groupLine,'← '+(data.groups.find(group=>group.id===groupId)?.name||t('Группа','Group')),()=>leave(()=>openGroup(groupId)),'quiet');
      button(groupLine,t('Все игры','All games'),()=>{groupId=null;draw();});
    }
    if(g)details(g);
    else{
      const games=data.games.filter(item=>(!groupId||item.groups?.includes(groupId))&&(!item.revoked||item.installed||item.own));
      for(const [id,label,match] of routes){
        const count=games.filter(match).length;
        const b=button(tabs,label+(count&&['updates','downloads'].includes(id)?'  '+count:''),()=>{tab=id;draw(!onTV());queueArt();if(onTV())focusGame?.();},'quiet',id);
        b.setAttribute('aria-pressed',String(tab===id));
      }
      const [,label,match]=routes.find(([id])=>id===tab);
      const q=query.value.trim().toLowerCase();
      const items=games.filter(match).filter(g=>[g.title,g.author,g.genre].some(s=>s?.toLowerCase().includes(q)))
        .sort((a,b)=>sort.value==='size'?b.bytes-a.bytes:sort.value==='name'?a.title.localeCompare(b.title):(b.lastPlayed||0)-(a.lastPlayed||0));
      if(!items.length)empty(!games.length);
      else if(onTV()&&tab!=='downloads'){
        host.classList.add('lib-browsing');
        showcase(items,position);
      }else if(tab==='home'&&!q&&sort.value==='recent'){
        const featured=items.find(g=>g.key===desktopPick)||items.find(g=>g.installed&&g.lastPlayed)||items.find(g=>g.update)||items[0];
        hero(featured,true);
        if(items.length>1){
          const pos=items.indexOf(featured);
          const pager=el(content.querySelector('.lib-hero'),'div','lib-pager');
          for(const direction of [-1,1]){
            if(direction===1)el(pager,'span','',(pos+1)+' / '+items.length);
            const name=direction===1?t('Следующая игра','Next game'):t('Предыдущая игра','Previous game');
            const change=button(pager,direction===1?'›':'‹',()=>{
              desktopPick=items[(pos+direction+items.length)%items.length].key;
              draw();queueArt();
            },'','page:'+direction);
            change.title=change.ariaLabel=name;
          }
        }
        const rest=items.filter(g=>g!==featured);
        section(t('Моя коллекция','My collection'),rest.sort((a,b)=>Number(!!b.update)-Number(!!a.update)));

      }else section(label,items);
    }
    if(!focusGame){backdrop.replaceChildren();delete backdrop.dataset.gameKey;}
    if(focused&&!host.querySelector('dialog[open]'))[...host.querySelectorAll('button')].find(b=>b.dataset.control===focused)?.focus({preventScroll:true});
    host.scrollTop=top;
  }
  async function refresh(force=false){
    if(!active||!profile||!api.library)return;
    const serial=++pending,identity=profile;
    let loadingArt=false;
    try{
      const visible=[...content.querySelectorAll('[data-game]')].filter(el=>{
        const box=el.getBoundingClientRect();return box.bottom>=-200&&box.top<=innerHeight+200&&box.right>=-200&&box.left<=innerWidth+200;
      }).map(el=>el.dataset.game);
      const hero=content.querySelector('[data-hero]')?.dataset.hero;
      const next=await api.library({op:'list',visible,selected,hero});
      if(serial!==pending||!active||identity!==profile||next.me!==identity)return;
      error.replaceChildren();data=next;
      const shown=new Set(visible.slice(0,32));
      loadingArt=next.games.some(g=>{
        const count=selected===g.key?10:hero===g.key?2:shown.has(g.key)?1:0;
        return g.online&&g.art?.length<Math.min(count,g.artCount);
      });
      const summary=next.games.map(({art,...g})=>({...g,imageCount:art?.length}));
      const key=JSON.stringify([next.active,summary,next.groups,next.friends]);
      const count=next.games.filter(g=>g.update&&!g.revoked).length;
      badge.hidden=!count;badge.textContent=count||'';
      if(force||last!==key){last=key;draw();if(!hero&&!visible.length&&next.games.some(g=>g.artCount))loadingArt=true;}
    }catch(e){
      if(serial!==pending||!active||identity!==profile)return;
      error.textContent=describeError(e);button(error,t('Повторить попытку','Try again'),()=>refresh(true));
    }finally{
      if(serial===pending&&active){clearTimeout(timer);timer=setTimeout(()=>refresh(),loadingArt?500:data?.games.some(g=>g.transfer)?900:4000);}
    }
  }
  function sync(shown,identity,inCall){
    room.hidden=!inCall;
    if(shown===active&&profile===identity)return;
    const changed=profile!==identity;
    active=shown;host.hidden=!shown;profile=identity;++epoch;++pending;clearTimeout(timer);
    if(!shown||changed){
      clearTimeout(artTimer);backdrop.replaceChildren();delete backdrop.dataset.gameKey;host.classList.remove('lib-browsing');
      if(document.fullscreenElement===host)document.exitFullscreen().catch(()=>{});
      for(const d of host.querySelectorAll('dialog[open]'))d.close();
      error.replaceChildren();message.replaceChildren();last='';data=null;content.replaceChildren();
    }
    if(changed){
      tvPicks.clear();desktopPick=focusGame=null;
      selected=groupId=returnTo=null;query.value='';tab='home';badge.hidden=true;
    }
    if(shown){draw();void refresh(true);}
  }
  return {sync,invitation,forGroup(id){groupId=id;tab='home';selected=null;query.value='';if(active)draw();}};
}
