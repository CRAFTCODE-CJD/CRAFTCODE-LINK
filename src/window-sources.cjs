'use strict';
const {spawn}=require('node:child_process');
const path=require('node:path');
const helper=path.join(__dirname,'..','bin','link-audio.exe');

function hwnd(id){
  const value=Number(/^window:([1-9]\d{0,9}):[01]$/.exec(id)?.[1]);
  return value>0&&value<=0xffffffff?value:0;
}
const uint=n=>Number.isInteger(n)&&n>0&&n<=0xffffffff;
function validOwner(value){
  return !!value&&uint(value.window)&&uint(value.process)&&uint(value.thread)&&
    typeof value.started==='string'&&/^[1-9]\d{0,19}$/.test(value.started);
}
function probe(windows){
  if(process.platform!=='win32')return Promise.resolve([]);
  return new Promise(resolve=>{
    const child=spawn(helper,['--inspect-windows'],{windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']});
    let result='',done=false;
    const finish=rows=>{
      if(done)return;
      done=true;clearTimeout(timer);child.stdin.destroy();
      if(child.exitCode===null)child.kill();
      resolve(rows);
    };
    const timer=setTimeout(()=>finish([]),2200);
    for(const emitter of [child,child.stdin,child.stdout])emitter.once('error',()=>finish([]));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',data=>{
      result+=data;
      if(result.length>32768)finish([]);
    });
    child.once('close',code=>{
      if(code!==0)return finish([]);
      try{finish(JSON.parse(result));}catch{finish([]);}
    });
    child.stdin.end(JSON.stringify(windows));
  });
}

// Never take a PID, thread id or creation time from a peer or the renderer.
// The selection is short-lived and stays entirely inside the main process.
async function inspectSources(ids,excluded,inspect=probe){
  const found=new Map(),map=new Map();
  for(const id of ids){
    const number=hwnd(id);
    if(number&&map.size<200)map.set(number,id);
  }
  if(!map.size)return found;
  const rows=await inspect([...map.keys()]).catch(()=>[]);
  if(!Array.isArray(rows)||rows.length>map.size)return found;
  for(const row of rows){
    if(!validOwner(row)||!map.has(row.window)||excluded.has(row.process))continue;
    const {window,process,thread,started}=row;
    found.set(map.get(window),Object.freeze({window,process,thread,started}));
  }
  return found;
}

function identical(a,b){
  return validOwner(a)&&validOwner(b)&&a.window===b.window&&a.process===b.process&&
    a.thread===b.thread&&a.started===b.started;
}
function audioPlan({withAudio,audioMode='system'},id,owners){
  if(typeof withAudio!=='boolean'||!['system','application','game','off'].includes(audioMode))return null;
  if(!withAudio)return {mode:'off',target:null};
  if(audioMode==='system')return {mode:'system',target:null};
  const target=owners.get(id);
  if(audioMode==='off'||!validOwner(target)||target.window!==hwnd(id))return null;
  return {mode:audioMode,target};
}
module.exports={audioPlan,inspectSources,identical,validOwner,helper};
