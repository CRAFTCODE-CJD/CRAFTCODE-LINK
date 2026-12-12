import {t,el,button,field,check,modal,guarded,confirm,storagePicker,art,channel} from './library-ui.mjs';
import {fileSize,transferMeter} from './transfer-progress.mjs';

export function publisher({host,data,request,after,groupId},prior){
  const updating=!!prior;
  const ui=modal(host,updating?t('Новая версия','New version'):t('Создать игру','Create game'));
  ui.dialog.classList.add('lib-publisher');
  let build,step=0,images=[...(prior?.art||[])],submitted=false;
  const steps=[t('Карточка','Game page'),t('Сборка','Build'),t('Доступ','Access'),t('Проверка','Review')];
  const track=el(ui.body,'div','lib-steps'),pages=steps.map(()=>el(ui.body,'section','lib-editor'));
  const [info,files,audience,review]=pages;
  async function prepare(op,args){
    const operation=crypto.randomUUID();
    const progress=el(ui.body,'div','lib-editor');
    const label=op==='import'?t('Проверка и копирование','Checking and copying'):t('Подготовка публикации','Preparing publication');
    const title=el(progress,'strong','',label);
    const meter=el(progress,'div');
    let timer,stopped=false;
    const poll=async()=>{
      try{
        const value=await request('build-progress',{operation});
        if(value?.total&&!stopped)transferMeter(meter,value.done,value.total,value.rate,label);
      }catch{/* The original request reports any error. */}
      if(!stopped)timer=setTimeout(poll,500);
    };
    timer=setTimeout(poll,500);
    if(op==='import'){
      const cancel=button(progress,t('Отменить импорт','Cancel import'),async()=>{
        cancel.disabled=true;title.textContent=t('Отмена…','Cancelling…');
        try{await request('cancel-import',{operation});}catch{cancel.disabled=false;}
      });
    }
    progress.scrollIntoView({block:'nearest'});
    try{return await request(op,{...args,operation});}
    finally{stopped=true;clearTimeout(timer);progress.remove();}
  }
  const props={};
  const add=(parent,key,label,limit=100,multi=false,initial=prior?.[key]||'')=>{
    props[key]=field(parent,label,key,initial,multi?'textarea':'text',limit);
    return props[key];
  };
  const top=el(info,'div','lib-pair');
  const name=add(top,'title',t('Название игры','Game title'));
  const version=add(top,'version',t('Версия','Version'),64,false,'');
  version.placeholder=prior?.version||'1.0.0';name.required=version.required=true;
  const row=el(info,'div','lib-pair');
  add(row,'genre',t('Жанр','Genre'));add(row,'players',t('Число игроков','Players'));
  add(info,'description',t('Описание','Description'),3000,true);
  add(info,'controls',t('Управление','Controls'));
  add(info,'requirements',t('Системные требования','System requirements'),1024,true);
  add(info,'changes',t('Что изменилось','Release notes'),3000,true,'');
  const gallery=el(info,'div','lib-gallery');
  const addImage=button(info,t('Добавить изображение','Add image'),()=>guarded(ui,async()=>{
    const src=await request('art');if(src&&!images.includes(src)){images.push(src);paintArt();}
  }));
  function paintArt(){
    gallery.replaceChildren();addImage.hidden=images.length>=10;
    images.forEach((src,i)=>{
      const item=el(gallery,'div','lib-shot'),image=el(item,'img');
      image.src=src;image.alt=i===0?t('Обложка','Cover'):i===1?t('Фон','Background'):t('Скриншот','Screenshot')+' '+(i-1);
      const line=el(item,'div','lib-line');
      el(line,'small','',image.alt);
      const remove=button(line,'×',()=>{images.splice(i,1);paintArt();},'lib-close');
      remove.ariaLabel=t('Убрать','Remove')+' · '+image.alt;
    });
  }
  paintArt();
  el(info,'small','',t('Первое изображение — обложка, второе — фон. Ещё восемь можно использовать как скриншоты.','The first image is the cover and the second is the background. Add up to eight screenshots.'));
  el(files,'p','',t('Выберите отдельную папку готовой игры или ZIP. Проверьте, что туда не попали исходники, ключи, настройки профиля и сохранения.','Choose a standalone game folder or ZIP. Check for source files, secrets, personal settings and saved games.'));
  const roots=storagePicker(files,[...data.roots],prior?.rootId,request);
  if(updating){roots.add.hidden=true;roots.select.disabled=true;}
  const imports=el(files,'div','lib-line'),contents=el(files,'div','lib-editor');
  let executable;
  function choose(folder){
    if(!roots.select.value){ui.error.textContent=t('Выберите папку библиотеки.','Choose a library folder.');return;}
    guarded(ui,async()=>{
      const result=await prepare('import',{folder,rootId:roots.select.value});
      if(!result)return;
      if(!ui.dialog.open){await request('discard',{draft:result.draft});return;}
      if(build)await request('discard',{draft:build.draft});
      build=result;contents.replaceChildren();
      el(contents,'strong','',build.files.length+' '+t('файлов','files')+' · '+fileSize(build.bytes));
      executable=field(contents,t('Файл запуска','Launch file'),'entry','','select');
      for(const path of build.executables)executable.add(new Option(path,path));
      if(!build.executables.length)el(contents,'p','lib-error',t('Не найден исполняемый файл Windows.','No Windows executable found.'));
      if(build.warnings?.length)el(contents,'p','lib-warning',build.warnings.join('\n'));
      const details=el(contents,'details');el(details,'summary','',t('Все файлы сборки','All build files'));
      const listing=el(details,'pre','lib-files');
      details.ontoggle=()=>{
        if(details.open&&!listing.textContent)listing.textContent=build.files.map(f=>f.path+' · '+fileSize(f.size)).join('\n');
      };
      button(contents,t('Проверить запуск','Test launch'),()=>{
        const entry=executable.value;if(!entry)return;
        confirm(host,t('Запустить тестовую копию?','Launch test copy?'),entry+'\n'+t('Программа получит права вашей учётной записи Windows.','This program will run with your Windows account permissions.'),
          t('Запустить','Launch'),()=>request('test',{draft:build.draft,entry}));
      });
    })?.finally(()=>{if(build){roots.select.disabled=true;roots.add.disabled=true;}});
  }
  button(imports,t('Выбрать папку игры','Choose game folder'),()=>choose(true));
  button(imports,t('Выбрать ZIP','Choose ZIP'),()=>choose(false));
  const options=el(audience,'div','lib-pair');
  const type=field(options,t('Канал','Channel'),'channel','','select');
  for(const key of ['playtest','release'])type.add(new Option(channel({channel:key}),key));
  type.value=prior?.channel||'playtest';type.disabled=updating;
  const until=field(options,t('До даты включительно','Available through'),'until','','date');
  const expiry=()=>until.value?new Date(until.value+'T23:59:59').getTime():0;
  if(prior?.until){
    const date=new Date(prior.until);until.value=new Date(date-date.getTimezoneOffset()*60000).toISOString().slice(0,10);
  }
  const access={};
  for(const [key,label] of [['friends',t('Друзья','Friends')],['groups',t('Группы','Groups')]]){
    const row=el(audience,'div','lib-line');el(row,'strong','',label);
    const list=el(audience,'div','lib-people');
    access[key]=data[key].map(person=>check(list,person.name,prior?.[key]?.includes(person.id)||(!prior&&key==='groups'&&person.id===groupId),person.id));
    if(!access[key].length)el(list,'small','',t('Пока нет','None yet'));
    else{
      if(key==='friends')button(row,t('Все текущие друзья','All current friends'),()=>access[key].forEach(box=>box.checked=true),'quiet');
      button(row,t('Снять выбор','Clear selection'),()=>access[key].forEach(box=>box.checked=false),'quiet');
    }
  }
  el(audience,'p','',t('Новые друзья не добавятся автоматически. После отзыва доступа полученные копии останутся у игроков.','New friends are not added automatically. Revoking access does not remove existing copies.'));
  const selected=key=>access[key].filter(b=>b.checked).map(b=>b.value);
  const card=()=>({...Object.fromEntries(Object.entries(props).map(([k,v])=>[k,v.value.trim()])),art:images});
  let consent;
  function preview(){
    review.replaceChildren();
    const hero=el(review,'div','lib-hero');art(hero,card(),true);
    el(hero,'small','',channel({channel:type.value})+' · '+version.value);
    el(hero,'h2','',name.value);el(hero,'p','',props.description.value);
    el(review,'strong','',executable.value+' · '+fileSize(build.bytes));
    el(review,'p','',t('Друзей','Friends')+' · '+selected('friends').length+'     '+t('Групп','Groups')+' · '+selected('groups').length);
    for(const key of ['friends','groups'])el(review,'small','',data[key].filter(p=>selected(key).includes(p.id)).map(p=>p.name).join(', '));
    el(review,'p','',t('Получатели увидят карточку. Для загрузки оставьте LINK в сети.','Recipients will see the game page. Keep LINK online so they can download the files.'));
    consent=check(review,t('Я проверил состав сборки и разрешаю доступ выбранным участникам.','I checked the build contents and allow access to the selected audience.'));
  }
  function change(index){
    step=index;track.replaceChildren();ui.error.textContent='';
    pages.forEach((page,i)=>{
      page.hidden=step!==i;
      const item=el(track,'span',step===i?'current':'',(i+1)+' · '+steps[i]);
      if(step===i)item.setAttribute('aria-current','step');
    });
    if(step===3)preview();
    back.textContent=step?t('Назад','Back'):t('Отмена','Cancel');
    next.textContent=step===3?t('Опубликовать','Publish'):t('Далее','Next');
    ui.body.scrollTop=0;pages[index].querySelector('input:not(:disabled),button:not(:disabled),select:not(:disabled)')?.focus({preventScroll:true});
  }
  const back=button(ui.footer,'',()=>step?change(step-1):ui.dialog.close(),'','back');
  const next=button(ui.footer,'',()=>{
    if(!step&&(!name.value.trim()||!version.value.trim()))ui.error.textContent=t('Укажите название и версию.','Enter the game title and version.');
    else if(step===1&&!executable?.value)ui.error.textContent=t('Добавьте сборку и выберите файл запуска.','Add a build and select its launch file.');
    else if(step===2&&!selected('friends').length&&!selected('groups').length)ui.error.textContent=t('Выберите друзей или группы.','Choose friends or groups.');
    else if(step===2&&until.value&&!(expiry()>Date.now()))ui.error.textContent=t('Укажите действующий срок доступа.','Select a valid expiration date.');
    else if(step<3)change(step+1);
    else if(!consent.checked)ui.error.textContent=t('Подтвердите состав сборки и доступ.','Confirm the build contents and access.');
    else guarded(ui,async()=>{
      const key=await prepare('publish',{...(prior?{key:prior.key}:{}),draft:build.draft,entry:executable.value,
        card:card(),channel:type.value,friends:selected('friends'),groups:selected('groups'),until:expiry()});
      submitted=true;ui.dialog.close();await after(key);
    });
  },'primary','next');
  ui.dialog.addEventListener('close',()=>{if(!submitted&&build)request('discard',{draft:build.draft}).catch(()=>{});},{once:true});
  change(0);
}
