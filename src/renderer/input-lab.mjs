import {controllerFigure,controlLabels,extraButton,keyboardFigure,modelFor,models} from './input-diagrams.mjs';

// A local, visible, opt-in diagram. Never listen to typing outside the modal.
// The test has no IPC, no keyboard history and no handle to a device on the host.
import {inputEditor} from './input-editor.mjs';
import {hasRightStick} from './input-profiles.mjs';
export function inputLab($,t,profiles){
  const editor=inputEditor($,t,profiles);
  let fixedMode;
  const dialog=$('inputLab'),stage=$('inputDrawing'),model=$('inputStyle'),device=$('inputDevice');
  const message=$('inputStatus'),result=$('inputCurrent'),hint=$('inputGuide');
  const tabPad=$('inspectPad'),tabKeys=$('inspectKeys');
  const ru=t(true,false),extras=$('inputExtras');
  let keys=false,cache=null,timer,updatePad,preferred='auto',keyboardStyle='ansi',lastStyle='',onDone;
  const list=()=>{try{return Array.from(navigator.getGamepads()).filter(p=>p?.connected);}catch{return [];}};
  const get=()=>list().find(p=>String(p.index)===device.value);
  const title=t('Проверка управления','Test controls');
  $('inputTitle').textContent=title;
  $('openInputLab').textContent=title;
  $('playInspect').textContent=t('Схема кнопок','Button layout');
  $('closeInputLab').ariaLabel=t('Закрыть','Close');
  tabPad.textContent=t('Геймпад','Controller');tabKeys.textContent=t('Клавиатура','Keyboard');
  $('inputLocal').textContent=t('Проверка только на этом устройстве. Игра не получит нажатия.','Local test only. Nothing is sent to the game.');
  device.ariaLabel=t('Устройство','Device');model.ariaLabel=t('Вид схемы','Layout');
  const idle=t('Нажмите кнопку','Press a button');
  function clear(){
    for(const el of cache?.values()||[])el.removeAttribute('data-on');
    result.textContent=idle;updatePad?.(null);
    extras.replaceChildren();extras.hidden=true;editor.update(null);
  }
  function devices(){
    const pads=list(),current=device.value;
    device.replaceChildren(...pads.map(p=>new Option(t('Геймпад ','Controller ')+(p.index+1),String(p.index))));
    if(!pads.length)device.append(new Option(t('Без подключения','No device'),''));
    if(pads.some(p=>String(p.index)===current))device.value=current;
    device.disabled=!pads.length;
  }
  function showModel(p){
    const type=model.value==='auto'?modelFor(p):model.value;
    const raw=!!p&&p.mapping!=='standard';
    const dual=!p||hasRightStick(p);
    if(lastStyle!==type+raw+dual){
      lastStyle=type+raw+dual;
      updatePad=controllerFigure(stage,type,{read:editor.read,stick:t('L  ·  Движение','L  ·  Movement')});
      editor.device(type,raw,dual);
    }
    const status=p?models[type]+(p.mapping==='standard'?'':t(' · номера кнопок',' · raw IDs')):
      t('Подключите геймпад и нажмите кнопку','Connect a controller and press a button');
    if(message.textContent!==status)message.textContent=status;
    message.classList.toggle('connected',!!p);
    const start=p?.mapping==='standard'?(extraButton(p,type)?18:17):0,count=Math.max(0,(p?.buttons.length||0)-start);
    if(extras.childElementCount!==count||extras.dataset.start!==String(start)){
      extras.dataset.start=start;
      extras.replaceChildren(...Array.from({length:count},(_,i)=>{
        const chip=document.createElement('kbd');chip.textContent='#'+(i+start+1);return chip;
      }));
      extras.hidden=!count;
    }
    for(let i=0;i<count;i++)extras.children[i].toggleAttribute('data-on',p.buttons[i+start].pressed);
    return type;
  }
  function tick(){
    if(!dialog.open||keys||document.hidden)return;
    if(!document.hasFocus()){updatePad?.(null);return;}
    const p=get(),type=showModel(p);
    updatePad(p);editor.update(p);
    const active=[];
    if(p){
      const names=controlLabels(type),extra=extraButton(p,type);
      if(extra)names.push(extra==='capture'?t('Снимок','Capture'):t('Тачпад','Touchpad'));
      for(const [i,b] of p.buttons.entries()){
        const analog=(i===6||i===7)&&p.mapping==='standard';
        if(!b.pressed&&!(analog&&b.value>.03))continue;
        const name=p.mapping==='standard'&&names[i]?names[i]:'#'+(i+1);
        active.push(name+(analog?' '+Math.round(b.value*100)+'%':''));
      }
      for(const [index,tag] of [[0,'L'],[2,'R']]){
        if(index===2&&p.mapping!=='standard')continue;
        const x=p.axes[index],y=p.axes[index+1];
        if(Math.max(Math.abs(x),Math.abs(y))>.18)active.push(tag+' '+(x<-.18?'←':x>.18?'→':'')+(y<-.18?'↑':y>.18?'↓':''));
      }
    }
    const label=active.slice(0,8).join('  +  ')||idle;
    if(result.textContent!==label)result.textContent=label;
  }
  function draw(){
    clearInterval(timer);clear();cache=updatePad=null;lastStyle='';
    dialog.classList.toggle('keys',keys);
    editor.show(keys,dialog.classList.contains('configuring'),fixedMode);
    device.hidden=keys;
    tabPad.setAttribute('aria-pressed',String(!keys));tabKeys.setAttribute('aria-pressed',String(keys));
    if(keys){
      model.replaceChildren(new Option('ANSI · 104','ansi'),new Option('ISO · 105','iso'));
      model.value=keyboardStyle;
      cache=keyboardFigure(stage,keyboardStyle==='iso',ru);
      message.textContent=t('Нажмите клавиши одновременно или по одной','Try a key or a combination');
      message.classList.remove('connected');
      hint.textContent=t('Контуром отмечены клавиши для игры. Остальные работают только в проверке. Esc закрывает окно.','Outlined keys can be shared in a turn. Other keys are local to the test. Esc closes this window.');
    }else{
      model.replaceChildren(new Option(t('Авто','Auto'),'auto'),...Object.entries(models).map(([v,n])=>new Option(n,v)));
      model.value=preferred;
      const pad=get();showModel(pad);updatePad(pad);
      hint.textContent=pad&&pad.mapping!=='standard'?
        t('Проверьте номера кнопок. На схеме видны первые четыре кнопки и две оси. Остальные кнопки показаны по номеру.','Check button numbers. The diagram shows the first four buttons and two axes. Other buttons are shown by number.'):
        t('Нажмите кнопку на схеме для настройки. Выбор модели меняет только рисунок. Профиль сохраняется на этом устройстве.','Click a button on the diagram to customize it. The model changes only the drawing. Profiles stay on this device.');
      timer=setInterval(tick,32);tick();
    }
  }
  function key(e){
    if(!dialog.open||!e.isTrusted)return;
    if(e.target.closest('#inputEditor')){
      if(e.type==='keydown'&&e.key==='Enter'&&e.target.id==='inputName'){e.preventDefault();$('inputSave').click();}
      e.stopPropagation();return;
    }
    e.stopPropagation();
    if(!keys||!cache)return;
    const el=cache.get(e.code);
    if(!el)return;
    // Leave focus navigation, the system and the device picker intact.
    if(!['Tab','Escape'].includes(e.code)&&e.target===stage&&!e.metaKey&&!e.ctrlKey&&!e.altKey)e.preventDefault();
    if(e.repeat)return;
    el.toggleAttribute('data-on',e.type==='keydown');
    const active=[...cache.values()].filter(k=>k.hasAttribute('data-on')).map(k=>k.dataset.legend);
    result.textContent=active.slice(0,10).join('  +  ')||idle;
  }
  function open(keyboard=false,index='',done=null,options={}){
    if(dialog.open)return;
    fixedMode=options.native;
    dialog.classList.toggle('configuring',!!options.edit);
    onDone=done;keys=keyboard;devices();
    if(index!==''&&list().some(p=>String(p.index)===index))device.value=index;
    dialog.showModal();draw();stage.focus({preventScroll:true});
    if(options.button!=null)editor.edit(options.button);
  }
  for(const name of ['keydown','keyup'])dialog.addEventListener(name,key,true);
  for(const name of ['gamepadconnected','gamepaddisconnected']){
    window.addEventListener(name,()=>{if(dialog.open){devices();if(!keys)draw();}});
  }
  window.addEventListener('blur',()=>{if(dialog.open)clear();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden&&dialog.open)clear();});
  dialog.addEventListener('close',()=>{
    if(dialog.open)return;
    clearInterval(timer);clear();cache=updatePad=null;
    stage.replaceChildren();editor.show(false,false);const cb=onDone;onDone=null;cb?.();
  });
  device.onchange=draw;
  model.onchange=()=>{if(keys)keyboardStyle=model.value;else preferred=model.value;draw();stage.focus({preventScroll:true});};
  tabPad.onclick=()=>{keys=false;draw();stage.focus({preventScroll:true});};
  tabKeys.onclick=()=>{keys=true;draw();stage.focus({preventScroll:true});};
  $('closeInputLab').onclick=()=>dialog.close();
  $('openInputLab').onclick=()=>open();
  return {open,style:p=>preferred==='auto'?modelFor(p):preferred};
}
