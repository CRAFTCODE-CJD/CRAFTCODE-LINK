'use strict';
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('gamePanel',{
  subscribe(listener){ipcRenderer.on('play-roster',(_,model)=>listener(model));},
  act(action){return ipcRenderer.invoke('play-action',action);}
});
