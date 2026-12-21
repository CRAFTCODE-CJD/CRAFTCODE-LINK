'use strict';
const path=require('node:path');
const {app,BrowserWindow}=require('electron');

function create(appSession, build=options=>new BrowserWindow(options)){
  const area = require('electron').screen.getPrimaryDisplay().workAreaSize;
  // Headless or disconnected displays can temporarily report a 1 × 1 work area.
  const {width, height} = area.width >= 320 && area.height >= 240 ? area : {width:1440, height:940};
  return build({
    title: 'CRAFTCODE LINK',
    icon: path.join(__dirname,'renderer','assets',process.platform==='win32'?'craftlink.ico':'craftlink.png'),
    width: Math.min(1440, width),
    height: Math.min(940, height),
    minWidth: Math.min(800, width),
    minHeight: Math.min(560, height),
    backgroundColor: '#101312',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      backgroundThrottling: false,
      devTools: !app.isPackaged,
      session: appSession,
    },
  });
}
module.exports={create};
