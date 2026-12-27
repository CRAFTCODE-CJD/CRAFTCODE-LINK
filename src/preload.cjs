'use strict';

const { contextBridge, ipcRenderer, webUtils, sharedTexture } = require('electron');

const invoke = (name, value) => ipcRenderer.invoke(`craftlink:${name}`, value);
// The sandbox receives a transferable VideoFrame, never a Windows handle.
const gameTokens=new Set();
const nativeFrames=typeof sharedTexture?.setSharedTextureReceiver==='function';
if(nativeFrames){
  sharedTexture.setSharedTextureReceiver(async({importedSharedTexture:texture},token)=>{
    let frame;
    try{
      if(!gameTokens.has(token))return;
      frame=texture.getVideoFrame();
      window.postMessage({kind:'link-wgc',token,frame},'*',[frame]);
      frame=null;
    }catch{
      window.postMessage({kind:'link-wgc',token,ended:true},'*');
    }finally{frame?.close();texture.release();}
  });
  ipcRenderer.on('craftlink:wgc-waiting',(_,token)=>{
    if(gameTokens.has(token))window.postMessage({kind:'link-wgc',token,waiting:true},'*');
  });
  ipcRenderer.on('craftlink:wgc-ended',(_,token)=>{
    if(gameTokens.delete(token))window.postMessage({kind:'link-wgc',token,ended:true},'*');
  });
}
const api = {
  async gameCapture(options){
    if(!nativeFrames)return false;
    const {op,token}=options;
    if(op==='stop'||op==='cancel')gameTokens.delete(token);
    if(op==='start')gameTokens.add(token);
    let ok=false;
    try{return ok=await invoke('game-capture',options);}
    finally{if(op==='start'&&!ok)gameTokens.delete(token);}
  },
  // Obtain disk paths only from actual File objects supplied by Chromium.
  // A pasted bitmap has no path and is sent as a bounded in-memory attachment.
  cancelFileCheck:id=>invoke('cancel-file-check',id),
  async offerSelectedFile(target,file,caption='',draft=null) {
    const filename=webUtils.getPathForFile(file);
    if(filename)return invoke('selected-file',{target,filename,caption,draft});
    if(file.size>8*1024**2)throw Error('CLIPBOARD_FILE_TOO_LARGE');
    return invoke('selected-file',{target,name:file.name,bytes:new Uint8Array(await file.arrayBuffer()),caption});
  },
  flushLocalPreferences: ()=>invoke('flush-local-preferences'),
  applyLanguage: ()=>invoke('apply-language'),
  setLanguage: value=>invoke('language',value),
  installRelease: ()=>invoke('install-release'),
  chatLink: options=>invoke('chat-link',options),
  releases: options=>invoke('releases',options),
  storage: options=>invoke('storage',options),
  diagnostics: options=>invoke('diagnostics',options),
  diagnosticMedia: options=>invoke('diagnostics-media',options),
  setFilePriority: value=>invoke('file-priority',value),
  setChatFileLimit:value=>invoke('chat-file-limit',value),
  waitRoomFile:bytes=>invoke('room-file-pace',bytes),
  files: options=>invoke('files',options),
  direct: options => invoke('direct',options),
  internet: options => invoke('internet', options),
  setTrayState: options => invoke('tray-state',options),
  graphicsStatus: () => invoke('graphics-status'),
  saveGraphics: value => invoke('graphics-save',value),
  restartGraphics: () => invoke('graphics-restart'),
  preferPlayback: enable => invoke('graphics-prefer-playback',enable),
  restartPlayback: enable => invoke('graphics-playback',enable),
  openBorderSettings: () => invoke('capture-border-settings'),
  recordingPrivacy: action => invoke('recording-privacy',action),
  lanCamera: (action,{room,requestId}) => invoke('lan-camera',{action,room,requestId}),
  environment: () => invoke('environment'),
  hostRoom: (options) => invoke('host-room', options),
  joinRoom: (options) => invoke('join-room', options),
  leaveRoom: () => invoke('leave-room'),
  sendSignal: (options) => invoke('send-signal', options),
  sendChat: (options) => invoke('send-chat', options),
  setPresence: (options) => invoke('set-presence', options),
  desktopHelp: action=>invoke('desktop-help',action),
  helpBoard: options=>invoke('help-board',options),
  playAdapter: action=>invoke('play-adapter',action),
  play: options=>invoke('play',options),
  streamAudio: (op,token) => invoke('stream-audio',{op,token}),
  sources: type => invoke('sources', type),
  selectSource: (options) => invoke('select-source', options),
  liveCamera: options => invoke('live-camera',options),
  libraryStream: value=>invoke('library-stream',value),
  library: options=>invoke('library',options),
  copyPhoto: bitmap => invoke('copy-photo', bitmap),
  copyText: (text) => invoke('copy-text', text),
  onEvent: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('Event callback must be a function.');
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('craftlink:event', listener);
    let subscribed = true;
    return () => {
      if (subscribed) ipcRenderer.removeListener('craftlink:event', listener);
      subscribed = false;
    };
  },
};

contextBridge.exposeInMainWorld('craftlink', Object.freeze(api));
