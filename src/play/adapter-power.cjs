'use strict';
const path=require('node:path');
const {execFile,spawn}=require('node:child_process');
const execute=require('node:util').promisify(execFile);
const helper=path.resolve(__dirname,'../../bin/link-play.exe');

// Only installed, hash-pinned local code can operate the optional component.
// No remote command, PID, path or device identifier is accepted here.
async function powerMode(action,en,run=execute){
  if(!['check','automatic','compatible'].includes(action))return {state:'error'};
  const read=action==='check';
  const flag=read?'--power-state':'--'+action+'-'+(en?'en':'ru');
  try{
    const reply=await run(helper,[flag],{shell:false,windowsHide:true,maxBuffer:128,...(read?{timeout:8000}:{})});
    const result=reply.stdout.trim();
    if(read){
      const match=/^(automatic|compatible) (enabled|sleeping|busy|blocked|unsupported)$/.exec(result);
      if(!match||match[1]==='compatible'&&match[2]==='sleeping')return {mode:'compatible',power:'blocked',state:'error'};
      return {mode:match[1],power:match[2]};
    }
    return {state:['ok','busy','blocked','cancelled','untrusted'].includes(result)?result:'error'};
  }catch{return {state:'error',power:'blocked'};}
}

// No renderer or peer command maps to recovery. The installed service must
// independently prove that its former holder exited and that the enrolled
// controller was awakened by LINK and has remained idle.
async function recoverPower(run=execute){
  try{
    const reply=await run(helper,['--power-recover'],{shell:false,windowsHide:true,maxBuffer:64,timeout:11500});
    return ['skipped','done'].includes(reply.stdout.trim());
  }catch{return false;}
}

// The tray can keep a call alive after the user closes the main window.
// Stop input on an actual close, not on ordinary minimization or Alt+Tab.
function bindInputExit(window,powerMonitor,stop){
  const events=[[window,'close'],[window,'session-end'],[powerMonitor,'suspend'],[powerMonitor,'lock-screen']];
  for(const [emitter,name] of events)emitter.on(name,stop);
  window.once('closed',()=>{
    for(const [emitter,name] of events)emitter.removeListener(name,stop);
  });
}

// This handle is held across pauses, never across grants. Only an explicit
// successful end asserts native cleanup. Abnormal exits are not a release:
// only the independent dedicated-device service can recheck an orphan.
function openPower(launch=spawn){
  const child=launch(helper,['--power-hold'],{windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']});
  const ready=Promise.withResolvers(),ended=Promise.withResolvers();
  let buffer='',phase='opening',timer;
  const timeout=ms=>{
    clearTimeout(timer);
    timer=setTimeout(()=>{
      // The installed lease holder inherits this pipe directly. Killing
      // only the intermediary would leave it waiting indefinitely.
      child.stdin.destroy();
      if(child.exitCode===null)child.kill();
      phase='failed';ready.resolve(false);ended.resolve(false);
    },ms);
    timer.unref();
  };
  timeout(9000);
  const fail=()=>{
    if(phase==='failed'||phase==='closed')return;
    phase='failed';ready.resolve(false);child.stdin.destroy();timeout(1500);
  };
  for(const s of [child,child.stdin,child.stdout])s.once('error',fail);
  // A grandchild can still have stdout open after the intermediary dies,
  // delaying 'close' forever. Revoke immediately on an abnormal exit.
  child.once('exit',code=>{if(code!==0)fail();});
  child.stdout.setEncoding('ascii');
  child.stdout.on('data',chunk=>{
    if(buffer.length+chunk.length>64)return fail();
    buffer+=chunk;
    while(buffer.includes('\n')){
      const end=buffer.indexOf('\n'),line=buffer.slice(0,end).replace(/\r$/,'');
      buffer=buffer.slice(end+1);
      if(phase==='opening'&&line==='ready'){
        clearTimeout(timer);phase='held';ready.resolve(true);
      }else if(phase==='opening'&&line==='compatible')phase='shared';
      else if(phase==='ending'&&line==='done')phase='complete';
      else return fail();
    }
  });
  child.once('close',code=>{
    clearTimeout(timer);
    const ok=code===0&&!buffer&&['shared','complete'].includes(phase);
    phase=ok?'closed':'failed';ready.resolve(ok);ended.resolve(ok);
  });
  let closing;
  const finish=async confirmed=>{
    if(await ready.promise&&phase==='held'){
      phase='ending';timeout(9400);
      if(confirmed===true)child.stdin.end('released\n');
      else child.stdin.destroy();
    }
    return ended.promise;
  };
  return {ready:ready.promise,healthy:()=>phase!=='failed',finish:confirmed=>closing??=finish(confirmed)};
}
module.exports={openPower,powerMode,recoverPower,bindInputExit};
