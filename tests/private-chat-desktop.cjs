'use strict';
const {testRuntime}=require('./electron-runtime.cjs');
// Two actual clients on a private loopback DHT. The test launcher supplies the
// bootstrap nodes, a private clipboard and separate app data before loading LINK.
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {_electron}=require(require.resolve('playwright',{paths:[__dirname,process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||__dirname]}));
const root=path.resolve(process.env.LINK_QA_APP_ROOT||path.join(__dirname,'..'));
const interfaces=[{name:'lo',family:4,address:'127.0.0.1',host:'127.0.0.1',internal:true}];
const udx=require('udx-native');
udx.prototype.networkInterfaces=()=>interfaces;
udx.prototype.watchNetworkInterfaces=()=>Object.assign(new EventEmitter(),{interfaces,destroy(){}});

async function bounded(promise,ms,label){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timed out')),ms);})]);}
  finally{clearTimeout(timer);}
}
const runningChild=child=>child.exitCode===null&&child.signalCode===null;
function waitChild(child,ms){
  if(!runningChild(child))return Promise.resolve(true);
  return new Promise(resolve=>{
    let timer;
    const finish=value=>{clearTimeout(timer);child.removeListener('exit',exited);resolve(value);};
    const exited=()=>finish(true);
    child.once('exit',exited);timer=setTimeout(()=>finish(!runningChild(child)),ms);
    if(!runningChild(child))finish(true);
  });
}
async function closeQAClient(app,launcher){
  const child=app.process(),pid=child.pid;let error;
  const closeLimit=process.env.LINK_QA_GAME_MEDIA==='1'||process.env.LINK_QA_LIBRARY_ZIP?60000:8000;
  try{await bounded(app.close(),closeLimit,'Fixture client close');}catch(e){error=e;}
  if(runningChild(child)&&!(await waitChild(child,500))){
    // Terminate only the original ChildProcess returned for this invocation's
    // own generated launcher. Never enumerate/kill by executable name or
    // touch an installed application's process or a guessed/reused PID.
    if(!Number.isSafeInteger(pid)||pid<=0||child.pid!==pid||!child.spawnargs?.includes(launcher)||
      !child.spawnargs.some(arg=>/^--craftlink-profile=(alice|boris|vera)$/.test(arg)))throw Error('Fixture client ownership could not be verified for forced cleanup');
    console.error('Fixture client did not close normally; terminating only its owned test child.');
    if(runningChild(child))child.kill();
    if(!await waitChild(child,4000))throw Error('Owned fixture client did not exit');
    error??=Error('Fixture client required forced cleanup');
  }
  return error;
}

async function run(){
  if(process.env.LINK_QA_GAME_MEDIA==='1')process.env.LINK_QA_GROUP_VOICE='1'; // reuse synthetic capture and RTC instrumentation
  const tmpParent=await fs.realpath(os.tmpdir()),temp=await fs.mkdtemp(path.join(tmpParent,'link-chat-ui-'));
  const launcher=path.join(temp,'launch.cjs');
  const apps=new Set(),errors=[];
  let turn,net;
  try{
    net=await require('hyperdht/testnet')(6);
    if(process.env.LINK_QA_TURN==='1')turn=await require('./turn-tcp-fixture.cjs')();
    await fs.writeFile(launcher,`
      // A test bootstrap failure must fail the runner instead of opening
      // an Electron error box on the user's desktop.
      process.once('uncaughtExceptionMonitor',error=>{
        process.stderr.write('Isolated LINK test main process failed: '+error.name+'\\n');
        process.exit(1);
      });
      const {app,clipboard,Notification,dialog,Tray,shell}=require('electron');
      const ownRequire=require('node:module').createRequire(${JSON.stringify(path.join(root,'package.json'))});
      if(process.env.LINK_QA_TURN==='1'){
        const {RelayClient}=ownRequire('./src/direct/relay-client.cjs');
        RelayClient.prototype.iceServers=async function(){globalThis.qaTurnRequests=(globalThis.qaTurnRequests||0)+1;return ${JSON.stringify(turn?.servers||[])};};
      }
      if(process.env.LINK_QA_LINK_MEDIA==='1'){
        const lanes=ownRequire('./src/direct/media-lane.cjs'),openLane=lanes.createMediaLane;
        const turn=ownRequire('./src/media/peer-turn.cjs'),openTurn=turn.createPeerTurn;
        globalThis.qaMediaBridges=[];globalThis.qaMediaLost=0;
        // Test-only coarse RFC 7983 datagram family counters. No payload,
        // address, port, key, credential or packet/flow identity is retained.
        globalThis.qaMediaDatagrams={sent:{},received:{}};
        const tally=(direction,packet)=>{
          if(!Buffer.isBuffer(packet)||packet.length<4||packet[0]!==1)return;
          const first=packet[3],type=first<=3?'stun':first>=20&&first<=63?'dtls':first>=128&&first<=191?'rtpFamily':'other';
          const row=globalThis.qaMediaDatagrams[direction][type]??={packets:0,bytes:0};row.packets++;row.bytes+=packet.length-3;
        };
        turn.createPeerTurn=async function(opts){const bridge=await openTurn(opts);globalThis.qaMediaBridges.push(bridge);return bridge;};
        lanes.createMediaLane=function(opts){
          const lane=openLane({...opts,onMessage:packet=>{tally('received',packet);return opts.onMessage(packet);}}),send=lane.send;let n=0;
          lane.send=packet=>{
            if(globalThis.qaMediaLossEvery && ++n%globalThis.qaMediaLossEvery===0){globalThis.qaMediaLost++;return false;}
            const accepted=send(packet);if(accepted!==false)tally('sent',packet);return accepted;
          };
          return lane;
        };
      }
      if(process.env.LINK_QA_DM_ATTACHMENTS==='1'||process.env.LINK_QA_TRANSFER_CENTER==='1'){
        const {PersonalAttachments}=ownRequire('./src/direct/personal-attachments.cjs');
        const block=PersonalAttachments.prototype.block;
        PersonalAttachments.prototype.block=async function(...args){
          if(globalThis.testFileBlockDelay)await new Promise(resolve=>setTimeout(resolve,globalThis.testFileBlockDelay));
          return block.apply(this,args);
        };
      }
      // The launcher lives outside the app package. Use the version shipped in the payload.
      app.getVersion=()=>ownRequire('./package.json').version;
      app.setPath('appData',process.env.LINK_CHAT_TEST_DATA);
      const privateDownloads=require('node:path').join(process.env.LINK_CHAT_TEST_DATA,'Downloads');
      require('node:fs').mkdirSync(privateDownloads,{recursive:true});app.setPath('downloads',privateDownloads);
      app.on('browser-window-created',(_,win)=>{
        if(process.env.LINK_QA_PLAY_OVERLAY==='1'&&!win.isFocusable()&&win.getTitle()==='LINK · Play')return;
        win.show=()=>{};win.showInactive=()=>{};win.focus=()=>{};
      });
      if(process.env.LINK_QA_PLAY_DESKTOP==='1'){
        if(process.env.LINK_QA_WGC){
          const native=ownRequire('./bin/link-wgc.node'),{start,release,stop}=native;
          const stats=globalThis.wgcMetrics={frames:0,stops:0,starts:0,leased:0};
          globalThis.wgcIdle=()=>native.idle();
          native.start=(...args)=>{
            const cb=args.pop();
            stats.starts++;
            if(process.env.LINK_QA_WGC==='off')return 0;
            return start(...args,(id,w,h,nt,us)=>{
              if(!id){stats.error=w;stats.location=h;}
              else{stats.frames++;stats.size=[w,h];stats.leased++;}
              cb(id,w,h,nt,us);
            });
          };
          native.release=id=>{stats.leased--;return release(id);};
          native.stop=()=>{stats.stops++;return stop();};
        }
        // Deliver only the toggle event in-process. The real helper must
        // first confirm the fixture is foreground and its hotkey is bound.
        if(process.env.LINK_QA_PLAY_LAUNCHER==='1'){
          // Exercise real registration. Dispatch its callback without injecting
          // keyboard events into Windows or the foreground application.
          const bridge=ownRequire('./src/play/ipc.cjs'),createIPC=bridge.playIPC;
          const launcherKey='Shift+'+String.fromCharCode(96);
          bridge.playIPC=options=>createIPC({...options,shortcut:{
            register(key,fn){
              const ok=options.shortcut.register(key,fn);
              if(ok&&key===launcherKey)globalThis.qaLauncher=fn;
              return ok;
            },
            unregister(key){
              if(key===launcherKey)globalThis.qaLauncher=null;
              options.shortcut.unregister(key);
            }
          }});
        }
        const devices=ownRequire('./src/play/device.cjs'),watch=devices.watchGame;
        devices.watchGame=(owner,receive)=>watch(owner,(kind,data)=>{
          const events=globalThis.qaPanelHistory??=[];
          events.push([Math.round(performance.now()),kind]);
          if(events.length>16)events.shift();
          globalThis.qaPanelState=kind;
          globalThis.qaToggle=kind==='active'?()=>receive('toggle'):null;
          receive(kind,data);
        });
        const main=ownRequire('./src/main-window.cjs');
        const {BrowserWindow}=require('electron');
        const create=main.create;
        main.create=appSession=>create(appSession,options=>{
          const win=new BrowserWindow({...options,webPreferences:{...options.webPreferences,offscreen:true}});
          win.webContents.setFrameRate(60);
          return win;
        });
        const {desktopCapturer}=require('electron'), getSources=desktopCapturer.getSources.bind(desktopCapturer);
        // Keep both LINK clients off the user's desktop. Emulate the second
        // PC's app focus only. Native game checks use the real foreground HWND.
        app.on('browser-window-created',(_,win)=>{
          if(!win.isFocusable())return;
          win.webContents.setBackgroundThrottling(false);
          win.isVisible=win.isFocused=()=>true;win.isMinimized=()=>false;
        });
        desktopCapturer.getSources=async options=>{
          if(!globalThis.gameWindow || options.types.join()!=='window')return [];
          const windows=await getSources({...options,thumbnailSize:{width:0,height:0}});
          const {inspectSources,identical}=ownRequire('./src/window-sources.cjs');
          const selected=windows.filter(s=>s.id.split(':')[1]===String(globalThis.gameWindow.window));
          const owners=await inspectSources(selected.map(s=>s.id),new Set());
          if(globalThis.wgcMetrics)Object.assign(globalThis.wgcMetrics,{selected:selected.length,verified:owners.size});
          return selected.filter(s=>identical(owners.get(s.id),globalThis.gameWindow));
        };
      }
      clipboard.writeText=text=>globalThis.testClipboard=text;
      globalThis.testNotifications=[];
      Notification.isSupported=()=>true;
      Notification.prototype.show=function(){globalThis.testNotifications.push(this);};
      Notification.prototype.close=function(){this.emit('close');};
      Tray.prototype.displayBalloon=()=>{};
      if(process.env.LINK_QA_NOTICE_PRIVACY==='1'){
        const {DirectService}=ownRequire('./src/direct/service.cjs'),start=DirectService.prototype.start;
        DirectService.prototype.start=function(){globalThis.qaNoticeService=this;return start.call(this);};
      }
      shell.openExternal=async url=>{globalThis.testExternal=url;};
      globalThis.testWebRequests=[];
      const updateFixture=process.env.LINK_QA_MESSENGER_FLOW==='1'?require(${JSON.stringify(path.join(__dirname,'signed-update-fixture.cjs'))}):null;
      if(updateFixture){
        const updater=ownRequire('./src/release-update.cjs'),register=updater.registerUpdates;
        updater.registerUpdates=options=>register({...options,publisherKey:updateFixture.publisherKey});
      }
      globalThis.fetch=async (url,options={})=>{
        globalThis.testWebRequests.push(String(url));
        if(String(url).startsWith('https://www.youtube.com/oembed?'))return Response.json({title:'Тестовый ролик',author_name:'Автор',thumbnail_url:'ignored'});
        if(String(url)==='https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg')return new Response(Buffer.from(globalThis.testPoster,'base64'));
        if(process.env.LINK_QA_MESSENGER_FLOW==='1'){
          const home='https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK',prefix=home+'/releases/download/v0.8.0/CRAFTCODE-LINK-0.8.0';
          const bytes=Buffer.from('MZ test bytes only');
          if(String(url)===home+'/releases/latest')return Response.redirect(home+'/releases/tag/v0.8.0',302);
          if(String(url)===prefix+'-SHA256SUMS.txt')return new Response(require('node:crypto').createHash('sha256').update(bytes).digest('hex')+'  CRAFTCODE-LINK-0.8.0-Setup-x64.exe');
          if(String(url)===prefix+'-Offline-x64.linkupdate')return updateFixture.signedPackageResponse('0.8.0',bytes);
          if(String(url)===prefix+'-Setup-x64.exe'){
            if(options.method==='HEAD')return new Response(null,{headers:{'Content-Length':String(bytes.length)}});
            globalThis.testInstallerGets=(globalThis.testInstallerGets||0)+1;return new Response(bytes);
          }
        }
        return new Response('',{status:404});
      };
      dialog.showErrorBox=(title,message)=>console.error(title,message);
      if(process.env.LINK_QA_LIBRARY_ZIP){
        const lifecycle=ownRequire('./src/library/lifecycle.cjs'),launch=lifecycle.launch;
        lifecycle.launch=async(...args)=>{
          const child=await launch(...args).catch(e=>{globalThis.launchError=[e.code,e.syscall,String(e.stack).slice(0,500)];throw e;});
          globalThis.libraryChild=child;
          return child;
        };
      }
      if(process.env.LINK_QA_DROP==='1'&&process.env.LINK_QA_FILE_CHECK==='1'){
        const storage=require('node:fs/promises'),openFile=storage.open;
        // Only a test file selected in this isolated profile reads slowly.
        storage.open=async function(name,...options){
          const file=await openFile.call(this,name,...options);
          if(name===globalThis.qaSlowSelection){
            const read=file.read;
            file.read=async function(...args){
              await new Promise(resolve=>setTimeout(resolve,35));
              return read.apply(this,args);
            };
          }
          return file;
        };
      }
      if(process.env.LINK_QA_LIBRARY_ZIP||process.env.LINK_QA_GROUPS==='1'||process.env.LINK_QA_FILE_CHECK==='1')dialog.showOpenDialog=async()=>({canceled:!globalThis.testChosenFile,filePaths:globalThis.testChosenFile?[globalThis.testChosenFile]:[]});
      if(process.env.LINK_QA_LIVE_CAMERA==='1'){
        globalThis.qaCameraAllow=false;globalThis.qaCameraPrompts=[];
        dialog.showMessageBox=async(_win,options)=>{globalThis.qaCameraPrompts.push(options);return {response:globalThis.qaCameraAllow?1:0};};
        app.on('browser-window-created',(_,win)=>{win.isVisible=()=>true;win.isMinimized=()=>false;});
      }
      if(process.env.LINK_QA_GROUP_VOICE==='1'||process.env.LINK_QA_LIVE_CAMERA==='1'||process.env.LINK_QA_MEDIA_ROUTE==='1'||process.env.LINK_QA_TURN==='1'||process.env.LINK_QA_LINK_MEDIA==='1'||process.env.LINK_QA_NOTICE_PRIVACY==='1'){
        const {desktopCapturer,nativeImage}=require('electron');
        desktopCapturer.getSources=async()=>[{id:'screen:0:0',name:'Test screen',display_id:'0',thumbnail:nativeImage.createEmpty()}];
      }
      if(process.env.LINK_QA_MESSENGER_FLOW==='1')dialog.showMessageBox=async()=>{
        globalThis.testUnexpectedNativePrompt=true;return {response:0};
      };
      if(process.env.LINK_QA_HELP==='1'||process.env.LINK_QA_STORAGE==='1'){
        // The confirmation is exercised via the actual storage IPC; automate
        // only its native modal, never open a live confirmation on the desktop.
        globalThis.qaCleanupChoice=0;globalThis.qaCleanupPrompts=[];
        dialog.showMessageBox=async(_win,options)=>{
          globalThis.qaCleanupPrompts.push({message:options.message,detail:options.detail,buttons:options.buttons,defaultId:options.defaultId,cancelId:options.cancelId});
          if(!['Удалить незавершённые загрузки на этом устройстве?','Delete unfinished downloads on this device?'].includes(options.message))return {response:0};
          return {response:globalThis.qaCleanupChoice};
        };
        const fixtureFs=require('node:fs/promises'),fixturePath=require('node:path'),{randomUUID}=require('node:crypto');
        globalThis.qaSeedPendingCleanup=async unresolved=>{
          const base=await fixtureFs.realpath(process.env.LINK_CHAT_TEST_DATA),profile=await fixtureFs.realpath(app.getPath('userData')),
            downloads=await fixtureFs.realpath(app.getPath('downloads'));
          for(const directory of [profile,downloads]){
            const relative=fixturePath.relative(base,directory);
            if(!relative||relative.startsWith('..')||fixturePath.isAbsolute(relative))throw Error('Storage QA requires a private fixture root');
          }
          const {PartialJournal}=ownRequire('./src/files/partial-journal.cjs');
          const {fileIdentity}=ownRequire('./src/files/saved-download.cjs');
          globalThis.qaCleanupChoice=0;globalThis.qaCleanupPrompts=[];
          const journal=new PartialJournal(profile),id=randomUUID(),room='QA-cleanup-'+id,dir=fixturePath.join(downloads,'CRAFTCODE LINK',room);
          await fixtureFs.mkdir(dir,{recursive:true});
          const part=fixturePath.join(dir,'.link-'+id+'.part'),complete=fixturePath.join(dir,'completed.bin'),unrelated=fixturePath.join(dir,'.link-'+randomUUID()+'.part');
          await fixtureFs.writeFile(part,'owned unfinished');await fixtureFs.writeFile(complete,'completed fixture');await fixtureFs.writeFile(unrelated,'unrelated fixture');
          await journal.track(id,downloads,room,fileIdentity(await fixtureFs.stat(part,{bigint:true})),true);
          globalThis.qaCleanupFiles={part,complete,unrelated,receipt:fixturePath.join(journal.dir,id+'.json')};
          if(unresolved){
            const unknown=fixturePath.join(journal.dir,'unresolved.json');await fixtureFs.writeFile(unknown,'unrecognized fixture');globalThis.qaCleanupFiles.unknown=unknown;
          }
        };
        globalThis.qaPendingCleanupFiles=async()=>{
          const result={};for(const [kind,file] of Object.entries(globalThis.qaCleanupFiles)){
            try{result[kind]=await fixtureFs.readFile(file,'utf8');}
            catch(error){if(error.code!=='ENOENT')throw error;result[kind]=null;}
          }
          return result;
        };
      }
      globalThis.seedChatHistory=count=>{
        const {ProfileStore,publicCard}=ownRequire('./src/direct/identity.cjs');
        const {randomUUID}=require('node:crypto');
        const store=new ProfileStore(app.getPath('userData'),require('electron').safeStorage);
        const profile=store.read(),contact=profile.friends[0],history=store.chatHistory;
        history.open(publicCard(profile));
        try{
          for(let i=1;i<=count;i++){
            const uid=randomUUID(),epoch=contact.chatKey||String(contact.added);
            history.enqueue(contact.id,epoch,uid,'История '+i+' · '+'текст '.repeat(70));
            const row=history.oldest(contact.id,epoch);
            if(!history.acknowledge(contact.id,epoch,uid,row.seq))throw Error('Could not seed history');
          }
          return history.stats().bytes;
        }finally{history.close();}
      };
      const udx=ownRequire('udx-native'), interfaces=${JSON.stringify(interfaces)};
      udx.prototype.networkInterfaces=()=>interfaces;
      udx.prototype.watchNetworkInterfaces=()=>Object.assign(new (require('node:events').EventEmitter)(),{interfaces,destroy(){}});
      const DHT=ownRequire('hyperdht'),{Networks}=ownRequire('./src/direct/networks.cjs');
      if(process.env.LINK_QA_MEDIA_ROUTE==='1'){
        // Inject only an anonymous route-table hint at the existing observer
        // boundary. The production 3s poll still calls the real main-process
        // and renderer paths; never modify a route, interface or VPN setting.
        const {InterfaceObserver}=ownRequire('./src/core/interface-observer.cjs'),poll=InterfaceObserver.prototype.poll;
        globalThis.qaNativeRouteHints=0;globalThis.qaNativeRouteConsumed=0;
        InterfaceObserver.prototype.poll=function(){
          if(this.session&&globalThis.qaNativeRouteHints>0){this.routeHint=true;globalThis.qaNativeRouteHints--;globalThis.qaNativeRouteConsumed++;}
          return poll.call(this);
        };
        const {DirectService}=ownRequire('./src/direct/service.cjs'),start=DirectService.prototype.start;
        DirectService.prototype.start=function(){globalThis.qaControlService=this;return start.apply(this,arguments);};
      }
      const publish=Networks.prototype.publishDht;
      Networks.prototype.publishDht=function(epoch){
        if(process.env.LINK_QA_MEDIA_ROUTE==='1')globalThis.qaNetworks=this;
        this.dhtFactory=()=>new DHT({bootstrap:${JSON.stringify(net.bootstrap)},host:process.env.LINK_CHAT_TEST_IP,firewalled:false,ephemeral:true});
        return publish.call(this,epoch);
      };
      ownRequire('./src/entry.cjs');
    `);
    async function open(id){
      const address={alice:'127.0.0.2',boris:'127.0.0.3',vera:'127.0.0.4'}[id];
      assert(address,'unknown isolated test profile');
      const base=path.join(temp,id); await fs.mkdir(base,{recursive:true});
      const app=await _electron.launch({executablePath:testRuntime(),
        args:[launcher,...(id===(process.env.LINK_QA_PLAY_TRIO==='1'?'vera':process.env.LINK_QA_PLAY_HANDOFF==='1'?'alice':'boris')&&process.env.LINK_QA_PLAY_EARLY==='1'?require('../src/graphics.cjs').playbackArgs({isPackaged:true},null,true):[]),'--mute-audio','--no-error-dialogs',...(process.env.LINK_QA_LINK_MEDIA==='1'?[]:['--allow-loopback-in-peer-connection']),...(process.env.LINK_QA_PLAY_DESKTOP==='1'?['--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows']:['--use-fake-device-for-media-stream',...(process.env.LINK_QA_LIVE_CAMERA==='1'?[]:['--use-fake-ui-for-media-stream'])]),'--craftlink-profile='+id],
        env:{...process.env,...(process.env.LINK_QA_LIBRARY_ZIP||process.env.LINK_QA_GAME_MEDIA==='1'?{APPDATA:base,LOCALAPPDATA:base}:{}),LINK_CHAT_TEST_DATA:base,LINK_CHAT_TEST_IP:address,XDG_CONFIG_HOME:base}});
      apps.add(app);
      if(process.env.LINK_QA_PLAY_DESKTOP==='1')app.process().stderr?.on('data',data=>{if(String(data).includes('Isolated LINK test main process failed:'))console.error('Isolated play launcher failed');});
      if(process.env.LINK_QA_LIVE_CAMERA==='1')app.process().stderr?.on('data',chunk=>process.stderr.write(chunk));
      const page=await app.firstWindow(); page.setDefaultTimeout(25000);
      page.on('pageerror',err=>errors.push(String(err)));
      const data=await app.evaluate(({app})=>app.getPath('userData'));
      assert(data.startsWith(base+path.sep),'profile must be private to this test');
      const cdp=await page.context().newCDPSession(page);
      await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:true});
      await page.setViewportSize({width:1440,height:900});
      if(process.env.LINK_QA_ROOM_CONTROLS==='1'||process.env.LINK_QA_GROUP_VOICE==='1'||process.env.LINK_QA_LIVE_CAMERA==='1'||process.env.LINK_QA_BOARD==='1'){
        await page.waitForFunction(()=>!!document.querySelector('#bookQuery')?.oninput);
        await page.waitForLoadState('load');
        await page.addInitScript(process.env.LINK_QA_LIVE_CAMERA==='1'?require('./live-camera-desktop.cjs').instrument:require('./room-controls-desktop.cjs').instrument);
        if(process.env.LINK_QA_GROUP_VOICE==='1')await page.addInitScript(require('./group-voice-desktop.cjs').screen);
        await page.reload();
      }
      try{
        await page.waitForFunction(()=>window.craftlink && (!!document.querySelector('#startDirect')?.onclick || !!document.querySelector('#bookQuery')?.oninput));
      }catch(error){throw Error('Profile UI did not start. '+errors.join('\n'),{cause:error});}
      return {app,page,base,cdp};
    }
    async function create(client,name){
      await client.page.click('#startDirect'); await client.page.fill('#directName',name);
      await client.page.click('#directCreateForm button');
      await client.page.waitForFunction(()=>document.querySelector('#profileLabel').textContent!== 'Войти' && !document.querySelector('#directDialog').open);
    }
    const a=await open('alice');
    if(process.env.LINK_QA_HELP_SINGLE==='1'){
      assert.equal(process.env.LINK_QA_HELP,'1','single-profile Help requires the ordinary Help instrumentation');
      await create(a,'Анна');
      await require('./help-desktop.cjs')({a,single:true});
      assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_STORAGE==='1'){
      await create(a,'Анна');
      await a.page.click('#navFriends'); await a.page.click('#welcomeSkip');
      const check=require('./storage-controls-desktop.cjs');
      await check(a,false);
      // Exercise the block with a real independent Game LAN session, but do
      // not enable the Windows adapter; switch only UI language and proceed.
      await a.page.click('#navGame');await a.page.fill('#gameTitle','Вечерний матч');await a.page.click('#gameCreate button');
      await a.page.waitForFunction(()=>document.querySelector('#gameLobby').hidden===true);
      const state=()=>a.page.evaluate(()=>window.craftlink.direct({op:'state'}));
      const game=(await state()).game;
      assert(game.room,'fixture must have a real independent Game LAN room');
      assert(!['ready','starting'].includes(game.network.phase),'fixture must never enable the Windows adapter');
      await a.page.click('#settingsBtn');await a.page.click('#settingsDialog [data-pane=profile]');
      await a.page.selectOption('#displayLanguage','en');await a.page.waitForFunction(()=>document.documentElement.lang==='en');
      await a.page.waitForFunction(async()=>!!(await window.craftlink.direct({op:'state'})).game.room);
      await check(a,true);
      const after=(await state()).game;assert(!after.room);assert(!['ready','starting'].includes(after.network.phase));
      assert.deepEqual(errors,[]);console.log('PASS one isolated desktop client, no Windows adapter started.');return;
    }
    let b=await open('boris');
    const playTrio=process.env.LINK_QA_PLAY_DESKTOP==='1'&&process.env.LINK_QA_PLAY_TRIO==='1';
    await create(a,playTrio?'Алиса':'Анна'); await create(b,'Борис');
    await b.page.click('#bookCopy');
    const card=await b.app.evaluate(()=>globalThis.testClipboard);
    assert.match(card,/^CCF1:/);
    await a.page.click('#linkFriends'); await a.page.fill('#directCode',card); await a.page.click('#sendCardRequest');
    await b.page.click('#navRequests');
    if(process.env.LINK_QA_FRIEND_ACTIONS==='1'){
      await b.page.locator('#inRequests').getByRole('button',{name:'Принять',exact:true}).waitFor({timeout:65000});
      await a.page.locator('#outRequests').getByRole('button',{name:'Отменить заявку'}).click();
      await a.page.click('#confirmNoBtn');
      await a.page.locator('#outRequests').getByRole('button',{name:'Отменить заявку'}).click();
      await a.page.click('#confirmYesBtn');
      await b.page.locator('#inRequests .contact-card').waitFor({state:'detached'});
      await a.page.click('#contextAddFriend');await a.page.fill('#directCode',card);await a.page.click('#sendCardRequest');
    }
    // A new profile must finish publishing to the private DHT before its first request arrives.
    await b.page.locator('#inRequests').getByRole('button',{name:'Принять',exact:true}).click({timeout:65000});
    await a.page.click('#navFriends');
    await a.page.locator('#workspaceContacts .open-person-chat').click();
    await a.page.waitForFunction(()=>document.querySelector('#dmTitle').textContent==='Борис' && !document.querySelector('#dmInput').disabled);
    if(process.env.LINK_QA_BOARD==='1'){
      await require('./board-desktop.cjs')({a,b,errors,root});
      assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_FRIEND_ACTIONS==='1'){
      await a.page.click('#navFriends');
      const quick=a.page.locator('#quickPeople [data-person]').first();
      await quick.focus();await a.page.keyboard.press('Shift+F10');
      const remove=a.page.locator('#contactChoices').getByRole('button',{name:'Удалить из друзей',exact:true});
      await remove.click();await a.page.click('#confirmNoBtn');
      await quick.click();
      await a.page.locator('#dmList .dm-entry').first().click({button:'right'});await remove.waitFor();await a.page.click('#closeContactActions');
      await a.page.locator('#dmProfileActions').click();await remove.waitFor();await a.page.click('#closeContactActions');
      await a.page.click('#dmActions summary');await a.page.click('#dmRemoveFriend');
      assert.match(await a.page.locator('#confirmActionDetail').innerText(),/переписка и очередь отправки/);
      await a.page.click('#confirmYesBtn');await a.page.locator('#dmIdle').waitFor();
      assert.equal(await a.page.locator('#dmList .dm-entry').count(),0);
      assert.deepEqual(errors,[]);console.log('PASS real private network: send, cancel on both PCs, send again, accept; sidebar keyboard, DM list, profile and DM menu, remove confirmed.');return;
    }
    if(process.env.LINK_QA_PLAY_DESKTOP==='1'){
      if(playTrio)await require('./play-trio-desktop.cjs')({a,b,open,create,bounded});
      else await require('./play-desktop.cjs')(a,b);
      assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_LIBRARY_ZIP){
      await require('./library-desktop.cjs')(a,b);assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_GAME_MEDIA==='1'){
      await require('./game-media-desktop.cjs')({a,b});assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_COMPOSER==='1'){
      await require('./composer-design-desktop.cjs')(a,b);assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_MEDIA_ROUTE==='1'){
      await require('./direct-media-route-desktop.cjs')(a,b);assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_TURN==='1'){
      await require('./automatic-turn-desktop.cjs')(a,b);assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_LINK_MEDIA_ROOM==='1'){
      assert.equal(process.env.LINK_QA_LINK_MEDIA,'1','room media QA requires the isolated bridge instrumentation');
      await require('./link-media-room-desktop.cjs')({a,b,open,create});assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_LINK_MEDIA==='1'){
      await require('./link-media-desktop.cjs')(a,b);assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_HELP==='1'){
      await require('./help-desktop.cjs')({a,b});assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_NOTICE_PRIVACY==='1'){
      await require('./notice-privacy-desktop.cjs')({a,b});assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_LIVE_CAMERA==='1'){
      await require('./live-camera-desktop.cjs').run({a,b,open,create});assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_GROUPS==='1'||process.env.LINK_QA_GROUP_VOICE==='1'){
      const suite=process.env.LINK_QA_GROUPS==='1'?'./group-desktop.cjs':'./group-voice-desktop.cjs';
      await require(suite).run({a,b,open,create,apps});
      assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_ROOM_CONTROLS==='1'||process.env.LINK_QA_ROOM_INVITE==='1'){
      await require('./room-controls-desktop.cjs').run({a,b,open,create,apps});
      assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_MESSENGER_FLOW==='1'){
      await require('./messenger-flow.cjs')({a,b});
      assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_DROP==='1'){
      await require('./chat-drop-desktop.cjs')({a,b});assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_IDENTITY==='1'){
      await require('./identity-verification-desktop.cjs')({a,b});
      assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_DM_REPLIES==='1'){
      await require('./chat-replies-desktop.cjs')({a,b});
      assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_LAN_CHAT==='1'){
      await require('./lan-chat-desktop.cjs')({a,b});assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_LAN_INVITES==='1'){
      await require('./lan-invites-desktop.cjs')({a,b,open,create});assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_STORAGE_DOWNLOADS==='1'){
      await require('./storage-download-desktop.cjs')({a,b});assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_DM_ATTACHMENTS==='1'){
      await require('./private-attachment-desktop.cjs')({a,b});
      assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_MISSED_CALLS==='1'){
      await b.page.click('#navFriends');
      await a.page.click('#dmCall');
      await b.page.locator('#peerAccept').waitFor();
      await a.page.click('#peerReject');
      await b.page.locator('#peerCallDialog').waitFor({state:'hidden'});
      await b.page.locator('#dmBadge').waitFor();
      assert.equal(await b.page.locator('#dmBadge').innerText(),'1');
      await b.page.click('#navChats');
      await b.page.locator('#dmList .dm-entry').first().click();
      const missed=b.page.locator('#dmLog .dm-missed-call');
      await missed.waitFor();assert.equal(await missed.count(),1);
      assert.match(await missed.innerText(),/Пропущенный вызов/);
      assert(await missed.locator('time').getAttribute('datetime'));
      await missed.getByRole('button',{name:'Перезвонить'}).press('Enter');
      await a.page.locator('#peerAccept').waitFor();
      await a.page.click('#peerReject');
      await b.page.locator('#peerCallDialog').waitFor({state:'hidden'});
      assert.equal(await a.page.locator('#dmLog .dm-missed-call').count(),0);
      assert.equal(await missed.count(),1);
      assert.deepEqual(errors,[]);
      console.log('PASS missed call and keyboard callback on two isolated LINK clients, decline excluded');
      return;
    }
    if(process.env.LINK_QA_TRANSFER_CENTER==='1'){
      await require('./transfer-center-desktop.cjs')({a,b});
      assert.deepEqual(errors,[]);return;
    }
    function observeChimes(page){return page.evaluate(()=>{
      window.testChimes=0;
      const play=HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play=function(){
        if(this.src.endsWith('/message.wav'))window.testChimes++;
        return play.call(this);
      };
    });}
    for(const client of [a,b])await observeChimes(client.page);
    // The test windows are kept off the user's desktop. Model native focus only
    // for the foreground conversation, then exercise an actual hidden recipient.
    await a.app.evaluate(({BrowserWindow})=>{
      const win=BrowserWindow.getAllWindows()[0];win.isVisible=win.isFocused=()=>true;
    });
    await a.page.fill('#dmInput','Завтра в восемь?'); await a.page.press('#dmInput','Enter');
    await a.page.locator('#dmLog').getByText('Доставлено',{exact:true}).waitFor();
    await b.page.waitForFunction(()=>document.querySelector('#dmBadge').textContent==='1' && document.querySelector('#messagesPage').hidden);
    assert.equal(await b.page.evaluate(()=>window.testChimes),1);
    assert.equal(await a.page.locator('#dmLog [data-state=read]').count(),0);
    await b.app.evaluate(({BrowserWindow})=>{
      const win=BrowserWindow.getAllWindows()[0];win.isVisible=win.isFocused=()=>true;
    });
    await b.page.click('#quickPeople button');
    await b.page.locator('#dmLog').getByText('Завтра в восемь?',{exact:true}).waitFor();
    await b.page.waitForFunction(()=>document.querySelector('#dmBadge').hidden);
    await a.page.locator('#dmLog [data-state=read][aria-label="Прочитано"]').waitFor();
    await b.page.fill('#dmInput','Да, до встречи');await b.page.click('#dmEmoji summary');await b.page.locator('#dmEmoji').getByRole('button',{name:'👍',exact:true}).click();
    await b.page.click('#dmSend');
    await a.page.locator('#dmLog').getByText('Да, до встречи👍',{exact:true}).waitFor();
    assert.equal(await a.page.evaluate(()=>window.testChimes),0,'a focused conversation does not chime');
    assert.equal(await b.page.evaluate(()=>window.testChimes),1,'sending a reply does not chime');
    await a.page.getByRole('button',{name:'Поиск в переписке'}).click();
    await a.page.fill('#dmFindQuery','до встречи');
    await a.page.press('#dmFindQuery','Enter');
    await a.page.locator('#dmFindResults button').filter({hasText:'Да, до встречи'}).waitFor();
    await a.page.press('#dmFindQuery','Escape');
    await a.page.locator('#dmFindDialog').waitFor({state:'hidden'});
    assert.equal(await a.page.locator('#dmFindQuery').inputValue(),'');
    assert.equal(await a.page.locator('#dmFindResults li').count(),0);
    const shots=process.env.LINK_VISUAL_DIR;
    if(shots){await fs.mkdir(shots,{recursive:true});await a.page.screenshot({path:path.join(shots,'private-chat.png')});}
    await a.page.setViewportSize({width:740,height:560});
    assert(await a.page.locator('#dmBack').isVisible());
    assert(await a.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await a.page.click('#dmBack');await a.page.locator('#dmList button').click();
    await a.page.locator('#dmLog').getByText('Завтра в восемь?',{exact:true}).waitFor();
    await b.page.evaluate(()=>localStorage.setItem('craftcode.language','en'));
    await b.app.close(); apps.delete(b.app);
    await a.page.waitForFunction(()=>{
      const status=document.querySelector('#dmPresence').textContent;
      return status.startsWith('Последний раз в сети · ') && /\d/.test(status) &&
        document.querySelector('#dmProfileStatus').textContent===status;
    });
    await a.page.fill('#dmInput','До связи');await a.page.press('#dmInput','Enter');
    await a.page.locator('#dmLog').getByText('Ожидает доставки',{exact:true}).waitFor();
    b=await open('boris');await b.page.click('#navChats');await b.page.locator('#dmList button').click();
    assert.equal(await b.page.locator('html').getAttribute('lang'),'en');
    assert.equal(await b.page.locator('#dmEarlier').textContent(),'Earlier messages');
    for(const msg of ['Завтра в восемь?','Да, до встречи👍','До связи'])await b.page.locator('#dmLog').getByText(msg,{exact:true}).waitFor();
    assert.equal(await b.page.locator('#dmLog .link-chat-message').count(),3);
    await b.page.click('#dmActions summary');await b.page.click('#dmClear');await b.page.click('#confirmNoBtn');
    assert.equal(await b.page.locator('#dmLog .link-chat-message').count(),3);
    await b.page.click('#dmActions summary');await b.page.click('#dmClear');await b.page.click('#confirmYesBtn');
    await b.page.waitForFunction(()=>!document.querySelector('#dmLog').childElementCount);
    assert.equal(await a.page.locator('#dmLog .link-chat-message').count(),3);
    await a.page.setViewportSize({width:1440,height:900});
    await a.page.click('#dmStorage summary');await a.page.click('#dmClearAll');await a.page.click('#confirmYesBtn');
    await a.page.waitForFunction(()=>!document.querySelector('#dmLog').childElementCount);
    // Exercise paging and physical cleanup with a populated temporary local history.
    const populated=await b.app.evaluate(()=>globalThis.seedChatHistory(265));
    await b.app.close();apps.delete(b.app);b=await open('boris');
    await b.page.click('#navChats');await b.page.locator('#dmList button').click();
    const body=b.page.locator('#dmLog .link-chat-body');
    await body.filter({hasText:'История 265 ·'}).waitFor();
    assert.equal(await body.count(),128);
    const fetches=await b.app.evaluate(()=>globalThis.testWebRequests.length);
    await b.page.getByRole('button',{name:'Search conversation'}).click();
    await b.page.fill('#dmFindQuery','История 1 ·');
    await b.page.press('#dmFindQuery','Enter');
    const result=b.page.locator('#dmFindResults button').filter({hasText:'История 1 ·'});
    await result.waitFor();
    assert.equal(await b.page.locator('#dmFindResults li').count(),1);
    await result.click();
    const highlighted=b.page.locator('#dmLog .dm-search-hit');
    await highlighted.waitFor();
    assert.match(await highlighted.textContent(),/История 1 ·/);
    assert(await highlighted.evaluate(row=>document.activeElement===row));
    assert(await b.page.locator('#dmLater').isVisible());
    await b.page.click('#dmLatest');await body.filter({hasText:'История 265 ·'}).waitFor();
    await b.page.focus('#dmInput');await b.page.press('#dmInput','Control+f');
    await b.page.fill('#dmFindQuery','История');
    await b.page.press('#dmFindQuery','Enter');
    await b.page.waitForFunction(()=>document.querySelectorAll('#dmFindResults li').length===24);
    const newResults=await b.page.locator('#dmFindResults li').allTextContents();
    await b.page.click('#dmFindMore');
    await b.page.waitForFunction(()=>document.querySelectorAll('#dmFindResults li').length===24);
    const olderResults=await b.page.locator('#dmFindResults li').allTextContents();
    assert(olderResults.every(row=>!newResults.includes(row)));
    await b.page.press('#dmFindQuery','Escape');
    await b.page.locator('#dmFindDialog').waitFor({state:'hidden'});
    assert.equal(await b.page.locator('#dmFindQuery').inputValue(),'');
    assert.equal(await b.app.evaluate(()=>globalThis.testWebRequests.length),fetches);
    console.log('PASS local RU/EN conversation search, bounded older result pages, literal text, keyboard shortcut, jump/focus to a message older than the loaded 128 rows, and no new web requests.');
    await b.page.click('#dmEarlier');await body.filter({hasText:'История 10 ·'}).waitFor();
    await b.page.click('#dmEarlier');await body.filter({hasText:'История 1 ·'}).waitFor();
    assert.equal(await body.count(),9);
    await b.page.click('#dmLater');await body.filter({hasText:'История 137 ·'}).waitFor();
    await b.page.click('#dmEarlier');await body.filter({hasText:'История 1 ·'}).waitFor();
    await b.page.click('#dmLatest');await body.filter({hasText:'История 265 ·'}).waitFor();
    // A clear on the active profile must also invalidate open search excerpts,
    // not only the currently loaded history. Use the same local IPC action.
    await b.page.click('#dmFind');await b.page.fill('#dmFindQuery','История');
    await b.page.press('#dmFindQuery','Enter');await b.page.waitForFunction(()=>document.querySelectorAll('#dmFindResults li').length===24);
    await b.page.evaluate(async()=>{
      const state=await window.craftlink.direct({op:'state'});
      await window.craftlink.direct({op:'chat-clear-all',profileId:state.me.id});
    });
    await b.page.waitForFunction(()=>!document.querySelector('#dmLog').childElementCount);
    await b.page.waitForFunction(()=>!document.querySelector('#dmFindDialog').open&&document.querySelector('#dmFindQuery').value===''&&!document.querySelector('#dmFindResults').childElementCount);
    await b.page.click('#dmFind');await b.page.fill('#dmFindQuery','История');await b.page.press('#dmFindQuery','Enter');
    await b.page.waitForFunction(()=>document.querySelector('#dmFindStatus').textContent==='No matches found.');
    await b.page.press('#dmFindQuery','Escape');
    const remaining=await b.page.evaluate(async()=>(await window.craftlink.direct({op:'state'})).chatStorage);
    assert.equal(remaining.messages,0);assert(remaining.bytes<populated);
    await observeChimes(b.page);
    await b.cdp.send('Emulation.setFocusEmulationEnabled',{enabled:false});
    assert.equal(await b.app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isVisible()),false);
    await a.page.fill('#dmInput','Сообщение в фоне');await a.page.press('#dmInput','Enter');
    await b.page.waitForFunction(()=>window.testChimes===1);
    await b.page.waitForFunction(()=>!document.querySelector('#dmBadge').hidden);
    console.log('PASS one message sound with the same DM open in a hidden Electron window.');
    console.log('PASS English interface, 265 saved messages / three pages, local disk bytes before and after clearing:',populated,remaining.bytes);
    assert.deepEqual(errors,[]);
    console.log('PASS two isolated Electron clients: card and friendship, contact and quick access open chat, unread without stealing focus, text and emoji, durable delivery, narrow navigation, offline queue and restart, local clear/cancel/clear-all.');
  }catch(error){
    // Report the actual failed test immediately, even if a renderer cannot
    // acknowledge its subsequent shutdown on a memory-constrained runner.
    console.error('DESKTOP FIXTURE FAILED:',error.message);throw error;
  }finally{
    const closed=await Promise.allSettled([...apps].map(app=>closeQAClient(app,launcher)));
    const networking=await Promise.allSettled([bounded(Promise.resolve().then(()=>turn?.close()),8000,'Fixture TURN close'),
      bounded(Promise.resolve().then(()=>net?.destroy()),8000,'Fixture DHT close')]);
    const failures=[...closed,...networking].filter(result=>result.status==='rejected');
    if(failures.length&&[...apps].some(app=>runningChild(app.process())))throw Error('Fixture teardown incomplete: '+failures.map(result=>result.reason?.message||'unknown cleanup error').join('; '));
    // Remove only this invocation's verified temporary profile root. Do not
    // follow a replacement directory link or infer anything from nearby names.
    const actual=await fs.realpath(temp),stat=await fs.lstat(temp);
    assert(!stat.isSymbolicLink()&&stat.isDirectory()&&path.dirname(actual)===tmpParent&&actual===temp&&path.basename(actual).startsWith('link-chat-ui-'));
    await fs.rm(actual,{recursive:true,force:true,maxRetries:5,retryDelay:180});
    if(failures.length)throw Error('Fixture teardown incomplete: '+failures.map(result=>result.reason?.message||'unknown cleanup error').join('; '));
    const abnormal=closed.filter(result=>result.status==='fulfilled'&&result.value);
    if(abnormal.length)throw Error('Fixture teardown required recovery: '+abnormal.map(result=>result.value.message).join('; '));
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
