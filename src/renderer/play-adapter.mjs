import {language} from './locale.mjs';
import {transferMeter} from './transfer-progress.mjs';
import {bindControllerTest} from './play-controller-test.mjs';

const t=(ru,en)=>language==='en'?en:ru;
const stages={
  check:t('Проверяем компоненты и места…','Checking components and slots…'),
  install:t('Настраиваем XInput…','Setting up XInput…'),
  repair:t('Восстанавливаем компоненты…','Repairing components…'),
  remove:t('Удаляем VIIPER…','Removing VIIPER…'),
  automatic:t('Настраиваем автоматический режим…','Setting up automatic mode…'),
  compatible:t('Возвращаем совместимый режим…','Restoring compatible mode…'),
  apps:t('Открываем параметры Windows…','Opening Windows Settings…'),
  download:t('Загружаем компоненты…','Downloading components…'),
  prepare:t('Готовим компоненты для Windows…','Preparing components for Windows…'),
  cancel:t('Отменяем загрузку…','Cancelling download…')
};
const messages={
  ready:t('Компоненты готовы','Components ready'),
  missing:t('Нужна настройка','Setup required'),
  untrusted:t('Не удалось подтвердить версию компонента.','Could not verify a component version.'),
  unsupported:t('Настройка доступна в LINK Playtest на ПК x64 с Windows 10 версии 1903 или новее.','Setup requires LINK Playtest on an x64 PC running Windows 10 version 1903 or later.'),
  busy:t('Завершите звонок, игровую LAN и передачу файлов. Повторите проверку.','Finish calls, Game LAN sessions and file transfers, then check again.'),
  offline:t('При текущих настройках сети загрузка с GitHub недоступна. Можно играть через клавиши.','Current network settings block downloads from GitHub. You can still play using keys.'),
  cancelled:t('Действие отменено.','Action cancelled.'),
  download:t('Загрузка не удалась. Проверьте подключение и повторите попытку.','Download failed. Check your connection and try again.'),
  setup:t('Установка не завершена. Проверьте компоненты ещё раз.','Setup incomplete. Check the components again.'),
  error:t('Не удалось выполнить действие. Повторите проверку.','Could not complete the action. Check again.'),
  removed:t('VIIPER удалён из LINK.','VIIPER removed from LINK.'),
  apps:t('После изменения драйвера снова проверьте XInput.','Check XInput again after changing the driver.'),
  restart:t('Перезагрузите Windows и снова проверьте XInput.','Restart Windows, then check XInput again.'),
  protected:t('Закройте защищённую игру и повторите проверку.','Close the protected game and check again.'),
  privilege:t('Перезапустите LINK без прав администратора.','Restart LINK without administrator privileges.'),
  blocked:t('Не удалось проверить совместимость. Закройте игру и повторите проверку.','Could not check compatibility. Close the game and check again.')
};
const components={
  ready:t('Установлен','Installed'),missing:t('Не установлен','Missing'),
  untrusted:t('Не проверен','Unverified'),unknown:t('Нет данных','Unknown')
};
const powerStates={
  enabled:t('Драйвер включён. В совместимом режиме LINK его не отключает.','Driver enabled. In Compatible mode LINK leaves it enabled.'),
  sleeping:t('Драйвер в режиме сна. Проверка XInput не включает его.','Driver asleep. Checking XInput does not wake it.'),
  busy:t('Драйвер оставлен включённым. Есть другие подключения или не удалось подтвердить, что он свободен.','Driver left enabled. Other connections are active or LINK could not confirm the driver is idle.'),
  blocked:t('Управление недоступно. Возможно, драйвер отключён вручную. LINK не будет включать или заменять его.','Driver control unavailable. The driver may have been disabled manually. LINK will not enable or replace it.'),
  unsupported:t('Автоматический режим на этом ПК недоступен.','Automatic mode is unavailable on this PC.')
};
const automaticHint=t(
  'Выбирайте «Автоматический», только если USB/IP на этом ПК использует один LINK. Windows один раз запросит права администратора для установки отдельного компонента. Он запускается по требованию, включает драйвер для геймпада и отключает при подтверждённом простое.',
  'Choose Automatic only if LINK is the only app using USB/IP on this PC. Windows requests administrator approval once to install a separate component. It runs on demand, enabling the driver for the controller and disabling it only when confirmed idle.'
);
const compatibleHint=t(
  'Перед удалением VIIPER выберите «Совместимый». После подтверждения Windows удалит компонент управления. LINK включит драйвер, только если сам его отключил. Общий драйвер останется в Windows.',
  'Choose Compatible before removing VIIPER. After confirmation, Windows removes the control component. LINK only re-enables a driver it disabled itself. The shared driver stays installed.'
);

// Each set bit denotes a free Windows XInput slot, independent of LINK seats.
function slotSummary(mask){
  if(!Number.isInteger(mask)||mask<0||mask>15)return '';
  if(!mask)return t('Все 4 места заняты. Отсоедините лишний геймпад.','All 4 slots in use. Disconnect a spare controller.');
  const count=[1,2,4,8].filter(bit=>bit&mask).length;
  return t('Свободно '+count+' из 4 мест XInput',count+' of 4 XInput slots free');
}

export function bindPlayAdapter($,api,inCall){
  const stopTest=bindControllerTest($,t);
  const panel=$('pref-controllers'),status=$('adapterStatus'),slots=$('adapterSlots');
  const buttons={check:$('adapterCheck'),install:$('adapterInstall'),repair:$('adapterRepair'),remove:$('adapterRemove'),apps:$('adapterApps'),
    compatible:$('adapterCompatible'),automatic:$('adapterAutomatic')};
  const download=$('adapterDownload'),cancel=$('adapterCancel');
  const gameSession=$('gameSession'),inLan=()=>!gameSession.hidden;
  $('adapterModeTitle').textContent=t('Режим работы драйвера','Driver mode');
  buttons.compatible.textContent=t('Совместимый','Compatible');
  buttons.automatic.textContent=t('Автоматический','Automatic');
  $('adapterInLan').textContent=t('Чтобы изменить компоненты или режим драйвера, сначала выйдите из игровой LAN.','Leave Game LAN before changing components or driver mode.');
  let pending='',result={},lastCall,stage='';
  function progress({bytes,total}){
    if(!['install','repair'].includes(pending)||stage==='cancel'||stage==='prepare'||!Number.isSafeInteger(bytes)||
      !Number.isSafeInteger(total)||total<=0||bytes<0||bytes>total)return;
    stage=bytes===total?'prepare':'download';
    download.hidden=false;
    cancel.hidden=stage!=='download';
    transferMeter($('adapterProgress'),bytes,total,0,stages.download);
    if(status.textContent!==stages[stage])status.textContent=stages[stage];
  }
  cancel.onclick=async()=>{
    if(stage!=='download'||download.hidden)return;
    stage='cancel';cancel.hidden=true;status.textContent=stages.cancel;
    // The original install request reports the final result, even if the
    // download reached completion just before this request arrived.
    try{await api.playAdapter('cancel');}
    catch{if(stage==='cancel'){stage='download';cancel.hidden=false;status.textContent=stages.download;}}
  };
  function component(el,value){
    const key=Object.hasOwn(components,value)?value:'unknown';
    el.textContent=components[key];el.dataset.state=key;
  }
  function draw(){
    const {state,usbip,viiper,free,power,mode='compatible'}=result;
    const available=typeof api.playAdapter==='function'&&state!=='unsupported';
    const driverBlocked=usbip==='untrusted';
    const automatic=mode==='automatic',manualBlock=power==='blocked';
    const present=viiper==='ready'||viiper==='untrusted';
    const canChange=available&&['missing','untrusted','ready','removed','cancelled','download','setup'].includes(state);
    const canSetup=canChange&&!manualBlock&&(usbip==='ready'||usbip==='missing')&&(usbip!=='ready'||viiper!=='ready');
    const showMode=available&&(automatic||result.mode==='compatible'||power!==undefined);
    const canAutomate=mode==='compatible'&&power==='enabled'&&viiper==='ready'&&usbip==='ready'&&['ready','cancelled'].includes(state);
    const focused=document.activeElement;
    lastCall=inCall();
    const lan=inLan();
    component($('adapterViiper'),viiper);
    component($('adapterUsbip'),usbip);
    $('adapterMode').hidden=!showMode;
    buttons.automatic.setAttribute('aria-pressed',String(automatic));
    buttons.compatible.setAttribute('aria-pressed',String(mode==='compatible'));
    const powerKey=Object.hasOwn(powerStates,power)?power:'unsupported';
    $('adapterPower').dataset.power=powerKey;
    $('adapterPower').textContent=automatic&&powerKey==='enabled'?
      t('Драйвер включён. LINK отключит его только при подтверждённом простое.','Driver enabled. LINK will disable it only after confirming it is idle.'):powerStates[powerKey];
    $('adapterModeHint').textContent=automatic?compatibleHint:canAutomate?automaticHint:'';
    status.textContent=pending?stages[stage||pending]:driverBlocked&&state==='untrusted'&&!automatic?
      t('Проверьте драйвер в разделе «Приложения Windows».','Review the driver in Windows apps.'):
      manualBlock&&state==='ready'?t('Драйвер недоступен','Driver unavailable'):messages[state]||messages.error;
    status.dataset.state=pending?'pending':state;
    slots.textContent=pending||manualBlock?'':slotSummary(free);slots.hidden=!slots.textContent;
    buttons.install.hidden=!canSetup||viiper!=='missing';
    buttons.repair.hidden=!canSetup||!present;
    buttons.remove.hidden=!canChange||!present||mode!=='compatible';
    $('adapterDriver').hidden=!canChange||mode!=='compatible'||!(usbip==='ready'||driverBlocked);
    $('adapterInCall').hidden=!lastCall||!available;
    $('adapterInLan').hidden=!lan||!available;
    $('adapterReady').hidden=state!=='ready'||free===0||!!pending||manualBlock;
    $('adapterLegacy').hidden=state!=='missing'||lastCall||!!pending;
    $('adapterWarning').hidden=lastCall||usbip!=='missing'||buttons.install.hidden&&buttons.repair.hidden;
    for(const [action,button] of Object.entries(buttons)){
      const locked=action!=='check'&&(lastCall||lan);
      const modeLocked=action==='automatic'?!canAutomate:action==='compatible'&&(!automatic||!canChange);
      button.disabled=!available||locked||modeLocked;
      // Preserve keyboard focus while the native consent dialog is open.
      button.setAttribute('aria-disabled',String(button.disabled||!!pending));
    }
    if(panel.contains(focused)&&!panel.hidden&&document.hasFocus()&&(focused.closest('[hidden]')||focused.matches(':disabled'))){
      buttons.check.focus({preventScroll:true});
    }
  }
  async function run(action){
    if(pending)return;
    if(typeof api.playAdapter!=='function'){result={state:'unsupported'};draw();return;}
    if(action!=='check'&&(inCall()||inLan()||buttons[action].disabled||buttons[action].closest('[hidden]'))){draw();return;}
    if(action!=='check')stopTest();
    pending=action;draw();
    try{
      const reply=await api.playAdapter(action);
      // Never display native exception text, paths or arbitrary IPC strings.
      if(reply?.state==='cancelled'&&!reply.viiper)result={...result,state:'cancelled'};
      else if((action==='automatic'||action==='compatible')&&!reply?.mode&&reply?.state==='untrusted')result={state:'untrusted'};
      else result=typeof reply?.state==='string'&&Object.hasOwn(messages,reply.state)?reply:{state:'error'};
    }catch{result={state:'error'};}
    finally{pending=stage='';download.hidden=true;draw();}
  }
  for(const [action,button] of Object.entries(buttons))button.onclick=event=>{
    if(event.isTrusted||action!=='automatic'&&action!=='compatible')void run(action);
  };
  // The LAN can close independently while this pane is open. The main
  // process still verifies both session owners before asking for consent.
  new MutationObserver(()=>{if(!panel.hidden)draw();}).observe(gameSession,{attributes:true,attributeFilter:['hidden']});
  return {
    progress,stopTest,
    useLocalKit(){
      $('adapterWarning').textContent=t(
        'VIIPER и usbip-win2 входят в комплект. Нажмите «Включить XInput» и подтвердите установку драйвера в Windows. USB-устройства могут ненадолго отключиться. Возможна перезагрузка.',
        'VIIPER and usbip-win2 are included. Choose Enable XInput and approve the driver installation in Windows. USB devices may briefly disconnect. A restart may be needed.');
    },
    refresh:()=>run('check'),
    syncCall(){if(!panel.hidden&&lastCall!==inCall())draw();}
  };
}
