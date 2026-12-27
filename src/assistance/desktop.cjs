'use strict';
const {execFile}=require('node:child_process');
const path=require('node:path');
const exec=require('node:util').promisify(execFile);

// The only operation launches the local Windows wizard. No remote party,
// password, file, switch or network address can be passed to Windows.
async function wizard(open,run=exec){
  const flag=open?'--assistance-open':'--assistance-check';
  const file=path.resolve(__dirname,'../../bin/link-play.exe');
  try{
    const {stdout}=await run(file,[flag],{shell:false,windowsHide:true,timeout:8500,maxBuffer:64});
    const result=stdout.trim();
    if(open?result==='opened'||result==='manual':result==='available')return result;
  }catch{}
  return 'unavailable';
}

function desktopHelp({current,focused,busy,confirm,english,launch=wizard}){
  let pending=false;
  return async function command(action){
    if(!['check','receive','give'].includes(action))return 'unavailable';
    if(pending||!focused()||busy())return 'busy';
    const contact=current();
    if(contact?.state!=='idle'||!contact.ticket||!contact.peer)return 'pair';
    const {ticket,peer}=contact;
    const valid=()=>{
      const next=current();
      return focused()&&!busy()&&next?.state==='idle'&&next.ticket===ticket&&next.peer===peer;
    };
    pending=true;
    try{
      const state=await launch(false);
      if(!valid())return 'cancelled';
      if(state!=='available'||action==='check')return state;
      const en=english(),own=action==='receive';
      const allowed=await confirm({type:'warning',title:en?'Windows Remote Assistance':'Удалённый помощник Windows',
        message:en?'Open Windows Remote Assistance?':'Открыть «Удалённый помощник Windows»?',
        detail:(own?(en?'The other person can see the entire desktop after you accept. Only allow control for a friend you trust.':
          'После вашего согласия другу будет виден весь рабочий стол. Разрешайте управление только тому, кому доверяете.'):
          (en?'Only use an invitation you expected from your friend.':'Используйте только приглашение, о котором вы заранее договорились с другом.'))+
          (en?' Windows handles this separate session. End it in Windows even if you leave the LINK call.':
            ' Сеанс проходит отдельно. Завершите его в окне помощника, даже если выйдете из звонка LINK.'),
        buttons:en?['Cancel','Open assistant']:['Отмена','Открыть помощник'],cancelId:0,defaultId:0});
      if(!allowed||!valid())return 'cancelled';
      return await launch(true);
    }catch{return 'unavailable';}
    finally{pending=false;}
  };
}
module.exports={desktopHelp,wizard};
