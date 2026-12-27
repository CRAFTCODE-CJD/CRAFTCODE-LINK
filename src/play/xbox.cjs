'use strict';
const {spawn}=require('node:child_process');
const path=require('node:path');
const {validOwner}=require('../window-sources.cjs');

// Read-only, local checks. Never enumerate remote controllers or pass any
// executable, flags, device ID or installation path from the renderer.
const adapter=path.join(__dirname,'..','..','bin','link-play.exe');
const failed=new Set(['xbox-untrusted','xbox-unavailable','xbox-missing','privilege','unsupported','view-only']);
function checkXbox(target,signal,launch=spawn){
  return new Promise(resolve=>{
    if(signal.aborted||!validOwner(target))return resolve(null);
    const child=launch(adapter,[],{shell:false,windowsHide:true,stdio:['pipe','pipe','ignore']});
    let done=false,text='';
    const end=result=>{
      if(done)return;
      done=true;clearTimeout(timer);signal.removeEventListener('abort',cancel);
      if(child.exitCode===null)child.kill();
      resolve(result);
    };
    const cancel=()=>end(null);
    const timer=setTimeout(cancel,4200);
    for(const io of [child,child.stdin,child.stdout])io.once('error',cancel);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{text+=chunk;if(text.length>32)cancel();});
    child.once('close',code=>{
      if(code!==0)return cancel();
      const line=text.replace(/\r?\n$/,'');
      const match=/^xbox-ready (1[0-5]|[0-9])$/.exec(line);
      end(match?{state:'ready',free:Number(match[1])}:failed.has(line)?{state:line}:null);
    });
    signal.addEventListener('abort',cancel,{once:true});
    const {window,process,thread,started}=target;
    child.stdin.end(JSON.stringify({window,process,thread,started})+'\n{"mode":"xbox-check","slot":1}\n');
  }).catch(()=>null);
}

// The probe is scoped to the currently shared window. Only successful,
// current checks enable the host's explicit system-controller offer.
function xboxPanel({check=checkXbox,now,valid}){
  let pending,last;
  function reset(){
    last=null;pending?.controller.abort();pending=null;
  }
  async function probe(target,token){
    if(!valid(target,token))return null;
    if(pending?.target===target&&pending.token===token)return pending.task;
    if(last?.target===target&&last.token===token&&now()-last.at<1000)return last.result;
    reset();
    const controller=new AbortController();
    const record=pending={controller,target,token};
    record.task=Promise.resolve().then(()=>check(target,controller.signal)).catch(()=>null).then(value=>{
      if(pending!==record||controller.signal.aborted)return null;
      pending=null;
      if(!valid(target,token))return null;
      const result=value||{state:'xbox-unavailable'};
      last={target,token,result,at:now()};
      return result;
    });
    return record.task;
  }
  return {probe,reset,canOffer(target,token){
    return valid(target,token)&&last?.target===target&&last.token===token&&
      now()-last.at<60000&&last.result.state==='ready'&&Number.isInteger(last.result.free)&&last.result.free>0&&last.result.free<=15;
  }};
}
module.exports={xboxPanel,checkXbox};
