'use strict';
// Run with Node. Never launch the LINK client, its preload or a user profile.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawnSync}=require('node:child_process');

const mode=process.argv[2];
assert(process.argv.length===2||(process.argv.length===3&&['--channel','--board'].includes(mode)));
const entry=mode==='--board'?'assistance-board-window.cjs':
  mode==='--channel'?'assistance-window-channel.cjs':'assistance-window-main.cjs';
const temp=fs.realpathSync(os.tmpdir());
const profile=fs.mkdtempSync(path.join(temp,'link-assist-'));
try{
  const env={...process.env,APPDATA:profile,LOCALAPPDATA:profile,XDG_CONFIG_HOME:profile,LINK_ASSIST_QA:profile};
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const run=spawnSync(require('electron'),[path.join(__dirname,entry),
    '--user-data-dir='+profile,'--disable-background-networking','--no-error-dialogs','--mute-audio'],
    {env,timeout:25000,stdio:'inherit'});
  assert.ifError(run.error);
  assert.equal(run.status,0,'Electron window isolation test failed');
}finally{
  assert.equal(path.dirname(profile),temp);
  assert.equal(fs.realpathSync(profile),profile);
  assert(!fs.lstatSync(profile).isSymbolicLink());
  fs.rmSync(profile,{recursive:true,maxRetries:10,retryDelay:100});
}
