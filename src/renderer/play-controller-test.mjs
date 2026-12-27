import {controllerFigure,controlLabels,modelFor,models} from './input-diagrams.mjs';

// Local hardware only. No play commands, profile data or IPC.
export function bindControllerTest($,t){
  const toggle=$('localPadToggle'),panel=$('localPadTest'),device=$('localPadDevice');
  const figure=$('localPadFigure'),values=$('localPadValues'),rumble=$('localPadRumble');
  const hint=$('localPadHint'),ended=$('localPadEnded'),start=toggle.textContent;
  const visible=()=>$('settingsDialog').open&&!document.hidden&&document.hasFocus()&&toggle.checkVisibility();
  const pads=()=>{try{return Array.from(navigator.getGamepads()).filter(p=>p?.connected);}catch{return [];}};
  const actuator=p=>p?.vibrationActuator;
  const supported=p=>typeof actuator(p)?.playEffect==='function'&&
    (!actuator(p).effects||actuator(p).effects.includes('dual-rumble'));
  let timer,selected,draw,labels,feedback;
  function reset(){
    const active=feedback;feedback=null;
    if(active)try{Promise.resolve(active.motor.reset?.()).catch(()=>{});}catch{}
    rumble.disabled=true;rumble.removeAttribute('aria-disabled');draw=null;selected=null;
    figure.replaceChildren();values.textContent='';
  }
  function stop(reason=''){
    clearInterval(timer);timer=null;
    reset();panel.hidden=true;device.replaceChildren();hint.textContent='';
    ended.hidden=!reason;ended.textContent=reason;
    toggle.textContent=start;toggle.setAttribute('aria-expanded','false');
  }
  const lost=()=>stop(t('Геймпад отключён. Запустите проверку заново.','Controller disconnected. Start a new test.'));
  function choose(p){
    reset();
    if(!p){
      hint.textContent=device.disabled?t('Подключите геймпад и нажмите на нём кнопку.','Connect a controller and press a button on it.'):
        t('Выберите геймпад для проверки.','Choose a controller to test.');
      return;
    }
    const model=modelFor(p);
    selected={id:p.id,index:p.index,mapping:p.mapping};
    labels=controlLabels(model);draw=controllerFigure(figure,model);
    rumble.disabled=!supported(p);
    hint.textContent=rumble.disabled?t('Вибрация недоступна на этом устройстве.','Vibration unavailable for this device.'):
      t('Проверка только на этом ПК.','Local test only.');
  }
  function devices(){
    const list=pads();
    if(selected&&!current(list)){lost();return;}
    const options=list.map(p=>new Option((p.index+1)+' · '+models[modelFor(p)],String(p.index)));
    if(!selected&&list.length!==1)options.unshift(new Option(!list.length?t('Нет устройств','No devices'):t('Выберите геймпад','Choose controller'),''));
    device.replaceChildren(...options);device.disabled=!list.length;
    if(selected)device.value=String(selected.index);
    else choose(list.length===1?list[0]:null);
  }
  function current(list){
    return selected&&list.find(p=>p.index===selected.index&&p.mapping===selected.mapping&&p.id===selected.id);
  }
  function tick(){
    if(panel.hidden||!visible()){stop();return;}
    const list=pads();
    if(!selected){
      if(device.disabled&&list.length)devices();
      return;
    }
    const p=current(list);
    if(!p){lost();return;}
    draw(p);
    const active=[],standard=p.mapping==='standard';
    for(const [i,b] of p.buttons.entries()){
      if(standard&&(i===6||i===7))active.push(labels[i]+' '+Math.round(b.value*100)+'%');
      else if(b.pressed)active.push(standard&&labels[i]||'#'+(i+1));
    }
    for(const [i,label] of [[0,'L'],[2,'R']]){
      if(p.axes.length<i+2||!standard&&i>0)continue;
      active.push(label+' '+p.axes[i].toFixed(2)+' / '+p.axes[i+1].toFixed(2));
    }
    const text=active.join(' · ')||t('Нажмите кнопку','Press a button');
    if(values.textContent!==text)values.textContent=text;
  }
  toggle.onclick=event=>{
    if(!event.isTrusted||!visible())return;
    if(!panel.hidden){stop();return;}
    panel.hidden=false;ended.hidden=true;
    toggle.textContent=t('Завершить проверку','End test');toggle.setAttribute('aria-expanded','true');
    devices();timer=setInterval(tick,40);tick();
  };
  device.onchange=()=>{
    if(panel.hidden||!visible())return;
    choose(pads().find(p=>String(p.index)===device.value));tick();
  };
  rumble.onclick=async event=>{
    if(!event.isTrusted||feedback||panel.hidden||!visible())return;
    const p=current(pads());
    if(!p){lost();return;}
    if(!supported(p))return;
    const job=feedback={motor:actuator(p)};
    rumble.setAttribute('aria-disabled','true');
    let ok=false;
    try{
      const result=await job.motor.playEffect('dual-rumble',{duration:300,startDelay:0,weakMagnitude:.35,strongMagnitude:.45});
      ok=result==='complete';
    }catch{}
    if(feedback!==job)return;
    feedback=null;rumble.removeAttribute('aria-disabled');
    hint.textContent=ok?t('Проверка вибрации завершена.','Vibration test complete.'):
      t('Не удалось включить вибрацию. Повторите попытку.','Vibration unavailable. Try again.');
  };
  window.addEventListener('gamepadconnected',()=>{if(!panel.hidden&&visible())devices();});
  window.addEventListener('gamepaddisconnected',event=>{
    if(!panel.hidden){if(event.gamepad.index===selected?.index)lost();else devices();}
  });
  window.addEventListener('blur',()=>stop());
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});
  $('settingsDialog').addEventListener('close',()=>stop());
  return stop;
}
