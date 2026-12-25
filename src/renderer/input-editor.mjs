import {actions,defaults} from './input-profiles.mjs';
import {controlLabels} from './input-diagrams.mjs';
export const keyNames=t=>[t('Влево','Left'),t('Вверх','Up'),t('Вправо','Right'),t('Вниз','Down'),t('Пробел','Space'),'Enter','Home','End'];

export function inputEditor($,t,profiles){
  const dialog=$('inputLab'),stage=$('inputDrawing'),panel=$('inputEditor'),toggle=$('inputCustomize');
  const games=$('inputProfile'),from=$('inputFrom'),to=$('inputTo'),mode=$('inputMode'),name=$('inputName');
  const note=$('inputSaved'),remove=$('inputRemove'),add=$('inputAdd'),naming=$('inputNaming');
  const mini=$('inputMini'),reset=$('inputReset');
  let type='xbox',raw=false,expanded=false,keys=false;
  const txt=(id,ru,en)=>$(id).textContent=t(ru,en);
  txt('inputProfileLabel','Профиль игры','Game profile');
  txt('inputModeLabel','Управление','Controls');
  txt('inputFromLabel','Кнопка','Button');
  txt('inputToLabel','Действие','Action');
  txt('inputMiniLabel','Показывать мой геймпад поверх игры','Show my controller over the game');
  txt('inputSave','Создать','Create');
  name.placeholder=t('Название игры','Game name');name.ariaLabel=name.placeholder;
  name.spellcheck=false;
  mode.replaceChildren(new Option(t('Геймпад → клавиши','Controller → keys'),'keys'),
    new Option(t('Геймпад → системный геймпад','Controller → system controller'),'pad'));
  const axes=['left','right'].map((key,i)=>{
    const row=document.createElement('label'),legend=document.createElement('span'),range=document.createElement('input');
    const track=document.createElement('span'),dot=document.createElement('i'),area=document.createElement('i');
    row.className='zone-row';track.className='zone-track';area.className='zone-area';
    range.type='range';range.min='0';range.max='35';range.step='1';range.id='inputZone'+i;
    const label=i?t('Правый · мёртвая зона','Right dead zone'):t('Левый · мёртвая зона','Left dead zone');
    range.ariaLabel=label;
    track.append(area,dot);row.append(track,legend,range);$('inputZones').append(row);
    function draw(){
      range.value=String(Math.round(profiles.value[key]*100));
      legend.textContent=label+' · '+range.value+'%';
      area.style.width=range.value+'%';range.setAttribute('aria-valuetext',range.value+'%');
    }
    range.oninput=()=>{saved(profiles.change({[key]:Number(range.value)/100}));draw();};
    return {draw,update(p){
      const x=p?.axes[i*2]||0,y=p?.axes[i*2+1]||0;
      const pos='translate('+Math.round(x*20)+'px,'+Math.round(y*20)+'px)';
      if(dot.style.transform!==pos)dot.style.transform=pos;
      track.classList.toggle('outside',Math.hypot(x,y)>profiles.value[key]);
    }};
  });
  function saved(ok){
    note.textContent=ok?t('Сохранено','Saved'):t('Только до выхода','This session only');
  }
  function labels(){
    return raw?Array.from({length:4},(_,i)=>'#'+(i+1)):controlLabels(type).slice(0,16);
  }
  function actionList(){
    const i=Number(from.value),native=mode.value==='pad';
    const available=native?labels().map((label,index)=>[index,label]).filter(([j])=>[6,7].includes(i)===[6,7].includes(j)):
      keyNames(t).map((label,index)=>[actions[index],label]);
    to.replaceChildren(new Option(t('Отключено','Off'),native?'-1':'0'),...available.map(([value,title])=>new Option(title,String(value))));
    to.value=String(profiles.value[native?'buttons':'bindings'][i]);
    stage.querySelectorAll('[data-button]').forEach(n=>n.classList.toggle('editing',expanded&&n.dataset.button===from.value));
  }
  function render(){
    const p=profiles.value,old=from.value;
    games.replaceChildren(...profiles.names.map((n,i)=>new Option(n||t('По умолчанию','Default'),String(i))));
    games.value=String(profiles.index);remove.disabled=!profiles.index;mini.checked=p.mini;
    mode.options[1].disabled=raw;
    if(raw)mode.value='keys';
    from.replaceChildren(...labels().map((n,i)=>new Option(n,String(i))));
    if(old&&Number(old)<from.options.length)from.value=old;
    actionList();axes.forEach(a=>a.draw());
  }
  function normal(){
    naming.hidden=true;name.value='';name.setCustomValidity('');
    add.textContent=t('+ Профиль','+ Profile');
    remove.textContent=t('Удалить','Delete');remove.dataset.confirm='';
    reset.textContent=t('Сбросить','Reset');reset.dataset.confirm='';
    note.textContent='';
  }
  add.onclick=()=>{
    if(!naming.hidden){normal();return;}
    normal();naming.hidden=false;add.textContent=t('Отмена','Cancel');name.focus();
  };
  name.oninput=()=>name.setCustomValidity('');
  $('inputSave').onclick=()=>{
    const ok=profiles.add(name.value);
    if(ok===null){name.setCustomValidity(t('Введите новое название. Можно создать до 32 профилей.','Choose a different name. Up to 32 profiles are available.'));name.reportValidity();return;}
    normal();render();saved(ok);games.focus();
  };
  for(const button of [remove,reset])button.onclick=()=>{
    if(!button.dataset.confirm){normal();button.dataset.confirm='yes';button.textContent=button===remove?t('Удалить профиль?','Delete profile?'):t('Сбросить профиль?','Reset profile?');return;}
    const ok=button===remove?profiles.remove():profiles.change(defaults());
    normal();render();saved(ok);games.focus();
  };
  panel.addEventListener('focusout',e=>{
    if(e.target.dataset.confirm)normal();
  });
  games.onchange=()=>{normal();saved(profiles.select(Number(games.value)));render();};
  mini.onchange=()=>saved(profiles.change({mini:mini.checked}));
  from.onchange=mode.onchange=actionList;
  to.onchange=()=>{
    const key=mode.value==='pad'?'buttons':'bindings';
    const copy=profiles.value[key].slice();copy[Number(from.value)]=Number(to.value);
    saved(profiles.change({[key]:copy}));
  };
  function reveal(visible){
    expanded=!!visible&&!keys;panel.hidden=!expanded;dialog.classList.toggle('configuring',expanded);
    toggle.setAttribute('aria-expanded',String(expanded));
    toggle.textContent=expanded?t('Готово','Done'):t('Настроить','Customize');
    normal();if(!keys)render();
  }
  toggle.onclick=()=>reveal(!expanded);
  function edit(index){
    if(!Number.isInteger(index)||index<0||index>=(raw?4:16)||keys)return;
    if(!expanded)reveal(true);
    from.value=String(index);actionList();to.focus();
  }
  stage.addEventListener('click',e=>{
    const target=e.target.closest('[data-button],[data-callout]');
    if(target)edit(Number(target.dataset.button??target.dataset.callout));
  });
  const actionTitles=keyNames(t);
  const none=t('Назначить','Assign');
  let previous,legend;
  function read(){
    const profile=profiles.value,native=mode.value==='pad';
    const signature=type+native+raw;
    if(previous!==profile||legend?.signature!==signature){
      const ids=native?profile.buttons:profile.bindings;
      const names=labels();
      const bound=ids.map(value=>native?value>=0:value>0);
      legend={signature,bound,labels:ids.map((value,i)=>bound[i]?(native?names[value]:actionTitles[actions.indexOf(value)]):none)};
      previous=profile;
    }
    legend.selected=expanded?Number(from.value):-1;
    return legend;
  }
  return {
    show(keyboard,open,native){
      keys=keyboard;toggle.hidden=keys;
      if(typeof native==='boolean'){mode.value=native?'pad':'keys';mode.disabled=true;}else mode.disabled=false;
      reveal(open);
    },
    device(model,nonstandard){type=model;raw=nonstandard;render();},
    edit,read,
    update(p){if(expanded)axes.forEach(a=>a.update(p));}
  };
}
