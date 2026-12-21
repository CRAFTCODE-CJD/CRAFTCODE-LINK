'use strict';
const {contextBridge,ipcRenderer}=require('electron');
window.addEventListener('DOMContentLoaded',()=>{
  let last=0;
  const fit=()=>{
    const content=document.querySelector('main');
    const outer=el=>{
      const style=getComputedStyle(el);
      return el.hidden?0:el.getBoundingClientRect().height+parseFloat(style.marginTop)+parseFloat(style.marginBottom);
    };
    const style=getComputedStyle(content);
    const height=Math.ceil(2+Array.from(document.querySelectorAll('header,nav,footer,#status')).reduce((n,el)=>n+outer(el),0)
      +Array.from(content.children).reduce((n,el)=>n+outer(el),0)+parseFloat(style.paddingTop)+parseFloat(style.paddingBottom));
    if(height===last)return;
    last=height;ipcRenderer.invoke('play-action',{op:'layout',height}).catch(()=>{});
  };
  new MutationObserver(()=>requestAnimationFrame(fit)).observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['hidden']});
});
contextBridge.exposeInMainWorld('gamePanel',{
  subscribe(listener){ipcRenderer.on('play-roster',(_,model)=>listener(model));},
  act(action){return ipcRenderer.invoke('play-action',action);}
});
