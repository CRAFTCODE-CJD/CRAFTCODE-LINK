'use strict';
const {ipcRenderer}=require('electron');
ipcRenderer.on('cursor-dot',(_event,{x,y,name})=>{
  const arrow=document.querySelector('svg'),caption=document.querySelector('b');
  arrow.style.transform='translate('+(x-2)+'px,'+(y-2)+'px)';
  caption.textContent=name;
  caption.style.left=Math.max(0,Math.min(x+8,innerWidth-caption.offsetWidth))+'px';
  caption.style.top=Math.max(0,y+48>innerHeight?y-24:y+24)+'px';
});
