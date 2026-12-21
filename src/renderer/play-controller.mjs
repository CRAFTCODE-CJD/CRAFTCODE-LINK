import {gamepadState,canMapPad,mappedButtons} from './play-input.mjs';

import {inputLab} from './input-lab.mjs';
import {controllerFigure,faces,controlLabels} from './input-diagrams.mjs';
import {profiles,actions,layouts} from './input-profiles.mjs';
import {padIcon,promptLabel,promptIcon} from './input-glyphs.mjs';
import {keyNames} from './input-editor.mjs';

// Poll only the selected local controller while the invitation is visible.
// Closing the dialog discards the device selection and sends no preview input.
export function controllerPicker($,t,selectOptions){
  const devices=$('playPad'),box=$('playPadBox'),panel=$('playTestPad'),lights=$('playPadLights');
  const layout=$('playLayout'),threshold=$('playThreshold');
  let local;
  try{local=window.localStorage;}catch{}
  const saved=profiles(local),lab=inputLab($,t,saved);
  document.querySelectorAll('#playGuest .play-keys kbd').forEach((el,i)=>{
    promptLabel(el,['keyboard_f','keyboard_p','keyboard_escape'].slice(i,i+1),el.textContent);
  });
  let timer,grant='',native=false,signature='',drawPad;
  const keys=Object.fromEntries(actions.map((key,i)=>[key,keyNames(t)[i]]));
  $('playLayoutLabel').textContent=t('Раскладка кнопок','Button layout');
  $('playThresholdLabel').textContent=t('Порог стика','Stick threshold');
  selectOptions(layout,[['classic',t('Обычная','Default')],['swap',t('Обратная','Reversed')],['menu',t('Для меню','Menus')]]);
  selectOptions(threshold,[['0.42','42%'],['0.28','28%'],['0.6','60%']]);
  function sync(){
    if(saved.value.preset==='custom'&&layout.options.length===3)layout.add(new Option(t('Своя','Custom'),'custom'));
    if(saved.value.preset!=='custom'&&layout.options.length>3)layout.remove(3);
    layout.value=saved.value.preset;threshold.value=String(saved.value.threshold);
    $('playCustomize').textContent=t('Настроить','Customize')+' · '+(saved.value.name||t('По умолчанию','Default'));
  }
  sync();
  const list=()=>{
    try{return Array.from(navigator.getGamepads()).filter(p=>native?!!gamepadState(p):canMapPad(p));}
    catch{return [];}
  };
  function choice(){
    if(box.hidden||devices.value==='')return null;
    const pad=list().find(p=>String(p.index)===devices.value);
    return pad?{id:pad.id,index:pad.index,layout:layout.value,threshold:Number(threshold.value),profile:saved.value,model:lab.style(pad)}:null;
  }
  function paint(){
    if($('inputLab').open||panel.hidden||!$('playDialog').open)return;
    const pad=list().find(p=>String(p.index)===devices.value);
    if(!pad){panel.hidden=true;clearInterval(timer);return;}
    drawPad?.(pad);
    const mapped=native?0:mappedButtons(pad,layout.value,Number(threshold.value),0,saved.value);
    for(const light of lights.children){
      const index=Number(light.dataset.button);
      const down=index<0?!!(mapped&-index):!!pad.buttons[index]?.pressed;
      light.toggleAttribute('data-on',down);
    }
  }
  function preview(){
    clearInterval(timer);sync();signature='';
    const selected=choice();
    panel.hidden=!selected;
    if(!selected)return;
    const p=list().find(p=>p.index===selected.index);
    const standard=native||p?.mapping==='standard';
    const model=lab.style(p);
    drawPad=controllerFigure($('playDiagram'),model);
    panel.querySelector('.play-pad-options').hidden=native;
    const face=standard?faces[model]:faces.generic;
    const names=controlLabels(model);
    const indices=native?[14,12,15,13,0,1,2,3,4,5,6,7,8,9,10,11]:[-4,-8,-16,-32,0,1,2,3];
    lights.replaceChildren(...indices.map((i,n)=>{
      const key=document.createElement('kbd');key.dataset.button=String(i);
      if(i<0){key.textContent=['←','↑','→','↓'][n];return key;}
      const src=standard?names[i]:face[i];
      const dest=native?names[saved.value.buttons[i]]:keys[saved.value.bindings[i]];
      const icon=standard?promptIcon(padIcon(model,i)):null;
      const caption=native&&src===dest?src:src+' · '+(dest||'—');
      key.title=caption;
      if(icon){
        key.append(icon);
        if(!native||src!==dest)key.append('→ '+(dest||'—'));
      }else key.textContent=caption;
      return key;
    }));
    $('playMapHelp').textContent=native?
      t('Проверьте кнопки. Отпустите их и верните стики в центр перед игрой.','Test the buttons. Release them and center the sticks before playing.'):
      (standard?t('Левый стик → стрелки. ','Left stick → arrows. '):
        t('Первые две оси → стрелки. Проверьте кнопки 1–4. ','First two axes → arrows. Test buttons 1–4. '))+
      t('Игра видит клавиатуру. Второй геймпад не создаётся.','Uses the shared keyboard slot. No extra controller is created.');
    paint();if(!panel.hidden)timer=setInterval(paint,50);
  }
  function stop(){
    if($('inputLab').open&&grant)$('inputLab').close();
    drawPad=null;$('playDiagram').replaceChildren();
    clearInterval(timer);panel.hidden=box.hidden=true;signature=grant='';devices.replaceChildren();
  }
  function update(offer,ready){
    if(!ready||!['pad','both','actions'].includes(offer.mode)){stop();return true;}
    native=offer.mode==='pad';
    if(grant!==offer.grant){stop();grant=offer.grant;}
    box.hidden=false;
    const pads=list();
    $('playPadLabel').textContent=native?(pads.length?t('Ваш геймпад','Your controller'):t('Подключите геймпад и нажмите на нём кнопку','Connect a controller and press a button')):
      t('Устройство управления','Input device');
    const options=pads.map(p=>[String(p.index),t('Геймпад ','Controller ')+(p.index+1)+(native?'':t(' → клавиши',' → keys'))]);
    if(!native)options.unshift(['',pads.length?t('Клавиатура','Keyboard'):t('Клавиатура · для геймпада нажмите на нём кнопку','Keyboard · press a controller button to detect it')]);
    selectOptions(devices,options);
    const key=JSON.stringify([offer.grant,devices.value,pads.map(p=>p.index)]);
    if(signature!==key){preview();signature=key;}
    return !native||pads.length>0;
  }
  function inspect(edit=false,button){
    if(!grant||!$('playDialog').open)return;
    const turn=grant;
    clearInterval(timer);
    lab.open(devices.value==='',devices.value,()=>{
      if(grant===turn&&$('playDialog').open)preview();
    },{native,edit,button});
  }
  $('playInspect').onclick=()=>inspect();
  $('playCustomize').onclick=()=>inspect(true);
  $('playDiagram').onclick=e=>{
    const button=e.target.closest('[data-button]');
    if(button&&Number(button.dataset.button)<16)inspect(true,Number(button.dataset.button));
  };
  layout.onchange=()=>{
    const preset=layouts[layout.value];
    if(preset)saved.change({bindings:[...preset,0,0,0,0,0,0,0,0,8,32,4,16]});
    preview();
  };
  threshold.onchange=()=>{saved.change({threshold:Number(threshold.value)});preview();};
  devices.onchange=preview;
  return {update,stop,choice,required:()=>!box.hidden&&(native||devices.value!=='')};
}
