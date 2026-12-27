import {actions,defaults,arrowSources} from './input-profiles.mjs';
import {controlLabels} from './input-diagrams.mjs';
export const keyNames=t=>[t('Влево','Left'),t('Вверх','Up'),t('Вправо','Right'),t('Вниз','Down'),t('Пробел','Space'),'Enter','Home','End'];

export function inputEditor($,t,profiles){
  const dialog=$('inputLab'),stage=$('inputDrawing'),panel=$('inputEditor'),toggle=$('inputCustomize');
  const games=$('inputProfile'),from=$('inputFrom'),to=$('inputTo'),name=$('inputName');
  const note=$('inputSaved'),remove=$('inputRemove'),add=$('inputAdd'),naming=$('inputNaming');
  const mini=$('inputMini'),reset=$('inputReset');
  let type='xbox',raw=false,dual=true,expanded=false,keys=false;
  const txt=(id,ru,en)=>$(id).textContent=t(ru,en);
  txt('inputProfileLabel','Профиль игры','Game profile');
  txt('inputFromLabel','Кнопка','Button');
  txt('inputToLabel','Действие','Action');
  txt('inputMiniLabel','Показывать мой геймпад поверх игры','Show my controller over the game');
  txt('inputSave','Создать','Create');
  name.placeholder=t('Название игры','Game name');name.ariaLabel=name.placeholder;
  name.spellcheck=false;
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
    const i=Number(from.value);
    stage.querySelectorAll('[data-button]').forEach(n=>n.classList.toggle('editing',expanded&&n.dataset.button===from.value));
    if(from.value==='sticks'){
      const options=[['left',raw?t('Первые две оси','First two axes'):t('Левый стик','Left stick')],
        ['right',t('Правый стик','Right stick')],['both',t('Оба стика','Both sticks')],['none',t('Только кнопки','Buttons only')]];
      to.replaceChildren(...options.map(([id,text])=>{
        const o=new Option(text,id);
        o.disabled=!dual&&(id==='right'||id==='both');
        return o;
      }));
      to.value=profiles.value.arrowStick;
      return;
    }
    const available=keyNames(t).map((label,index)=>[actions[index],label]);
    to.replaceChildren(new Option(t('Отключено','Off'),'0'),...available.map(([value,title])=>new Option(title,String(value))));
    to.value=String(profiles.value.bindings[i]);
  }
  function render(){
    const p=profiles.value,old=from.value;
    games.replaceChildren(...profiles.names.map((n,i)=>new Option(n||t('По умолчанию','Default'),String(i))));
    games.value=String(profiles.index);remove.disabled=!profiles.index;mini.checked=p.mini;
    from.replaceChildren(...labels().map((n,i)=>new Option(n,String(i))));
    from.add(new Option(t('Стик → стрелки','Stick → arrows'),'sticks'));
    if(old&&Array.from(from.options).some(o=>o.value===old))from.value=old;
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
  from.onchange=actionList;
  to.onchange=()=>{
    if(from.value==='sticks'){
      saved(profiles.change({arrowStick:to.value}));return;
    }
    const key='bindings';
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
    if(!keys&&e.target.closest('.stick-caption')){
      if(!expanded)reveal(true);
      from.value='sticks';actionList();to.focus();return;
    }
    const target=e.target.closest('[data-button],[data-callout]');
    if(target)edit(Number(target.dataset.button??target.dataset.callout));
  });
  const actionTitles=keyNames(t);
  const none=t('Назначить','Assign');
  let previous,legend;
  function read(){
    const profile=profiles.value;
    const signature=type+raw+dual;
    if(previous!==profile||legend?.signature!==signature){
      const ids=profile.bindings;

      const bound=ids.map(value=>value>0);
      legend={signature,bound,labels:ids.map((value,i)=>bound[i]?(actionTitles[actions.indexOf(value)]):none)};
      legend.editableStick=true;
      legend.stick=[t('Только кнопки','Buttons only'),null,t('R  ·  Движение','R  ·  Movement'),
        t('L + R  ·  Движение','L + R  ·  Movement')][arrowSources(profile,dual)];
      previous=profile;
    }
    legend.selected=expanded?Number(from.value):-1;
    return legend;
  }
  return {
    show(keyboard,open){
      keys=keyboard;toggle.hidden=keys;
      reveal(open);
    },
    device(model,nonstandard,hasRight){type=model;raw=nonstandard;dual=hasRight;render();},
    edit,read,
    update(p){if(expanded)axes.forEach(a=>a.update(p));}
  };
}
