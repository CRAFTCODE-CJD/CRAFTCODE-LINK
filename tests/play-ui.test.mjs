import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {panelAccess,permissionChips,hotkeyLabel,hotkeyFromEvent,overlayFallbackKey,PLAY_HOTKEY_PRESETS,stateText,systemInputErrorMessage,backendFailureText,deviceHostReconnectMessage} from '../src/renderer/play-panel.mjs';
import {guideSteps,helpTopics} from '../src/renderer/help-content.mjs';
import {filterKeyboardEvent} from '../src/play/input-profiles.cjs';
import {PlayWire,PLAY_WIRE_V1,PLAY_WIRE_V2,playLabel,playLabelV2,playChannelId,isPlayChannelId} from '../src/renderer/play-wire.mjs';

const require=createRequire(import.meta.url);
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const {playIPC,normalizeHotkey,modePermissions,projectV2Status,DEFAULT_PLAY_HOTKEY}=require('../src/play/ipc.cjs');
const {PlayCoordinator,ManualClock}=require('../src/play/model/index.cjs');
const {panelModel}=require('../src/play/overlay.cjs');
const en=require('../src/renderer/l10n/en.json');
const target={window:4,process:5,thread:6,started:'7'};
const channel='11111111-1111-4111-8111-111111111111';

function hotkeyRig({overlay=undefined,role='host'}={}){
  const keys=new Map(),taken=new Set(),events=[],notes=[];
  let handler;
  const adapter=playIPC({
    handle:(_,fn)=>handler=fn,
    route:peer=>peer==='guest'?{room:{},link:{card:{id:'host-card',device:'dev-host'}},wire:{},role}:null,
    now:()=>500, focused:()=>true,
    shortcut:{
      register:(accel,fn)=>{if(taken.has(accel))return false;keys.set(accel,fn);return true;},
      unregister:accel=>{keys.delete(accel);},
    },
    emit:event=>{if(event.snapshot)notes.push(event.snapshot);else events.push(event);},
    overlay,
  });
  return {adapter,keys,taken,events,notes,raw:value=>handler(value)};
}

test('U02: configurable panel hotkey validates accelerators and reports conflicts without starting a stream',()=>{
  assert.equal(DEFAULT_PLAY_HOTKEY,'Shift+`');
  assert.equal(normalizeHotkey('Shift+`'),'Shift+`');
  assert.equal(normalizeHotkey('Shift+Backquote'),'Shift+`');
  assert.equal(normalizeHotkey('ctrl+alt+p'),'Control+Alt+P');
  assert.equal(normalizeHotkey('Shift+~'),'Shift+~');
  assert.equal(normalizeHotkey('Control+Alt+G'),'Control+Alt+G');
  for(const invalid of ['Control+Shift+F9','Alt+F4','A','Shift+Tab','Alt+Tab','Super+L','Shift+Ё','Control++P','',null,42,'Control+Alt+Pressing']){
    assert.equal(normalizeHotkey(invalid),null,String(invalid));
  }
  const rig=hotkeyRig();
  const initial=rig.raw({op:'hotkey'});
  assert.equal(initial.ok,true);assert.equal(initial.accelerator,'Shift+`');assert.equal(initial.reason,'ok');
  assert(rig.keys.has('Shift+`'));
  // Pressing the global shortcut only asks the renderer to toggle the panel.
  rig.keys.get('Shift+`')();
  assert.deepEqual(rig.events.at(-1),{type:'play-hotkey'});
  const status=rig.raw({op:'status'});
  assert.equal(status.sharing,false);assert.equal(status.hotkey.registered,true);
  assert.deepEqual(status.protocol,{version:2,legacyInput:false});
  assert.equal(status.backend.driver,'NEEDS_INSTALL');assert.equal(status.backend.pad,'NEEDS_INSTALL');
  assert.ok(['AVAILABLE','UNAVAILABLE'].includes(status.backend.helper));
  // A global shortcut never authorizes a capture or a seat.
  assert.equal(rig.raw({op:'share',peer:'guest',channel,token:'no-selection'}),false);
  // Conflict with another application is reported and can be fixed by choosing another key.
  rig.taken.add('Control+Alt+P');
  const conflict=rig.raw({op:'hotkey',accelerator:'Control+Alt+P'});
  assert.equal(conflict.ok,false);assert.equal(conflict.reason,'conflict');assert.equal(conflict.registered,false);
  assert.equal(rig.keys.has('Shift+`'),false);assert.equal(rig.keys.has('Control+Alt+P'),false);
  const reserved=rig.raw({op:'hotkey',accelerator:'Control+Shift+F9'});
  assert.equal(reserved.ok,false);assert.equal(reserved.reason,'invalid');assert.equal(reserved.accelerator,'Control+Alt+P');
  const fixed=rig.raw({op:'hotkey',accelerator:'Control+Alt+G'});
  assert.equal(fixed.ok,true);assert.equal(fixed.reason,'ok');assert(rig.keys.has('Control+Alt+G'));
  // The stored preset list contains only safe global accelerators.
  assert.deepEqual(PLAY_HOTKEY_PRESETS,[...fixed.presets]);
  rig.adapter.reset();
});

test('U02/overlay: native in-game overlay owns Shift+Ё only while it exists; the global shortcut returns on close or failure',()=>{
  let closed=0;
  const rig=hotkeyRig({overlay:params=>({close(){closed++;}})});
  rig.raw({op:'hotkey'});
  assert(rig.keys.has('Shift+`'));
  rig.raw({op:'bind',peer:'guest',channel});
  rig.adapter.selection('tok',target);
  assert.equal(rig.raw({op:'share',token:'tok',peer:'guest',channel}),true);
  // While the native watcher runs, Electron releases the same accelerator.
  assert.equal(rig.keys.has('Shift+`'),false);
  assert.equal(rig.raw({op:'end',token:'tok'}),true);
  assert.equal(closed,1);
  assert(rig.keys.has('Shift+`'),'global panel hotkey returns after the overlay closes');
  // Overlay creation failure leaves a clear fallback state and keeps the global key.
  const failing=hotkeyRig({overlay:()=>{throw Error('unavailable');}});
  failing.raw({op:'hotkey'});
  failing.raw({op:'bind',peer:'guest',channel});
  failing.adapter.selection('tok',target);
  assert.equal(failing.raw({op:'share',token:'tok',peer:'guest',channel}),true);
  const state=failing.raw({op:'status'});
  assert.equal(state.overlay,'unavailable');
  assert(failing.keys.has('Shift+`'),'global hotkey remains available as fallback');
  failing.adapter.reset();rig.adapter.reset();
});

function pair(){
  const clock={now:1000};
  function side(role,peer){
    const keys=new Map(),events=[],notes=[],packets=[];
    const context={room:{},link:{card:{id:'card-'+role,device:'dev-'+role}},wire:{},role};
    let handler,closed=0;
    const adapter=playIPC({
      handle:(_,fn)=>handler=fn,
      route:id=>id===peer?context:null,
      now:()=>clock.now,focused:()=>true,
      shortcut:{register:(accel,fn)=>{keys.set(accel,fn);return true;},unregister:accel=>{keys.delete(accel);}},
      emit:event=>{
        if(event.snapshot)notes.push(event.snapshot);
        else if(event.type==='play-packet')packets.push(event);
        else events.push(event);
      },
      role:()=>role,
    });
    return {adapter,peer,keys,events,notes,packets,raw:fields=>handler({peer,token:'tok',channel,...fields}),
      closed:()=>closed,step:ms=>{clock.now+=ms;adapter.poll();}};
  }
  const host=side('host','guest'),guest=side('guest','host');
  function deliver(from,to,peerAtTo){
    while(from.packets.length){
      const packet=from.packets.shift();
      to.raw({op:'receive',peer:peerAtTo,channel:packet.channel,data:packet.data,fast:packet.fast});
    }
  }
  return {clock,host,guest,deliver,
    relay(){deliver(guest,host,'guest');deliver(host,guest,'host');}};
}

test('C02/U01: guest self-offer is only a hint; legacy open-window turns are refused and never grant rights',()=>{
  const {host,guest,relay}=pair();
  assert.equal(host.raw({op:'bind'}),true);
  assert.equal(guest.raw({op:'bind'}),true);
  // Before any share the host cannot offer, and the guest cannot offer themselves to nothing.
  assert.equal(host.raw({op:'offer',token:'tok',mode:'actions',slot:2}),false);
  assert.equal(guest.raw({op:'offer',token:'tok',mode:'actions',slot:2}),false);
  // Self-offer from the guest travels to the host as a short-lived hint.
  assert.equal(guest.raw({op:'ask',peer:undefined}),true);
  relay();
  const asked=host.notes.at(-1).peers.find(row=>row.peer==='guest');
  assert.ok(asked.askMs>0,'host sees the self-offer hint');
  assert.equal(asked.grant,'','self-offer grants no turn');
  assert.equal(guest.raw({op:'ask',peer:'host'}),false,'peer field is rejected');
  // The host cannot "ask": only guest endpoints may request a turn.
  assert.equal(host.raw({op:'ask'}),false);
  // The hint expires by itself and can be repeated afterwards.
  host.step(30001);
  assert.equal(host.notes.at(-1).peers.find(row=>row.peer==='guest').askMs,0);
  assert.equal(guest.raw({op:'ask',peer:undefined}),true);
  relay();
  assert.ok(host.notes.at(-1).peers.find(row=>row.peer==='guest').askMs>0);
  // The new product cannot offer a legacy actions/pointer/both turn.
  host.adapter.selection('tok',target);
  assert.equal(host.raw({op:'share',token:'tok'}),true);
  for(const mode of ['actions','pointer','both']){
    const refused=host.raw({op:'offer',token:'tok',mode,slot:2});
    assert.equal(refused.ok,false,mode);
    assert.equal(refused.code,'UNSUPPORTED',mode);
    assert.equal(refused.detail,'UPDATE_REQUIRED',mode);
    assert.equal(refused.message,'REMOTE_PLAY_UPDATE_REQUIRED',mode);
  }
  const modern=host.raw({op:'offer',token:'tok',mode:'pad',slot:2});
  assert.equal(modern.ok,false);
  assert.equal(modern.code,'NEEDS_INSTALL');
  assert.equal(modern.status,'NEEDS_INSTALL');
  assert.equal(host.notes.at(-1).peers.find(row=>row.peer==='guest').grant,'','no grant is created');
  assert.equal(host.closed(),0,'no device is opened in cutover');
  // An old host's v1 offer arriving at this guest gets ended/stop refusal.
  const grant='11111111-1111-4111-8111-111111111111';
  const before=guest.packets.length;
  assert.equal(guest.raw({op:'receive',pid:undefined,data:JSON.stringify({v:1,op:'offer',grant,mode:'actions',slot:2}),fast:false}),true);
  const sent=guest.packets.slice(before);
  assert.deepEqual(sent.map(p=>JSON.parse(p.data)),[
    {v:1,op:'ended',grant,reason:'unsupported'},
    {v:1,op:'stop',grant},
  ]);
  assert.equal(guest.notes.at(-1).reason,'update');
  assert.equal(guest.notes.at(-1).peers[0].grant,'');
  assert.equal(guest.notes.at(-1).peers[0].updateRequired,true);
  host.adapter.reset();guest.adapter.reset();
});

test('U01/U04: host-only actions stay denied for guests in IPC; new system modes are validated and refused honestly',()=>{
  const {host,guest,relay}=pair();
  host.raw({op:'bind'});guest.raw({op:'bind'});
  // Guest attempts to use host-only operations directly (UI bypass) all fail.
  assert.equal(guest.raw({op:'share',token:'tok'}),false);
  assert.equal(guest.raw({op:'seats',token:'tok'}),null);
  assert.equal(guest.raw({op:'park',token:'tok'}),false);
  assert.equal(guest.raw({op:'end',token:'tok'}),false);
  assert.equal(guest.raw({op:'offer',token:'tok',mode:'actions',slot:2}),false);
  assert.equal(guest.raw({op:'emergency'}),true,'local emergency stop is allowed to everyone');
  assert.equal(host.closed(),0);
  // Host-only actions need an active verified selection/share.
  assert.equal(host.raw({op:'offer',token:'tok',mode:'actions',slot:2}),false);
  host.adapter.selection('tok',target);
  assert.equal(host.raw({op:'share',token:'tok'}),true);
  // Legacy and invalid modes/slots are rejected; new system modes return typed refusal.
  assert.equal(host.raw({op:'offer',token:'tok',mode:'pad',slot:9}),false);
  assert.equal(host.raw({op:'offer',token:'tok',mode:'system',slot:2}).detail,'UPDATE_REQUIRED');
  assert.equal(host.raw({op:'offer',token:'tok',mode:'pad',slot:2}).code,'NEEDS_INSTALL');
  assert.deepEqual(modePermissions('pad'),{pad:true,keyboard:false,mouse:false});
  assert.deepEqual(modePermissions('keyboard'),{pad:false,keyboard:true,mouse:false});
  assert.deepEqual(modePermissions('mouse'),{pad:false,keyboard:false,mouse:true});
  for(const legacy of ['actions','pointer','both','other'])assert.equal(modePermissions(legacy),null);
  const seats=host.raw({op:'seats',token:'tok'});
  assert.equal(seats.ok,false);assert.equal(seats.code,'NEEDS_INSTALL');assert.equal(seats.detail,'SYSTEM_INPUT_NOT_READY');
  assert.equal(host.closed(),0);
  host.adapter.reset();guest.adapter.reset();
});

test('overlay model renders without an active broadcast, only invites and never grants control',()=>{
  const p={peer:'actual-peer',channel:'private-wire',phase:'watch',slot:0,grant:''};
  const log=[];
  let sharing=false;
  let roster={names:new Map([[p.peer,'Player']]),friends:[{id:'friend-id',name:'Friend'}]};
  const model=panelModel({
    lobby:{roster:()=>roster,invite:id=>{log.push(id);return true;}},
    read:()=>({sharing,peers:[p],hotkey:{accelerator:'Control+Alt+G'},overlay:''}),
    revoke:(...args)=>{log.push(args);return true;},
  });
  const view=model.render();
  assert.ok(view,'overlay renders before or without an active broadcast');
  assert.equal(view.sharing,false);assert.equal(view.hotkey,'Control+Alt+G');
  assert.equal(view.protocol,2);assert.equal(view.legacyInput,false);
  const id=view.players[0].id,fid=view.friends[0].id;
  assert.equal(model.command({op:'offer',id,fid,mode:'actions',slot:2}),false);
  assert.equal(model.command({op:'offer',id,mode:'actions',slot:2}),false);
  sharing=true;
  assert.equal(model.render().sharing,true);
  assert.equal(model.command({op:'offer',id:view.players[0].id,mode:'pad',slot:2}),false);
  assert.equal(log.length,0);
  assert.equal(model.command({op:'invite',id:fid}),true);
  assert.deepEqual(log,['friend-id']);
  roster=null;assert.equal(model.render(),null);
  assert.equal(model.command({op:'offer',id,mode:'actions',slot:2}),false);
});

test('U03: pure UI helpers cover hotkey labels, panel access for both roles, permission chips and fallbacks',()=>{
  assert.equal(hotkeyLabel('Shift+`'),'Shift + Ё');
  assert.equal(hotkeyLabel('Shift+`',true),'Shift + `');
  assert.equal(hotkeyLabel('Control+Alt+P'),'Ctrl + Alt + P');
  assert.equal(hotkeyLabel(''),'Shift + Ё');
  assert.equal(hotkeyFromEvent({code:'Backquote',shiftKey:true}),'Shift+`');
  assert.equal(hotkeyFromEvent({code:'KeyP',ctrlKey:true,altKey:true}),'Control+Alt+P');
  assert.equal(hotkeyFromEvent({code:'F10',ctrlKey:true,shiftKey:true}),'Control+Shift+F10');
  assert.equal(hotkeyFromEvent({code:'F9',ctrlKey:true,shiftKey:true}),null,'emergency shortcut stays reserved');
  assert.equal(hotkeyFromEvent({code:'F4',altKey:true}),null);
  assert.equal(hotkeyFromEvent({code:'KeyA'}),null,'a modifier is required');
  assert.equal(hotkeyFromEvent({code:'KeyA',metaKey:true,ctrlKey:true}),null);
  assert.equal(hotkeyFromEvent({code:'Escape',ctrlKey:true}),null);
  assert.equal(normalizeHotkey(hotkeyFromEvent({code:'KeyG',ctrlKey:true,altKey:true})),'Control+Alt+G');
  // Button/panel availability is identical for host and guest (role is not an input).
  const base={hasPlayApi:true,platform:'win32',direct:true,groupVoice:false,controlLost:false};
  assert.deepEqual(panelAccess(base),{showable:true,button:true});
  assert.deepEqual(panelAccess({...base,direct:false}),{showable:true,button:false});
  assert.deepEqual(panelAccess({...base,groupVoice:true}),{showable:false,button:false});
  assert.deepEqual(panelAccess({...base,controlLost:true}),{showable:false,button:false});
  assert.deepEqual(panelAccess({...base,platform:'linux'}),{showable:false,button:false});
  assert.deepEqual(panelAccess({...base,hasPlayApi:false}),{showable:false,button:false});
  assert.deepEqual(permissionChips('pad').filter(c=>c.on).map(c=>c.id),['pad']);
  assert.deepEqual(permissionChips('keyboard').filter(c=>c.on).map(c=>c.id),['keyboard']);
  assert.deepEqual(permissionChips('mouse').filter(c=>c.on).map(c=>c.id),['mouse']);
  assert.deepEqual(permissionChips('actions').filter(c=>c.on),[]);
  assert.deepEqual(permissionChips('pointer').filter(c=>c.on),[]);
  assert.deepEqual(permissionChips('both').filter(c=>c.on),[]);
  assert.deepEqual(permissionChips('').filter(c=>c.on),[]);
  assert.equal(overlayFallbackKey('unavailable'),'unavailable');
  assert.equal(overlayFallbackKey('hotkey'),'hotkey');
  assert.equal(overlayFallbackKey('ready'),'');
});

test('U03: new UI ids exist, RU strings are translated in en.json, and help/first steps describe the new flow',()=>{
  const html=fs.readFileSync(path.join(root,'src','renderer','index.html'),'utf8');
  for(const id of ['playTabSession','playTabDevices','playTabPeople','playSessionPane','playDevicesPane','playPeoplePane',
    'playProfile','playOpenLab','playMyPad','playMyLayout','playMyThreshold','playDeviceStatus','playPadStatus',
    'playKeyboardStatus','playMouseStatus','playDriverStatus','playHelperStatus','playHotkey','playHotkeyStatus',
    'playHotkeyCapture','playInputDiag','playDiagRole','playDiagLink','playDiagPeers','playDiagOverlay',
    'playPeopleList','playPeopleHint','playPeopleEmpty','playGuestIdle','playGuestIdleText','playAskBtn','playAskStatus',
    'playNoRoom','playNoRoomText','playCreateRoom','playJoinRoom','playAsks',
    'playDriverSetup','playDriverSetupTitle','playDriverSetupDetail','playDriverInstall','playDriverUninstall',
    'playDriverInstallSession','playDriverActionStatus','playDeviceHostReconnect','playDeviceHostReconnectSession']){
    assert.ok(html.includes(`id="${id}"`),'missing #'+id);
  }
  const dialogHtml=html.slice(html.indexOf('<dialog id="playDialog"'),html.indexOf('</dialog>',html.indexOf('<dialog id="playDialog"')));
  assert.match(dialogHtml,/role="tablist"/);
  assert.equal((dialogHtml.match(/role="tab"/g)||[]).length,3);
  assert.equal((dialogHtml.match(/role="tabpanel"/g)||[]).length,3);
  const ruKeys=['Разделы «Играть вместе»','Игровая сессия','Мои устройства','Предложить себя','Профиль управления',
    'Проверка и настройка','Моё устройство','Раскладка кнопок','Порог стика','Клавиатура','Драйвер HIDMaestro',
    'Установить системный ввод','Удалить драйвер ввода','Переподключить DeviceHost',
    'Помощник оверлея LINK','Горячая клавиша панели','Назначить сочетание','Диагностика ввода','Роль в игре',
    'Связь PlayWire','Участники с каналом','Оверлей','Нет подключённых геймпадов','Отозвать','Настроить','Схема кнопок',
    'Геймпад → системный геймпад'];
  for(const key of ruKeys){
    assert.equal(typeof en[key],'string','en.json missing '+key);
    assert.ok(en[key].trim().length>0&&en[key]!==key,'en.json must translate '+key);
    assert.match(en[key],/[A-Za-z]/,key+' should be English');
  }
  const playGuide=guideSteps.find(step=>step.title[0].includes('играйте'));
  assert.ok(playGuide);
  for(const needle of ['Игровая сессия','Мои устройства','Участники','Предложить себя','Shift + Ё']){
    assert.ok(playGuide.body[0].includes(needle),'RU first step mentions '+needle);
  }
  for(const needle of ['Game session','My devices','Participants','Offer yourself','Shift + Backquote']){
    assert.ok(playGuide.body[1].includes(needle),'EN first step mentions '+needle);
  }
  const topic=helpTopics.find(item=>item.id==='play');
  const ruText=topic.paragraphs.map(pair=>pair[0]).join('\n');
  const enText=topic.paragraphs.map(pair=>pair[1]).join('\n');
  for(const needle of ['Мои устройства','Проверка и настройка','Игровая сессия','Предложить себя','NEEDS_INSTALL','Пробел','полноэкранном','Shift + Ё']){
    assert.ok(ruText.includes(needle),'RU help mentions '+needle);
  }
  for(const needle of ['My devices','Test and customize','Game session','Offer yourself','NEEDS_INSTALL','Space','full screen','Shift + Backquote']){
    assert.ok(enText.includes(needle),'EN help mentions '+needle);
  }
});

test('U04/Space/RP-07: legacy capture surface is removed; Space stays game input and old modes/SDK are absent from UI assets',async()=>{
  const input=await import('../src/renderer/play-input.mjs');
  assert.equal(input.armGameSurface,undefined,'legacy window/pointer capture surface is removed');
  assert.equal(input.point,undefined,'legacy pointer coordinates are removed');
  assert.deepEqual(filterKeyboardEvent({code:'Space'}),{blocked:false,emergency:false,localShortcut:false,game:true});
  assert.equal(filterKeyboardEvent({code:'F9',ctrlKey:true,shiftKey:true}).emergency,true);
  assert.equal(filterKeyboardEvent({code:'F9',ctrlKey:true,shiftKey:true}).reason,'EMERGENCY_STOP');
  const html=fs.readFileSync(path.join(root,'src','renderer','index.html'),'utf8');
  assert.doesNotMatch(html,/name="playMode" value="(?:actions|pointer|both)"/);
  assert.doesNotMatch(html,/Оконный помощник LINK|игра с SDK|SDK game/);
  const iconSource=fs.readFileSync(path.join(root,'src','renderer','input-editor.mjs'),'utf8');
  assert.doesNotMatch(iconSource,/SDK|игра с SDK/);
  const enSource=fs.readFileSync(path.join(root,'src','renderer','l10n','en.json'),'utf8');
  assert.doesNotMatch(enSource,/SDK game|игра с SDK|LINK window helper/);
  const topic=helpTopics.find(item=>item.id==='play');
  const helpText=topic.paragraphs.map(pair=>pair.join('\n')).join('\n');
  assert.doesNotMatch(helpText,/native\/play\/sdk|link_pads|игра с SDK|SDK game|оконные сообщения/);
  assert.match(helpText,/SDK/,'help explains the SDK was removed');
  assert.match(helpText,/HIDMaestro/);
});

function fakeWirePc(){
  const channels=[];
  const pc={connectionState:'connected',iceConnectionState:'connected',
    createDataChannel:(label,args)=>{
      const ch={label,...args,readyState:'open',sent:[],bufferedAmount:0,
        send:data=>{ch.sent.push(data);},
        close:()=>{ch.readyState='closed';ch.closed=true;}};
      channels.push(ch);return ch;
    }};
  return {pc,channels};
}

test('A01 PlayWire v2: lanes/limits/channelId contract; v1 default labels/256B/random UUID unchanged',()=>{
  assert.deepEqual(PLAY_WIRE_V2.lanes,{control:'link-play-control-v2',state:'link-play-state-v2'});
  assert.deepEqual(PLAY_WIRE_V2.limits,{control:1024,state:2048});
  assert.equal(PLAY_WIRE_V2.protocol,2);
  assert.deepEqual(PLAY_WIRE_V1.lanes,{control:'link-play-control-v1',state:'link-play-state-v1'});
  assert.deepEqual(PLAY_WIRE_V1.limits,{control:256,state:256});
  for(const label of ['link-play-control-v1','link-play-state-v1','link-play-control-v2','link-play-state-v2']){
    assert.equal(playLabel(label),true,label);
  }
  assert.equal(playLabel('link-play-control-v3'),false);
  assert.equal(playLabel('room-chat'),false);
  assert.equal(playLabelV2('link-play-control-v2'),true);
  assert.equal(playLabelV2('link-play-state-v2'),true);
  assert.equal(playLabelV2('link-play-control-v1'),false);
  // channelId uses the same regex as transport-v2 WIRE_ID_RE.
  for(const id of ['a','wire-1','A.b:c_d','x'.repeat(64)]){assert.equal(isPlayChannelId(id),true,id);assert.equal(playChannelId(id),id);}
  for(const bad of ['','-bad','.bad','bad id','x'.repeat(65),'привет',null,undefined,42]){
    assert.equal(isPlayChannelId(bad),false,String(bad));assert.equal(playChannelId(bad),null);
  }
  // v1 defaults: v1 lanes, random UUID channel (bind event), 256-byte limit per lane.
  const v1pc=fakeWirePc(),v1events=[];
  const v1=new PlayWire({host:true,pc:v1pc.pc,peer:'guest',current:()=>true,notify:e=>v1events.push(e)});
  assert.equal(v1.protocol,1);
  v1.create();
  assert.deepEqual([...v1.lanes.keys()],['link-play-control-v1','link-play-state-v1']);
  assert.match(v1.channel,/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(v1events.find(e=>e.op==='bind').channel,v1.channel);
  assert.equal(v1.send({channel:v1.channel,data:'a'.repeat(256),fast:false}),true);
  assert.equal(v1.send({channel:v1.channel,data:'a'.repeat(257),fast:false}),false);
  assert.equal(v1.send({channel:v1.channel,data:'a'.repeat(256),fast:true}),true);
  assert.equal(v1.send({channel:v1.channel,data:'a'.repeat(257),fast:true}),false);
  v1.close();
  // v2 with explicit channelId (wireId): v2 lanes, channelId used verbatim, 1024/2048 limits.
  const v2pc=fakeWirePc(),v2events=[];
  const v2=new PlayWire({host:true,pc:v2pc.pc,peer:'guest',current:()=>true,notify:e=>v2events.push(e),protocol:'v2',channelId:'wire-777'});
  assert.equal(v2.protocol,2);
  assert.equal(v2.reliable,'link-play-control-v2');
  assert.equal(v2.snapshots,'link-play-state-v2');
  v2.create();
  assert.deepEqual([...v2.lanes.keys()],['link-play-control-v2','link-play-state-v2']);
  assert.equal(v2.channel,'wire-777','channelId from wireId is used verbatim');
  assert.deepEqual(v2events.find(e=>e.op==='bind'),{op:'bind',peer:'guest',channel:'wire-777'});
  assert.equal(v2.send({channel:'wire-777',data:'b'.repeat(600),fast:false}),true);
  assert.equal(v2.send({channel:'wire-777',data:'b'.repeat(1500),fast:true}),true);
  assert.equal(v2.send({channel:'wire-777',data:'b'.repeat(1024),fast:false}),true);
  assert.equal(v2.send({channel:'wire-777',data:'b'.repeat(1025),fast:false}),false);
  assert.equal(v2.send({channel:'wire-777',data:'b'.repeat(2048),fast:true}),true);
  assert.equal(v2.send({channel:'wire-777',data:'b'.repeat(2049),fast:true}),false);
  assert.equal(v2.send({channel:'other',data:'ok',fast:false}),false,'channel mismatch rejected');
  // onmessage uses the per-lane limit: 600/1500 pass, 1025 on control closes the wire.
  const control=[...v2.lanes.values()].find(l=>l.label==='link-play-control-v2');
  const state=[...v2.lanes.values()].find(l=>l.label==='link-play-state-v2');
  control.onmessage({data:'c'.repeat(600)});
  assert.equal(v2events.at(-1).op,'receive');assert.equal(v2events.at(-1).fast,false);assert.equal(v2events.at(-1).channel,'wire-777');
  state.onmessage({data:'d'.repeat(1500)});
  assert.equal(v2events.at(-1).op,'receive');assert.equal(v2events.at(-1).fast,true);
  control.onmessage({data:'c'.repeat(1025)});
  assert.equal(v2.closed,true,'v2 control message above 1024 closes the wire');
  // v2 without channelId still generates a random UUID; invalid protocol/channelId fail closed.
  const randPc=fakeWirePc();
  const rand=new PlayWire({host:true,pc:randPc.pc,peer:'g',current:()=>true,notify:()=>{},protocol:'v2'});
  rand.create();assert.match(rand.channel,/^[0-9a-f-]{36}$/);rand.close();
  assert.throws(()=>new PlayWire({host:true,pc:fakeWirePc().pc,peer:'g',current:()=>true,notify:()=>{},protocol:'v2',channelId:'bad id'}),/channelId/);
  assert.throws(()=>new PlayWire({host:true,pc:fakeWirePc().pc,peer:'g',current:()=>true,notify:()=>{},protocol:'v2',channelId:'-lead'}),/channelId/);
  assert.throws(()=>new PlayWire({host:true,pc:fakeWirePc().pc,peer:'g',current:()=>true,notify:()=>{},protocol:'v3'}),/protocol/);
  // Protocol separation: a v1 wire rejects v2 lanes (closes them) and a v1 message >256 bytes closes.
  const sepPc=fakeWirePc();
  const v1sep=new PlayWire({host:true,pc:sepPc.pc,peer:'g',current:()=>true,notify:()=>{}});
  const v2lane={label:'link-play-control-v2',ordered:true,readyState:'open',close(){this.closed=true;}};
  v1sep.attach(v2lane);
  assert.equal(v2lane.closed,true);assert.equal(v1sep.lanes.size,0);
  v1sep.close();
  const v1pc2=fakeWirePc();
  const v1new=new PlayWire({host:true,pc:v1pc2.pc,peer:'g',current:()=>true,notify:()=>{}});
  v1new.create();
  const v1state=[...v1new.lanes.values()].find(l=>l.label==='link-play-state-v1');
  v1state.onmessage({data:'a'.repeat(257)});
  assert.equal(v1new.closed,true,'v1 state message above 256 closes the wire');
  // v2 wire rejects v1 lanes too.
  const v2sepPc=fakeWirePc();
  const v2sep=new PlayWire({host:true,pc:v2sepPc.pc,peer:'g',current:()=>true,notify:()=>{},protocol:'v2',channelId:'wire-1'});
  const v1lane={label:'link-play-control-v1',ordered:true,readyState:'open',close(){this.closed=true;}};
  v2sep.attach(v1lane);
  assert.equal(v1lane.closed,true);assert.equal(v2sep.lanes.size,0);
  v2sep.close();
});

test('A01 PlayWire v2: peer hello arriving before host bind is buffered and delivered right after bind',()=>{
  const events=[];
  const pc={connectionState:'connected',iceConnectionState:'connected',createDataChannel:()=>({})};
  const wire=new PlayWire({host:true,pc,peer:'guest-1',current:()=>true,notify:e=>events.push({...e}),protocol:'v2',channelId:'wire-early'});
  const lane=(label,ordered,maxRetransmits)=>({label,ordered,maxRetransmits,readyState:'connecting',close(){this.closed=true;}});
  const control=lane('link-play-control-v2',true,null),state=lane('link-play-state-v2',false,0);
  wire.attach(control);wire.attach(state);
  assert.equal(wire.channel,'','no bind until both lanes are open');
  assert.equal(events.length,0);
  // Guest's first v2 frame (hello) arrives on the open control lane before the
  // host has both lanes open; it must be held, not dropped.
  control.readyState='open';
  control.onmessage({data:'{"v":2,"op":"hello"}'});
  assert.equal(events.length,0,'early frame waits for bind instead of being lost');
  state.readyState='open';state.onopen();
  assert.deepEqual(events.map(e=>e.op),['bind','receive']);
  assert.equal(events[0].channel,'wire-early');
  assert.deepEqual(events[1],{op:'receive',peer:'guest-1',channel:'wire-early',data:'{"v":2,"op":"hello"}',fast:false});
  control.onmessage({data:'second'});
  assert.equal(events.at(-1).op,'receive');assert.equal(events.at(-1).data,'second');
  wire.close();
  assert.equal(wire.closed,true);
});

test('A01/A05 projectV2Status: v2 grant states → play-panel snapshot, channelId from binding, honest backend, null-safe',()=>{
  // No sources → valid empty snapshot with honest NEEDS_INSTALL backend and v2 protocol marker.
  const empty=projectV2Status();
  assert.equal(empty.role,'none');assert.equal(empty.sharing,false);assert.deepEqual(empty.peers,[]);
  assert.deepEqual(empty.protocol,{version:2,legacyInput:false});
  assert.equal(empty.backend.driver,'NEEDS_INSTALL');assert.equal(empty.backend.pad,'NEEDS_INSTALL');
  assert.equal(empty.backend.keyboard,'NEEDS_INSTALL');assert.equal(empty.backend.mouse,'NEEDS_INSTALL');
  assert.equal(empty.hotkey,null);assert.equal(empty.overlay,'');assert.equal(Object.hasOwn(empty,'reason'),false);
  assert.deepEqual(projectV2Status(null),empty);
  assert.deepEqual(projectV2Status({coordinator:null,transport:null}),empty);
  // Fake snapshots: Offered/Accepted/Active/Paused/Revoked/Expired/None mapping + multiple grants + channelId.
  const coordinator={snapshot:()=>({
    session:{lifecycle:'Active',pauseReason:''},
    grants:{grants:[
      {grantId:'g-offer',generation:1,participantId:'p1',slot:2,mode:'pad',state:'Offered',round:0},
      {grantId:'g-acc',generation:2,participantId:'p2',slot:3,mode:'keyboard',state:'Accepted',round:0},
      {grantId:'g-active',generation:3,participantId:'p3',slot:4,mode:'mouse',state:'Active',round:0},
      {grantId:'g-paused',generation:4,participantId:'p4',slot:5,mode:'pad',state:'Paused',pauseReason:'VIDEO_UNAVAILABLE',round:1},
      {grantId:'g-revoked',generation:5,participantId:'p5',slot:6,mode:'pad',state:'Revoked',endReason:'USER_REVOKE',round:0},
      {grantId:'g-expired',generation:6,participantId:'p6',slot:7,mode:'pad',state:'Expired',endReason:'HEARTBEAT_TIMEOUT',round:0},
      {grantId:'g-none',generation:7,participantId:'p7',slot:8,mode:'pad',state:'None',round:0},
    ]},
    bindings:[{participantId:'p3',generation:3,slot:4,mode:'mouse',deviceId:'dev-3',channelId:'chan-from-binding'}],
  })};
  const transport={snapshot:()=>({
    sessionId:'sess-v2',
    binding:{peerId:'p3',routeKey:'route-1',channelId:'chan-active-grant'},
    grant:{grantId:'g-active',generation:3,round:0,slot:4,type:'mouse',state:'active'},
    activeBinding:{participantId:'p3',grantId:'g-active',generation:3,slot:4,type:'mouse',round:0,deviceId:'dev-3'},
  })};
  const hotkey={accelerator:'Shift+`',registered:true,reason:'ok'};
  const snap=projectV2Status({coordinator,transport,role:'host',hotkey,overlay:'ready'});
  assert.equal(snap.role,'host');assert.equal(snap.sharing,true);
  assert.deepEqual(snap.protocol,{version:2,legacyInput:false});
  assert.equal(snap.hotkey.accelerator,'Shift+`');assert.equal(snap.overlay,'ready');
  assert.equal(snap.peers.length,7);
  assert.deepEqual(snap.peers.map(p=>[p.peer,p.phase,p.grant,p.mode,p.slot]),
    [['p1','offered','g-offer','pad',2],['p2','accepted','g-acc','keyboard',3],['p3','active','g-active','mouse',4],
      ['p4','paused','g-paused','pad',5],['p5','ended','g-revoked','pad',6],['p6','ended','g-expired','pad',7],
      ['p7','none','g-none','pad',8]]);
  // channel = transport binding.channelId for the matching transport grant, else binding.channelId, else participantId.
  assert.equal(snap.peers[2].channel,'chan-active-grant');
  assert.equal(snap.peers[0].channel,'p1');
  assert.equal(snap.peers[3].channel,'p4');
  // pause/end reasons exposed; shape compatible with play-panel/overlay fields.
  assert.equal(snap.peers[3].reason,'VIDEO_UNAVAILABLE');assert.equal(snap.peers[3].state,'Paused');
  assert.equal(snap.peers[4].reason,'USER_REVOKE');assert.equal(snap.peers[5].reason,'HEARTBEAT_TIMEOUT');
  for(const row of snap.peers){
    for(const key of ['peer','channel','phase','grant','mode','reason','state','cause']){
      assert.equal(typeof row[key],'string',key);
    }
    assert.equal(typeof row.slot,'number');assert.equal(typeof row.round,'number');assert.equal(typeof row.generation,'number');
    assert.equal(row.responseMs,null);assert.equal(row.retain,false);assert.equal(row.recoveryMs,0);
    assert.equal(row.offerMs,0);assert.equal(row.askMs,0);assert.equal(row.updateRequired,false);
  }
  // Backend honestly NEEDS_INSTALL by default; explicit proven backend passes through unchanged.
  assert.equal(snap.backend.driver,'NEEDS_INSTALL');assert.equal(snap.backend.pad,'NEEDS_INSTALL');
  const proven=projectV2Status({coordinator,transport,role:'guest',
    backend:{driver:'AVAILABLE',pad:'AVAILABLE',keyboard:'AVAILABLE',mouse:'AVAILABLE',helper:'AVAILABLE'}});
  assert.equal(proven.backend.pad,'AVAILABLE');assert.equal(proven.role,'guest');
  // No transport: channel falls back to coordinator binding.channelId / participantId.
  const noTransport=projectV2Status({coordinator});
  assert.equal(noTransport.peers[2].channel,'chan-from-binding');
  assert.equal(noTransport.peers[0].channel,'p1');
  // No coordinator: transport grant is projected without crashing.
  const noCoordinator=projectV2Status({transport,role:'guest'});
  assert.equal(noCoordinator.peers.length,1);
  assert.equal(noCoordinator.peers[0].peer,'p3');
  assert.equal(noCoordinator.peers[0].phase,'active');
  assert.equal(noCoordinator.peers[0].channel,'chan-active-grant');
  assert.equal(noCoordinator.peers[0].mode,'mouse');
  assert.equal(noCoordinator.peers[0].grant,'g-active');
  // Idle session without grants → sharing false; paused-only grants → sharing true + top-level reason.
  const idle=projectV2Status({coordinator:{snapshot:()=>({session:{lifecycle:'Idle'},grants:{grants:[]},bindings:[]})}});
  assert.equal(idle.sharing,false);assert.deepEqual(idle.peers,[]);
  const pausedSnap=projectV2Status({coordinator:{snapshot:()=>({session:{lifecycle:'Preparing'},grants:{grants:[
    {grantId:'g-p',generation:1,participantId:'p',slot:1,mode:'pad',state:'Paused',pauseReason:'HOST_FOCUS_LOST',round:1},
  ]}})}});
  assert.equal(pausedSnap.sharing,true);assert.equal(pausedSnap.reason,'HOST_FOCUS_LOST');
  // Malformed sources never throw.
  assert.doesNotThrow(()=>projectV2Status({coordinator:{snapshot:()=>null},transport:{snapshot:()=>({grant:null,binding:null})}}));
  assert.doesNotThrow(()=>projectV2Status({coordinator:{snapshot:()=>{throw new Error('boom');}},backend:()=>{throw new Error('boom');}}));
  // Integration with a real PlayCoordinator snapshot shape.
  const clock=new ManualClock(0);let n=0;
  const model=new PlayCoordinator({sessionId:'sess-proj',now:()=>clock.now(),idFactory:()=>++n,offerTtlMs:5000,acceptTtlMs:5000,activeLeaseMs:5000});
  assert.equal(model.prepareSession({roomRef:'room-proj',hostId:'H',participants:['H','guest']}).ok,true);
  assert.equal(model.activateSession({target:{id:'game-proj'},consent:true}).ok,true);
  const offered=model.offerGrant({participantId:'guest',slot:2,mode:'pad',actorId:'H'});
  assert.equal(offered.ok,true);
  const beforeAccept=projectV2Status({coordinator:model,role:'host'});
  assert.equal(beforeAccept.peers.length,1);
  assert.equal(beforeAccept.peers[0].peer,'guest');
  assert.equal(beforeAccept.peers[0].channel,'guest');
  assert.equal(beforeAccept.peers[0].phase,'offered');
  assert.equal(beforeAccept.peers[0].grant,offered.grant.grantId);
  assert.equal(beforeAccept.peers[0].mode,'pad');
  assert.equal(beforeAccept.peers[0].slot,2);
  assert.equal(model.acceptGrant({participantId:'guest',grantId:offered.grant.grantId,generation:offered.grant.generation}).ok,true);
  const active=projectV2Status({coordinator:model,role:'host'});
  assert.equal(active.peers[0].phase,'active');
  assert.equal(model.pauseGrant({grantId:offered.grant.grantId,generation:offered.grant.generation,actorId:'H',reason:'GUEST_FOCUS_LOST'}).ok,true);
  const paused=projectV2Status({coordinator:model,role:'host'});
  assert.equal(paused.peers[0].phase,'paused');
  assert.equal(paused.peers[0].reason,'GUEST_FOCUS_LOST');
  assert.equal(paused.peers[0].round,1);
  assert.equal(model.revokeGrant({grantId:offered.grant.grantId,generation:offered.grant.generation,actorId:'H',reason:'USER_REVOKE'}).ok,true);
  const ended=projectV2Status({coordinator:model,role:'host'});
  assert.equal(ended.peers.length,0,'coordinator.snapshot().grants lists live grants only');
  assert.equal(ended.sharing,true,'Active session still shares even without live grants');
});

test('projectV2Status: offered grant carries live wire channelId and remaining offerMs from offerDeadline',()=>{
  const clock=new ManualClock(0);let n=0;
  const model=new PlayCoordinator({sessionId:'sess-proj2',now:()=>clock.now(),idFactory:()=>++n,offerTtlMs:4000,acceptTtlMs:5000,activeLeaseMs:5000});
  assert.equal(model.prepareSession({roomRef:'room-proj2',hostId:'H',participants:['H','guest']}).ok,true);
  assert.equal(model.activateSession({target:{id:'game-proj2'},consent:true}).ok,true);
  clock.advance(1000);
  const offered=model.offerGrant({participantId:'guest',slot:2,mode:'pad',actorId:'H'});
  assert.equal(offered.ok,true);
  // Without peerChannels the channel falls back to participantId (old behavior).
  assert.equal(projectV2Status({coordinator:model,role:'host'}).peers[0].channel,'guest');
  // V2Runtime passes peerChannels + now: the offered row must carry the real
  // wire channelId so "revoke offer" reaches stopGrant, and the countdown must
  // reflect offerDeadline (not a hard-coded zero).
  const snap=projectV2Status({coordinator:model,role:'host',peerChannels:{guest:'wire-channel-42'},now:clock.now()});
  assert.equal(snap.peers[0].phase,'offered');
  assert.equal(snap.peers[0].channel,'wire-channel-42');
  assert.ok(snap.peers[0].offerMs>0&&snap.peers[0].offerMs<=4000,`offerMs=${snap.peers[0].offerMs}`);
  clock.advance(1000);
  const later=projectV2Status({coordinator:model,role:'host',peerChannels:{guest:'wire-channel-42'},now:clock.now()});
  assert.ok(later.peers[0].offerMs<snap.peers[0].offerMs,'offerMs counts down with the clock');
  assert.equal(projectV2Status({coordinator:model,role:'host',peerChannels:{guest:'wire-channel-42'}}).peers[0].offerMs,0,'no now => no invented countdown');
});

test('READY regression UI: system input refusal shows the real runtime status/code, never "unavailable: Installed (READY)"',()=>{
  assert.match(stateText('NOT_ELEVATED'),/NOT_ELEVATED/);
  const notElevated=systemInputErrorMessage({status:'NOT_ELEVATED',reason:'ELEVATION_REQUIRED',backendCode:'NOT_ELEVATED'});
  assert.match(notElevated,/требуются права администратора \(NOT_ELEVATED\)/i);
  assert.match(notElevated,/от имени администратора/);
  assert.doesNotMatch(notElevated,/недоступен: Установлен \(READY\)/i);
  const exit=systemInputErrorMessage({status:'UNAVAILABLE',backendCode:'DEVICE_HOST_EXIT',exitCode:13,stderr:'Fatal: HIDMaestro create failed\n'});
  assert.match(exit,/UNAVAILABLE/);
  assert.match(exit,/DEVICE_HOST_EXIT/);
  assert.match(exit,/код выхода: 13/);
  assert.match(exit,/Fatal: HIDMaestro create failed/);
  const driverOnly=systemInputErrorMessage({status:'READY',backendCode:'DEVICE_HOST_NOT_CONFIGURED'});
  assert.doesNotMatch(driverOnly,/недоступен: Установлен \(READY\)/i);
  assert.match(driverOnly,/драйвер HIDMaestro установлен \(READY\)/i);
  assert.match(driverOnly,/DEVICE_HOST_NOT_CONFIGURED/);
  assert.equal(stateText('AVAILABLE'),'Доступен');
  const failure=backendFailureText({backendCode:'DEVICE_HOST_EXIT',exitCode:13,signal:'SIGTERM',stderr:'Fatal: HIDMaestro create failed\n'});
  assert.match(failure,/DEVICE_HOST_EXIT/);
  assert.match(failure,/код выхода: 13/);
  assert.match(failure,/stderr: Fatal: HIDMaestro create failed/);
  const ok=deviceHostReconnectMessage({ok:true,backend:{driver:'AVAILABLE'}});
  assert.match(ok,/AVAILABLE/);
  assert.match(ok,/переподключён/i);
  const busy=deviceHostReconnectMessage({ok:false,code:'BUSY'});
  assert.match(busy,/Нельзя переподключить DeviceHost/);
  const failed=deviceHostReconnectMessage({ok:false,status:'UNAVAILABLE',backendCode:'DEVICE_HOST_EXIT',exitCode:13,stderr:'fatal stderr line',backend:{driver:'UNAVAILABLE'}});
  assert.match(failed,/DEVICE_HOST_EXIT/);
  assert.match(failed,/код выхода: 13/);
  assert.match(failed,/fatal stderr line/);
});

test('PlayWire v2: protocol-rate input (160 frames/s) stays open, sustained flood still closes', async () => {
  const {PlayWire} = await import('../src/renderer/play-wire.mjs');
  const {pc, channels} = fakeWirePc();
  const events = [];
  const wire = new PlayWire({host: true, pc, peer: 'guest', protocol: 'v2', channelId: 'wire-budget', current: () => true, notify: e => events.push(e)});
  wire.create();
  const stateLane = channels.find(c => c.label === 'link-play-state-v2');
  const realNow = performance.now;
  let now = 1000;
  performance.now = () => now;
  try {
    // 160 frames/s for 5 s = 800 frames: within protocol limits (130 sample + 30 quick).
    for (let i = 0; i < 800; i++) {
      now += 6.25;
      stateLane.onmessage({data: 'x'.repeat(200)});
    }
    assert.equal(wire.closed, false, '160 frames/s must not close the wire');
    assert.equal(events.filter(e => e.op === 'receive').length, 800);
    // A real flood (about 1000 frames/s) still trips the budget.
    for (let i = 0; i < 600 && !wire.closed; i++) {
      now += 1;
      stateLane.onmessage({data: 'x'.repeat(200)});
    }
    assert.equal(wire.closed, true, 'sustained flood closes the wire');
  } finally {
    performance.now = realNow;
  }
});
