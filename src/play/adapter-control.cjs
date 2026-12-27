'use strict';
const path=require('node:path');
const execFile=require('node:util').promisify(require('node:child_process').execFile);
const helper=path.resolve(__dirname,'../../bin/link-play.exe');

async function nativeCheck(full=false){
  const {stdout}=await execFile(helper,[full?'--adapter-check':'--adapter-guard'],{
    shell:false,windowsHide:true,timeout:8500,maxBuffer:64
  });
  const result=stdout.trim();
  if(['protected','blocked','privilege'].includes(result))return {state:result};
  if(!full)return {state:result==='ok'?'ok':'blocked'};
  const match=/^xbox-ready (1[0-5]|[0-9])$/.exec(result);
  return match?{state:'ready',free:Number(match[1])}:{state:'untrusted'};
}

function setupPrompt(action,en,kit=false){
  if(action==='automatic'||action==='compatible'){
    const automatic=action==='automatic';
    const label=automatic?(en?'Automatic':'Автоматический'):(en?'Compatible':'Совместимый');
    const message=automatic?(en?'Reserve USB/IP for LINK on this PC?':'На этом ПК USB/IP нужен только для LINK?'):
      (en?'Restore shared use of USB/IP?':'Вернуть совместное использование USB/IP?');
    const detail=automatic?
      (en?'Windows will ask permission to install an on-demand system service. It can turn off the whole virtual controller. If any other program uses USB/IP, cancel and use Compatible. This does not guarantee anti-cheat compatibility.':
        'Windows запросит разрешение на установку системной службы с запуском по требованию. Она сможет отключать весь виртуальный контроллер. Если USB/IP нужен другим программам, отмените действие и оставьте совместимый режим. Совместимость с античитами не гарантируется.'):
      (en?'Windows will ask permission to remove the LINK power service and turn the controller back on if LINK disabled it. The shared driver will remain installed.':
        'Windows запросит разрешение на удаление службы LINK. Если LINK отключил контроллер, он будет включён снова. Общий драйвер останется установленным.');
    return {type:'warning',title:'CRAFTCODE LINK · USB/IP',message,detail,buttons:[en?'Cancel':'Отмена',label],defaultId:0,cancelId:0};
  }
  const install=action==='install',remove=action==='remove';
  const label=remove?(en?'Remove VIIPER':'Удалить VIIPER'):install?(en?'Enable XInput':'Включить XInput'):(en?'Repair':'Восстановить');
  const message=remove?(en?'Remove the LINK copy of VIIPER?':'Удалить копию VIIPER для LINK?'):
    (en?'Prepare a second controller for local co-op?':'Настроить второй геймпад для локальной игры?');
  const source=kit?(en?'LINK verifies the local VIIPER and usbip-win2 files. Windows may need the internet to verify signatures or install prerequisites.':
    'LINK проверит локальные файлы VIIPER и usbip-win2. Для проверки подписей или установки дополнительных компонентов Windows может понадобиться интернет.'):
    (en?'LINK downloads missing components from GitHub (up to 39 MiB).':'LINK загрузит недостающие компоненты с GitHub (до 39 МиБ).');
  const detail=remove?
    (en?'The shared usbip-win2 driver stays in Windows. To remove it separately, open Windows apps. Other applications may need it.':
      'Общий драйвер usbip-win2 останется в Windows. Удалить его отдельно можно через «Приложения Windows». Он может требоваться другим программам.'):
    source+(en?' Approve the usbip-win2 installer in Windows and follow its compact setup. It adds a USB/IP disconnect task at shutdown and may install Visual C++ x64. Create a restore point and finish transfers first. USB devices can briefly disconnect. Restart Windows after installation.\n\nThe controller is visible system-wide. Use only in offline games without anti-cheat. Compatibility with protected games is not guaranteed.':
      ' Подтвердите запуск установщика usbip-win2 в Windows и завершите установку «Compact». Он добавит задачу отключения USB/IP при завершении работы Windows и может установить Visual C++ x64. Создайте точку восстановления и завершите передачу файлов. USB-устройства могут ненадолго отключиться. После установки перезагрузите компьютер.\n\nГеймпад виден всей системе. Используйте его только в локальных играх без античита. Совместимость с защищёнными играми не гарантируется.');
  return {type:'warning',title:'CRAFTCODE LINK · XInput',message,detail,buttons:[en?'Cancel':'Отмена',label],defaultId:0,cancelId:0};
}

// Main window only. The overlay and remote input protocol have no capability
// to download code, supply paths, resolve a consent prompt or open Settings.
function adapterControl({enabled,focused,available,online,confirm,english,notify,openExternal,power,kit,
  probe=nativeCheck,create=require('./adapter-setup.cjs').adapterSetup}){
  let pending=null;
  const live=task=>!!task&&pending===task&&!task.cancelled;
  const hasSource=()=>!!kit||online();
  const canSetup=task=>live(task)&&enabled()&&focused()&&available()&&hasSource();
  const manager=create({openExternal,kit,progress(bytes,total){
    if(!live(pending)||!Number.isSafeInteger(total)||total<=0||total>41000000||!Number.isSafeInteger(bytes)||bytes<0||bytes>total)return;
    pending.downloading=bytes<total;
    notify({type:'play-adapter-progress',bytes,total});
  },async allowInstall(){
    const task=pending;
    if(!canSetup(task))return false;
    const guard=await probe();
    return guard.state==='ok'&&canSetup(task);
  }});
  function cancel(){
    if(pending){pending.cancelled=true;manager.cancel();}
  }
  async function run(action){
    const mode=action==='automatic'||action==='compatible';
    if(!(power&&mode)&&!['check','install','repair','remove','apps','cancel'].includes(action))return {state:'error'};
    if(!enabled())return {state:'unsupported'};
    if(action==='cancel'){
      if(!pending?.downloading)return {state:'busy'};
      cancel();return {state:'cancelled'};
    }
    const change=action!=='check',setup=action==='install'||action==='repair';
    if(pending||change&&(!focused()||!available()))return {state:'busy'};
    const task=pending={change};
    try{
      if(setup&&!hasSource())return {state:'offline'};
      if(action!=='apps'&&action!=='remove'){
        const guard=await probe();
        if(guard.state!=='ok')return guard;
      }
      if(!live(task))return {state:'cancelled'};
      if(power&&(mode||action==='remove')){
        const before=await power('check');
        if(!live(task)||!available())return {state:'cancelled'};
        if(action==='compatible'?before.mode!=='automatic':before.mode!=='compatible')return {state:'busy'};
        if(action==='automatic'&&(before.power!=='enabled'||(await manager.run('check')).state!=='ready'))return {state:'busy'};
      }
      if(!live(task)||change&&(!focused()||!available()))return {state:'cancelled'};
      if(change&&action!=='apps'&&!await confirm(setupPrompt(action,english(),!!kit)))return {state:'cancelled'};
      if(!live(task)||!enabled()||change&&!available()||setup&&!hasSource())return {state:'cancelled'};
      if(mode){
        if((await probe()).state!=='ok'||!live(task)||!focused()||!available()||!enabled())return {state:'cancelled'};
        const changed=await power(action,english());
        if(!live(task))return {state:'cancelled'};
        if(changed.state!=='ok')return {state:changed.state};
      }
      const reply=await manager.run(mode?'check':action);
      if(power&&live(task)&&['check','repair','install','remove','automatic','compatible'].includes(action)){
        Object.assign(reply,await power('check'));
        if(mode&&reply.mode!==action)return {state:'error'};
      }
      if(!live(task))return {state:'cancelled'};
      if(reply.state!=='ready')return reply;
      const verified=await probe(true);
      return live(task)?{...reply,...verified}:{state:'cancelled'};
    }catch{return {state:task.cancelled?'cancelled':'error'};}
    finally{pending=null;}
  }
  return {run,cancel,busy:()=>!!pending?.change};
}
module.exports={adapterControl,setupPrompt,nativeCheck};
