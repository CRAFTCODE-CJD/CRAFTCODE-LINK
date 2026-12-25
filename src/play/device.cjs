'use strict';
const {spawn}=require('node:child_process');
const path=require('node:path');
const {validOwner}=require('../window-sources.cjs');

// RP-07: the window-message input helper and its device/seat probes were
// removed. Only the read-only overlay/hotkey watcher remains (link-overlay.exe).
// It never sends input, window messages or remote commands to the selected window.
const overlayHelper=path.join(__dirname,'..','..','bin','link-overlay.exe');
const opts={windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']};

function watchOverlay(target,notify,launch=spawn){
  if(!validOwner(target))return null;
  const child=launch(overlayHelper,[],opts);
  let closed=false,buffer='';
  function close(){
    if(closed)return;
    closed=true;child.stdin.end();
    const timer=setTimeout(()=>{if(child.exitCode===null)child.kill();},450);
    child.once('close',()=>clearTimeout(timer));timer.unref();
  }
  function failed(){
    if(!closed){close();notify('unavailable');}
  }
  for(const emitter of [child,child.stdin,child.stdout])emitter.once('error',failed);
  child.once('close',failed);
  child.stdout.setEncoding('ascii');
  child.stdout.on('data',data=>{
    if(closed)return;
    buffer+=data;
    if(buffer.length>512)return failed();
    while(!closed&&buffer.includes('\n')){
      const at=buffer.indexOf('\n'),line=buffer.slice(0,at).trim();buffer=buffer.slice(at+1);
      const m=/^active (-?\d{1,6}) (-?\d{1,6}) (\d{1,5}) (\d{1,5})$/.exec(line);
      if(m)notify('active',m.slice(1).map(Number));
      else if(['toggle','busy','inactive'].includes(line))notify(line);
      else return failed();
    }
  });
  child.stdin.write(JSON.stringify(target)+'\n'+JSON.stringify({mode:'overlay'})+'\n');
  return {close,park(){if(!closed)child.stdin.write('p');}};
}
module.exports={watchOverlay,overlayHelper};
