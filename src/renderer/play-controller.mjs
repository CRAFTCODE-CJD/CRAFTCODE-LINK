import {canMapPad,mappedButtons,xboxState} from './play-input.mjs';

import {inputLab} from './input-lab.mjs';
import {controllerFigure,faces,controlLabels} from './input-diagrams.mjs';
import {profiles,actions,layouts,arrowSources,hasRightStick} from './input-profiles.mjs';
import {padIcon,promptIcon} from './input-glyphs.mjs';
import {keyNames} from './input-editor.mjs';

// Poll only the selected local controller while the invitation is visible.
// Closing the dialog discards the device selection and sends no preview input.
export function controllerPicker($,t,selectOptions,refresh){
  const devices=$('playPad'),box=$('playPadBox'),panel=$('playTestPad'),lights=$('playPadLights');
  const layout=$('playLayout'),threshold=$('playThreshold');
  let local;
  try{local=window.localStorage;}catch{}
  const saved=profiles(local),lab=inputLab($,t,saved);
  let timer,discover,grant='',signature='',drawPad;
  // A removed controller can be replaced at the same browser index. Keep
  // this choice in memory only, scoped to the offer, until explicitly reset.
  let selectedPad=null,reselect=false,preferPad=false,xbox=false;
  const identity=pad=>pad?{id:pad.id,index:pad.index,mapping:pad.mapping,dual:hasRightStick(pad)}:null;
  const matches=pad=>!!pad&&pad.id===selectedPad?.id&&pad.index===selectedPad.index&&
    pad.mapping===selectedPad.mapping&&hasRightStick(pad)===selectedPad.dual;
  function unplug(index){
    if(selectedPad&&selectedPad.index===index){selectedPad=null;reselect=true;}
  }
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
    try{return Array.from(navigator.getGamepads()).filter(xbox?xboxState:canMapPad);}
    catch{return [];}
  };
  function choice(){
    if(box.hidden||devices.value==='')return null;
    const pad=list().find(p=>String(p.index)===devices.value);
    return !reselect&&matches(pad)?{...selectedPad,
      layout:layout.value,threshold:Number(threshold.value),profile:saved.value,model:lab.style(pad)}:null;
  }
  function paint(){
    if($('inputLab').open||panel.hidden||$('playDialog').hidden)return;
    const pad=list().find(p=>String(p.index)===devices.value);
    if(!matches(pad)){panel.hidden=true;clearInterval(timer);refresh();return;}
    drawPad?.(pad);
    const mapped=mappedButtons(pad,layout.value,Number(threshold.value),0,saved.value);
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
    const standard=p?.mapping==='standard';
    const model=lab.style(p);
    drawPad=controllerFigure($('playDiagram'),model);
    panel.querySelector('.play-pad-options').hidden=xbox;
    $('playCustomize').hidden=lights.hidden=xbox;
    if(xbox){
      lights.replaceChildren();
      $('playMapHelp').textContent=t('Проверьте оба стика, кнопки и курки. Отпустите их перед началом.','Test both sticks, buttons and triggers. Release them before playing.');
      paint();if(!panel.hidden)timer=setInterval(paint,50);return;
    }
    const face=standard?faces[model]:faces.generic;
    const names=controlLabels(model);
    const indices=[-4,-8,-16,-32,0,1,2,3];
    lights.replaceChildren(...indices.map((i,n)=>{
      const key=document.createElement('kbd');key.dataset.button=String(i);
      if(i<0){key.textContent=['←','↑','→','↓'][n];return key;}
      const src=standard?names[i]:face[i];
      const dest=keys[saved.value.bindings[i]];
      const icon=standard?promptIcon(padIcon(model,i)):null;
      const caption=src+' · '+(dest||'—');
      key.title=caption;
      if(icon){
        key.append(icon);
        key.append('→ '+(dest||'—'));
      }else key.textContent=caption;
      return key;
    }));
    const sources=arrowSources(selected.profile,selected.dual);
    const unavailable=sources!==arrowSources(selected.profile,true);
    const movement=[t('Только кнопки. ','Buttons only. '),
      standard?t('Левый стик → стрелки. ','Left stick → arrows. '):
        t('Первые две оси → стрелки. Проверьте кнопки 1–4. ','First two axes → arrows. Test buttons 1–4. '),
      t('Правый стик → стрелки. ','Right stick → arrows. '),t('Оба стика → стрелки. ','Both sticks → arrows. ')][sources];
    threshold.disabled=!sources;
    $('playMapHelp').textContent=
      (unavailable?t('Правый стик недоступен. ','Right stick unavailable. '):'')+movement+
      t('Игра видит клавиатуру. Второй геймпад не создаётся.','Uses the shared keyboard slot. No extra controller is created.');
    paint();if(!panel.hidden)timer=setInterval(paint,50);
  }
  function stop(){
    if($('inputLab').open&&grant)$('inputLab').close();
    drawPad=null;$('playDiagram').replaceChildren();
    clearInterval(discover);discover=null;
    clearInterval(timer);panel.hidden=box.hidden=true;signature=grant='';devices.replaceChildren();
    selectedPad=null;reselect=false;preferPad=false;
  }
  function update(offer,ready){
    if(offer.text||!['both','actions','xbox'].includes(offer.mode)){stop();return true;}

    if(grant!==offer.grant){
      stop();grant=offer.grant;xbox=offer.mode==='xbox';
      // Only a local request for a controller can preselect one. Never
      // override an explicit device selection or an unplugged controller.
      preferPad=xbox||offer.mode==='actions'&&offer.keysForPad===true;
    }
    if(!ready){clearInterval(discover);discover=null;clearInterval(timer);panel.hidden=box.hidden=true;signature='';return false;}
    box.hidden=false;
    const pads=list();
    $('playPadLabel').textContent=t('Устройство управления','Input device');
    const options=pads.map(p=>[String(p.index),t('Геймпад ','Controller ')+(p.index+1)+(xbox?' · XInput':t(' → клавиши',' → keys'))]);
    if(!xbox)options.unshift(['',pads.length?t('Клавиатура','Keyboard'):t('Клавиатура · для геймпада нажмите на нём кнопку','Keyboard · press a controller button to detect it')]);
    if(selectedPad&&!pads.some(matches))unplug(selectedPad.index);
    if(reselect)options.unshift(['missing',t('Геймпад отключён · выберите устройство','Controller disconnected · choose a device')]);
    const awaiting=preferPad&&pads.length!==1&&!reselect;
    if(awaiting)options.unshift(['choose',pads.length?t('Выберите геймпад','Choose controller'):t('Нажмите кнопку на геймпаде','Press a controller button')]);
    selectOptions(devices,options);
    if(awaiting){devices.value='choose';devices.options[0].disabled=true;}
    // Chromium can expose an already paired pad only after a button press.
    // Poll solely while the guest is making a local input choice.
    clearInterval(discover);
    const ids=pads.map(p=>p.index);
    discover=setInterval(()=>{
      if($('playDialog').hidden||document.hidden||$('inputLab').open)return;
      const detected=list();
      if(detected.length!==ids.length||detected.some((p,i)=>p.index!==ids[i]))refresh();
    },500);
    if(preferPad&&pads.length===1&&!reselect){
      preferPad=false;
      selectedPad=identity(pads[0]);devices.value=String(selectedPad.index);
    }
    if(reselect){
      devices.value='missing';devices.options[0].disabled=true;
    }
    const key=JSON.stringify([offer.grant,devices.value,pads.map(p=>p.index)]);
    if(signature!==key){preview();signature=key;}
    return !reselect&&!awaiting&&(!xbox||!!choice());
  }
  function inspect(edit=false,button){
    if(!grant||$('playDialog').hidden)return;
    const turn=grant;
    clearInterval(timer);
    lab.open(devices.value==='',devices.value,()=>{
      if(grant===turn&&!$('playDialog').hidden)preview();
    },{edit,button});
  }
  $('playInspect').onclick=()=>inspect();
  $('playCustomize').onclick=()=>inspect(true);
  $('playDiagram').onclick=e=>{
    if(xbox)return;
    const button=e.target.closest('[data-button]');
    if(button&&Number(button.dataset.button)<16)inspect(true,Number(button.dataset.button));
  };
  layout.onchange=()=>{
    const preset=layouts[layout.value];
    if(preset)saved.change({bindings:[...preset,0,0,0,0,0,0,0,0,8,32,4,16]});
    preview();
  };
  threshold.onchange=()=>{saved.change({threshold:Number(threshold.value)});preview();};
  devices.onchange=()=>{
    preferPad=false;
    selectedPad=identity(list().find(p=>String(p.index)===devices.value));
    reselect=!selectedPad&&(devices.value!=='');
    signature='';refresh();
  };
  return {update,stop,choice,unplug,required:()=>!box.hidden&&(devices.value!=='')};
}
