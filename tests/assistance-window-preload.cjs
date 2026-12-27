'use strict';
// Test-only, isolated world. No bridge or page scripts. The driver asks
// for local choices only. Peer packets never reach the renderer.
const {ipcRenderer}=require('electron');
window.addEventListener('DOMContentLoaded',()=>{
  const rows=[...document.querySelectorAll('main p')];
  const status=document.querySelector('output'),dot=document.querySelector('circle');
  let revision=0;
  ipcRenderer.on('qa-view',(_event,phase,version,{lines,point,selected})=>{
    revision=version;
    status.textContent=phase;
    rows.forEach((row,i)=>{
      row.textContent=lines[i];
      row.toggleAttribute('data-selected',selected===i);
    });
    dot.setAttribute('cx',String(point?.x??0));
    dot.setAttribute('cy',String(point?.y??0));
    dot.setAttribute('r',point?'10':'0');
  });
  ipcRenderer.on('qa-probe',async(_event,op,version)=>{
    const accepted=op==='snapshot'?null:await ipcRenderer.invoke('qa-choice',op,version??revision);
    ipcRenderer.send('qa-result',{
      accepted,revision,phase:status.textContent,lines:rows.map(row=>row.textContent),
      selected:rows.findIndex(row=>row.hasAttribute('data-selected')),
      dot:['cx','cy','r'].map(key=>Number(dot.getAttribute(key)))
    });
  });
},{once:true});
