'use strict';
const {tr}=require('./native-language.cjs');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

// A restart for this run and the preference for future launches are separate.
// libwebrtc reads the fixed playout policy at process startup.
// Do not merge unrelated experiments or accept Chromium flags from a renderer.
const earlyTrial='WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:16/';
function playbackArgs(app,profile,enable){
  const args=app.isPackaged?[]:[app.getAppPath()];
  if(typeof profile==='string'&&/^[a-zA-Z0-9_-]{1,48}$/.test(profile))args.push('--craftlink-profile='+profile);
  if(enable===true)args.push('--force-fieldtrials='+earlyTrial);
  return args;
}

function createGraphics(app) {
  const directory = app.getPath('userData');
  const file = path.join(directory, 'graphics.json');
  let automatic = true,preferEarly=false;
  try {
    if (fs.statSync(file).size < 1024) {
      const values=JSON.parse(fs.readFileSync(file,'utf8'));
      automatic=values.automatic!==false;
      preferEarly=values.preferEarly===true;
    }
  } catch { /* Existing installations and new profiles use Chromium defaults. */ }
  const applied = automatic;
  const trial=app.commandLine.getSwitchValue?.('force-fieldtrials')||'';
  const canSwitch=(!trial||trial===earlyTrial)&&process.platform==='win32';
  if(canSwitch&&!trial&&preferEarly)app.commandLine.appendSwitch('force-fieldtrials',earlyTrial);
  const early=app.commandLine.getSwitchValue?.('force-fieldtrials')===earlyTrial;
  if (!applied) app.commandLine.appendSwitch('disable-accelerated-video-encode');
  let ready = false;
  app.on('gpu-info-update', () => { ready = true; });

  function snapshot() {
    const features = ready ? app.getGPUFeatureStatus() : {};
    return {automatic, applied, early, preferEarly, canSwitch, active: ready ? app.isHardwareAccelerationEnabled() : null,
      encode: features.video_encode || '', decode: features.video_decode || '', compositing: features.gpu_compositing || ''};
  }
  function store(value,prefer) {
    if (typeof value !== 'boolean'||typeof prefer!=='boolean') throw Error(tr('Недопустимое значение настройки.'));
    if (value !== automatic||prefer!==preferEarly) {
      fs.mkdirSync(directory, {recursive:true});
      const temp = file+'.'+randomUUID()+'.tmp';
      try {
        fs.writeFileSync(temp, JSON.stringify({automatic:value,preferEarly:prefer}), {flag:'wx', mode:0o600});
        fs.renameSync(temp, file);
      } finally { fs.rmSync(temp, {force:true}); }
      automatic = value;preferEarly=prefer;
    }
    return snapshot();
  }
  return {snapshot,set:value=>store(value,preferEarly),setPlayback:value=>{
    if(!canSwitch)throw Error(tr('Недопустимое значение настройки.'));
    return store(automatic,value);
  }};
}
module.exports = {createGraphics,playbackArgs};
