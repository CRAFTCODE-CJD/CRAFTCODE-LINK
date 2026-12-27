'use strict';
// Real renderer + preload + recorder on a disposable account. Keep Explorer and
// system notifications closed. Nothing in this test needs a game or a driver.
const {testRuntime}=require('./electron-runtime.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const {setTimeout:pause}=require('node:timers/promises');

async function desktop(){
  const {app,dialog,Notification,shell}=require('electron');
  const temp=process.env.LINK_DIAGNOSTICS_FIXTURE;
  assert.equal(path.dirname(temp),os.tmpdir());
  app.setPath('appData',temp);
  app.getVersion=()=>require('../package.json').version;
  Notification.isSupported=()=>false;
  dialog.showErrorBox=()=>app.exit(1);
  let opened;
  shell.openPath=async folder=>{opened=folder;return '';};
  async function check(win){
    const root=await fs.realpath(app.getPath('userData'));
    const relative=path.relative(await fs.realpath(temp),root);
    assert.ok(relative&&!path.isAbsolute(relative)&&!relative.startsWith('..'));
    const folder=path.join(root,'reports','diagnostics');
    const zipFiles=async()=>(await fs.readdir(folder)).filter(f=>f.endsWith('.zip'));
    const js=code=>win.webContents.executeJavaScript(code);
    const click=id=>js('document.getElementById('+JSON.stringify(id)+').click()');
    async function until(code){
      for(let i=0;i<150;i++){if(await js(code))return;await pause(60);}
      throw Error('Timed out waiting for '+code);
    }
    const language=process.env.LINK_QA_LANG==='en'?'en':'ru';
    await until('!!document.querySelector("#diagnosticStart")?.onclick');
    if(language==='en'){
      const loaded=once(win.webContents,'did-finish-load');
      await js('const select=document.getElementById("introLanguage");select.value="en";select.dispatchEvent(new Event("change"))');
      await loaded;
      await until('!!document.querySelector("#diagnosticStart")?.onclick && document.documentElement.lang==="en"');
    }
    const fits=async()=>assert.ok(await js('[document.querySelector("#settingsDialog"),document.querySelector("#pref-diagnostics"),document.querySelector(".pref-content")].every(el=>el.scrollWidth<=el.clientWidth+1)'));
    await click('closeInternet');
    await click('settingsBtn');
    await until('document.getElementById("settingsDialog").open');
    await click('diagnosticTab');
    await until('!document.querySelector("#diagnosticStart").disabled');
    assert(await js('document.getElementById("diagnosticActivity").hidden'));
    assert.equal(await js('document.getElementById("diagnosticStart").textContent'),language==='en'?'Start recording':'Начать запись');
    if(language==='en')assert(!/[а-яё]/i.test(await js('document.getElementById("pref-diagnostics").innerText')));
    await fits();
    await click('diagnosticStart');
    await until('document.getElementById("settingsBtn").hasAttribute("data-recording")');
    await until('document.getElementById("diagnosticActivity").checkVisibility()');
    assert.equal(await js('document.getElementById("diagnosticFirstIssue").textContent'),language==='en'?'None recorded':'Нет в записи');
    assert(await js('document.getElementById("diagnosticClear").hidden'));
    await click('closeSettingsDialog');await click('settingsBtn');
    await until('document.getElementById("diagnosticMarker").checkVisibility()');
    await js('document.getElementById("diagnosticKind").value="AUDIO_ISSUE"');
    await click('diagnosticMarker');
    await until('document.getElementById("diagnosticMarkers").textContent==="1"');
    assert(await js('document.getElementById("diagnosticLastRow").hidden'));
    const first=await js('document.getElementById("diagnosticFirstIssue").textContent');
    assert.match(first,language==='en'?/^\d\d:\d\d · Marker · Audio issue$/:/^\d\d:\d\d · Отметка · Проблема со звуком$/);
    await js('document.getElementById("diagnosticKind").value="SCREEN_FROZEN"');
    await click('diagnosticMarker');
    await until('document.getElementById("diagnosticMarkers").textContent==="2"');
    assert.equal(await js('document.getElementById("diagnosticFirstIssue").textContent'),first);
    assert(await js('document.getElementById("diagnosticLastIssue").checkVisibility()'));
    assert.match(await js('document.getElementById("diagnosticLastIssue").textContent'),
      language==='en'?/Marker · Stream froze$/:/Отметка · Зависла трансляция$/);
    assert.match(await js('document.getElementById("diagnosticTransitions").textContent'),
      language==='en'?/Controls 0$/:/Управление 0$/);
    if(language==='en')assert(!/[а-яё]/i.test(await js('document.getElementById("diagnosticActivity").innerText')));
    await until('document.getElementById("diagnosticDuration").textContent!=="00:00"');
    await fits();
    const bounds=win.getBounds();win.setContentSize(800,580);await pause(150);
    await fits();win.setBounds(bounds);
    await click('diagnosticStop');
    await until('document.getElementById("diagnosticExport").checkVisibility()');
    assert.equal(await js('document.getElementById("diagnosticFirstIssue").textContent'),first);
    assert(!(await js('document.getElementById("settingsBtn").hasAttribute("data-recording")')));
    assert.equal((await zipFiles()).length,0);
    await fits();
    await click('diagnosticExport');await until('!!document.getElementById("confirmNoBtn")');
    await click('confirmNoBtn');assert.equal((await zipFiles()).length,0);
    for(let i=0;i<2;i++){
      await click('diagnosticExport');await until('!!document.getElementById("confirmYesBtn")');
      await click('confirmYesBtn');
      await until('!document.getElementById("diagnosticExport").disabled && !document.getElementById("diagnosticMessage").hidden');
      assert.equal((await zipFiles()).length,1);
    }
    await click('diagnosticOpen');await until('!document.getElementById("diagnosticOpen").disabled');
    assert.equal(path.relative(folder,await fs.realpath(opened)),'');
    await click('diagnosticClear');await until('!!document.getElementById("confirmNoBtn")');
    await click('confirmNoBtn');assert.equal((await zipFiles()).length,1);
    await click('diagnosticClear');await until('!!document.getElementById("confirmYesBtn")');
    await click('confirmYesBtn');await until('document.getElementById("diagnosticClear").hidden');
    assert(await js('document.getElementById("diagnosticActivity").hidden'));
    assert.equal(await js('document.getElementById("diagnosticLastIssue").textContent'),'');
    assert.deepEqual(await fs.readdir(folder),[]);
    await click('closeSettingsDialog');await click('networkHelpBtn');
    await until('document.getElementById("networkDialog").open');
    const query=language==='en'?'Recording diagnostics':'Запись диагностики';
    await js('const term=document.getElementById("helpSearch");term.value='+JSON.stringify(query)+';term.dispatchEvent(new Event("input"))');
    await until('document.querySelector("[data-help-topic=diagnostics]").open');
    console.log('PASS',language,'local diagnostics, marker, settings return, narrow layout, confirmed ZIP, folder, cancel, cleanup, Help');
  }
  app.on('browser-window-created',(_,win)=>{
    win.show=()=>{};win.showInactive=()=>{};win.focus=()=>{};win.hide();
    win.webContents.once('did-finish-load',()=>check(win).then(()=>app.quit()).catch(err=>{console.error(err);app.exit(1);}));
  });
  require('../src/entry.cjs');
}
async function run(){
  if(process.versions.electron)return desktop();
  for(const language of ['ru','en']){
    const temp=await fs.mkdtemp(path.join(os.tmpdir(),'link-diag-qa-'));
    try{
      const env={...process.env,LINK_QA_LANG:language,LINK_DIAGNOSTICS_FIXTURE:temp};delete env.ELECTRON_RUN_AS_NODE;
      const child=spawn(testRuntime(),[__filename,'--craftlink-profile=diagnostic-test','--mute-audio','--no-error-dialogs'],{env,windowsHide:true,stdio:'inherit'});
      const timer=setTimeout(()=>child.kill(),60000);
      try{assert.equal((await once(child,'exit'))[0],0);}finally{clearTimeout(timer);}
    }finally{
      const real=await fs.realpath(temp),stat=await fs.lstat(temp);
      assert(!stat.isSymbolicLink()&&stat.isDirectory()&&path.dirname(real)===await fs.realpath(os.tmpdir())&&path.basename(real).startsWith('link-diag-qa-'));
      await fs.rm(real,{recursive:true,force:true,maxRetries:8,retryDelay:120});
    }
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
