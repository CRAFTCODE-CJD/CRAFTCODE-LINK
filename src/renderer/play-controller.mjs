import {inputLab} from './input-lab.mjs';
import {controlLabels} from './input-diagrams.mjs';
import {profiles,layouts} from './input-profiles.mjs';
import {promptLabel} from './input-glyphs.mjs';
import {keyNames} from './input-editor.mjs';

// Always-available local device picker and profile entry ("Мои устройства").
// RP-07: legacy invitation-time offer/seat assignment and window input mode
// selection were removed; remote system input is granted only by transport-v2
// and DeviceHost, not by this local UI helper.
export function controllerPicker($,t,selectOptions){
  const devices=$('playPad'),box=$('playPadBox'),panel=$('playTestPad'),lights=$('playPadLights');
  const layout=$('playLayout'),threshold=$('playThreshold');
  const profileSelect=$('playProfile'),labButton=$('playOpenLab'),myPad=$('playMyPad'),myLayout=$('playMyLayout'),myThreshold=$('playMyThreshold');
  let local;
  try{local=window.localStorage;}catch{}
  const saved=profiles(local);
  const lab=inputLab($,t,saved);
  document.querySelectorAll('#playGuest .play-keys kbd').forEach((el,i)=>{
    promptLabel(el,['keyboard_f','keyboard_p','keyboard_escape'].slice(i,i+1),el.textContent);
  });
  let timer,myDevice='';
  $('playLayoutLabel').textContent=t('Раскладка кнопок','Button layout');
  $('playThresholdLabel').textContent=t('Порог стика','Stick threshold');
  if(labButton)labButton.textContent=t('Проверка и настройка','Test and customize');
  const layoutOptions=()=>[['classic',t('Обычная','Default')],['swap',t('Обратная','Reversed')],['menu',t('Для меню','Menus')],
    ...(saved.value.preset==='custom'?[['custom',t('Своя','Custom')]]:[])];
  selectOptions(layout,layoutOptions().filter(([key])=>key!=='custom'));
  selectOptions(threshold,[['0.42','42%'],['0.28','28%'],['0.6','60%']]);
  if(myThreshold)selectOptions(myThreshold,[['0.42','42%'],['0.28','28%'],['0.6','60%']]);
  const allPads=()=>{try{return Array.from(navigator.getGamepads()).filter(p=>p?.connected);}catch{return [];}};
  function sync(){
    const options=layoutOptions();
    selectOptions(layout,options.filter(([key])=>key!=='custom'));
    if(saved.value.preset==='custom'&&layout.options.length===3)layout.add(new Option(t('Своя','Custom'),'custom'));
    if(saved.value.preset!=='custom'&&layout.options.length>3)layout.remove(3);
    layout.value=saved.value.preset;threshold.value=String(saved.value.threshold);
    $('playCustomize').textContent=t('Настроить','Customize')+' · '+(saved.value.name||t('По умолчанию','Default'));
    selectOptions(myLayout,options);
    if(myLayout)myLayout.value=saved.value.preset;
    if(myThreshold)myThreshold.value=String(saved.value.threshold);
    if(profileSelect){
      selectOptions(profileSelect,saved.names.map((name,index)=>[String(index),name||t('По умолчанию','Default')]));
      profileSelect.value=String(saved.index);
    }
  }
  function refreshDevices(){
    sync();
    if(!myPad)return;
    const pads=allPads();
    if(!pads.some(p=>String(p.index)===myDevice))myDevice=pads.length?String(pads[0].index):'';
    selectOptions(myPad,pads.length?pads.map(p=>[String(p.index),t('Геймпад ','Controller ')+(p.index+1)+' · '+String(p.id||'').slice(0,36)]):[['',t('Нет подключённых геймпадов','No connected controllers')]]);
    if(pads.length)myPad.value=myDevice;else myPad.value='';
    myPad.disabled=!pads.length;
    const status=$('playDeviceStatus');
    if(status){
      const text=pads.length?t('Геймпад подключён · профиль «'+ (saved.value.name||t('По умолчанию','Default')) +'» хранится на этом ПК.',
        'Controller connected · profile “'+(saved.value.name||'Default')+'” is stored on this PC.'):
        t('Геймпад не найден. Подключите USB- или Bluetooth-контроллер и нажмите кнопку на нём.',
        'No controller found. Connect a USB or Bluetooth controller and press a button on it.');
      if(status.textContent!==text)status.textContent=text;
    }
  }
  function deviceSnapshot(){
    return {pads:allPads().map(p=>({index:p.index,id:p.id,mapping:p.mapping||''})),device:myDevice,
      profiles:saved.names.map((name,index)=>({index,name})),profile:saved.index,
      layout:saved.value.preset,threshold:saved.value.threshold,left:saved.value.left,right:saved.value.right,mini:saved.value.mini};
  }
  function stop(){
    if($('inputLab').open&&devices?.value)$('inputLab').close();
    clearInterval(timer);timer=null;
    if(box)box.hidden=true;
    if(panel)panel.hidden=true;
    if(devices)devices.replaceChildren();
    if(lights)lights.replaceChildren();
  }
  function openLab(edit=true){
    clearInterval(timer);timer=null;
    const pads=allPads();
    const index=myDevice!==''&&pads.some(p=>String(p.index)===myDevice)?myDevice:'';
    lab.open(false,index,()=>{
      if($('playDialog').open)refreshDevices();
    },{edit});
  }
  $('playInspect').onclick=()=>openLab(true);
  $('playCustomize').onclick=()=>openLab(true);
  layout.onchange=()=>{
    const preset=layouts[layout.value];
    if(preset)saved.change({bindings:[...preset,0,0,0,0,0,0,0,0,8,32,4,16]});
    refreshDevices();
  };
  threshold.onchange=()=>{saved.change({threshold:Number(threshold.value)});refreshDevices();};
  devices.onchange=()=>{};
  if(profileSelect)profileSelect.onchange=()=>{
    saved.select(Number(profileSelect.value));sync();refreshDevices();
  };
  if(myLayout)myLayout.onchange=()=>{
    const preset=layouts[myLayout.value];
    if(preset)saved.change({bindings:[...preset,0,0,0,0,0,0,0,0,8,32,4,16]});
    sync();refreshDevices();
  };
  if(myThreshold)myThreshold.onchange=()=>{saved.change({threshold:Number(myThreshold.value)});sync();refreshDevices();};
  if(myPad)myPad.onchange=()=>{myDevice=myPad.value;refreshDevices();};
  if(labButton)labButton.onclick=()=>openLab(true);
  for(const name of ['gamepadconnected','gamepaddisconnected']){
    window.addEventListener(name,()=>{if($('playDialog').open)refreshDevices();});
  }
  refreshDevices();
  return {update(){stop();return true;},stop,choice:()=>null,required:()=>false,openLab,refreshDevices,deviceSnapshot};
}
