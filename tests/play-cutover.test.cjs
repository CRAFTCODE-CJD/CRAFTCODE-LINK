'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const root=path.resolve(__dirname,'..');
const {integrityComponentNames}=require('../src/install-integrity.cjs');
const {PlaySession}=require('../src/play/session.cjs');
const {parseLegacy,legacyUpdateRefusal,SUPPORTED_VERSION}=require('../src/play/protocol.cjs');
const {negotiateVersion,decodeV2,encodeV2}=require('../src/play/transport-v2.cjs');
const {PlayCoordinator,ManualClock,neutralSnapshot}=require('../src/play/model/index.cjs');
const {DeviceHostModelBackend,MockDeviceHost}=require('../src/play/device-host.cjs');

function walk(dir,out=[]){
  for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
    const full=path.join(dir,entry.name);
    if(entry.isDirectory())walk(full,out);else if(/\.(?:js|cjs|mjs|json|go|hpp|md|html|css)$/i.test(entry.name))out.push(full);
  }
  return out;
}

test('C01: LINK Gamepad SDK, window input helper, fixtures and public SDK instructions are absent from the product',()=>{
  // Removed SDK and legacy windowed-input artifacts.
  for(const removed of [
    'native/play/sdk','native/play/sdk/link_pads.hpp','native/play/sdk/README.md',
    'native/play/pad_windows.go','native/play/pad_windows_test.go','native/play/turn_windows.go',
    'native/play/internal','native/play/internal/fixture','native/play/internal/fixture/main_windows.go',
    'tests/play-pads-window.cpp','tests/play-pads.cjs','tests/play-windows.cjs','tests/play-godot.cjs',
    'tests/play-desktop.cjs','tests/play-browser.cjs','tests/play-webrtc.cjs','tests/play-network.cjs',
    'tests/play-slow-window.cjs','tests/play-tutorial.cjs','tests/play-game',
  ]) assert.equal(fs.existsSync(path.join(root,removed)),false,'removed artifact still exists: '+removed);
  // Only overlay-only native helper files remain.
  assert.deepEqual(fs.readdirSync(path.join(root,'native/play')).sort(),
    ['go.mod','main_windows.go','overlay_windows.go','overlay_windows_test.go']);
  const nativeMain=fs.readFileSync(path.join(root,'native/play/main_windows.go'),'utf8');
  for(const forbidden of ['SendMessageTimeoutW','WM_COPYDATA','padMagic','padProp','CRAFTCODE.LINK.Pad.v1',
    'gameClass','SendInput','keybd_event','mouse_event','XInputGetState','GetPropW']){
    assert.equal(nativeMain.includes(forbidden),false,'native helper contains input/receiver API: '+forbidden);
  }
  assert.match(nativeMain,/mode != "overlay"/);
  assert.match(nativeMain,/parseSetup/);
  assert.equal(/pad_windows|turn_windows|padMagic|padProp/.test(fs.readFileSync(path.join(root,'native/play/overlay_windows.go'),'utf8')),false);
  // Product source, scripts and current public docs contain no SDK integration markers.
  const forbidden=[
    /native[\\/]play[\\/]sdk/i,/link_pads/i,/LinkPads/,/CRAFTCODE\.LINK\.Pad\.v1/,
    /padMagic/,/padProp/,/WM_COPYDATA/,/SendMessageTimeoutW/,/gameClass/,
    /link-play\.exe/i,/link-play-control-v1.*actions/i,/игра с SDK/i,/SDK game/i,
  ];
  const files=[];
  for(const dir of ['src','scripts','native/play'])walk(path.join(root,dir),files);
  for(const file of ['README.md','README_RU.md','package.json'])files.push(path.join(root,file));
  for(const file of files){
    const text=fs.readFileSync(file,'utf8');
    for(const pattern of forbidden)assert.equal(pattern.test(text),false,
      `${path.relative(root,file)} matches removed SDK/legacy marker ${pattern}`);
  }
  // Fixed installation inventory contains the overlay helper and no legacy input helper.
  assert.equal(integrityComponentNames.includes('resources/app/bin/link-overlay.exe'),true);
  assert.equal(integrityComponentNames.some(name=>/link-play\.exe$/i.test(name)),false);
  assert.equal(integrityComponentNames.length+1<=132,true);
  // Protocol module cannot construct or validate legacy input/actions frames.
  const protocol=require('../src/play/protocol.cjs');
  for(const name of ['input','encode','assignment','decode'])assert.equal(protocol[name],undefined,'legacy protocol export still present: '+name);
  for(const legacyMode of ['actions','pointer','both'])assert.equal(prototypeMode(legacyMode),null);
  function prototypeMode(mode){
    const p=require('../src/play/ipc.cjs');
    return p.modePermissions(mode);
  }
});

test('C01 replacement system API probe (L0 mock DeviceHost): pad slot maps to XInput capacity and full snapshot/neutral lifecycle',()=>{
  const clock=new ManualClock(1000);
  let ids=0;
  const peer=new MockDeviceHost({physicalXInput:[0]});
  const backend=new DeviceHostModelBackend({sessionRef:'sess-c01-probe',peer});
  const coordinator=new PlayCoordinator({
    sessionId:'sess-c01-probe',backend,now:()=>clock.now(),idFactory:()=>++ids,
  });
  const participants=['host','p1','p2','p3','p4'];
  assert.equal(coordinator.prepareSession({roomRef:'room-c01',hostId:'host',participants}).ok,true);
  assert.equal(coordinator.activateSession({target:{id:'game-c01'},consent:true}).ok,true);
  const epoch=coordinator.session.hostEpoch;
  const grants=[];
  for(const [index,participantId] of ['p1','p2','p3'].entries()){
    const offered=coordinator.offerGrant({participantId,slot:index+2,mode:'pad',actorId:'host'});
    assert.equal(offered.ok,true,JSON.stringify(offered));
    const accepted=coordinator.acceptGrant({participantId,grantId:offered.grant.grantId,generation:offered.grant.generation});
    assert.equal(accepted.ok,true,JSON.stringify(accepted));
    grants.push({participantId,grant:accepted.grant,device:accepted.device});
  }
  // Physical XInput index 0 is occupied; three virtual pads map to 1..3 in this mock fixture.
  assert.deepEqual(grants.map(g=>g.device.xinputIndex),[1,2,3]);
  assert.equal(peer.devices.size,3);
  // The next pad cannot displace a physical or existing virtual device.
  const overflowOffer=coordinator.offerGrant({participantId:'p4',slot:5,mode:'pad',actorId:'host'});
  assert.equal(overflowOffer.ok,true,JSON.stringify(overflowOffer));
  const overflow=coordinator.acceptGrant({participantId:'p4',grantId:overflowOffer.grant.grantId,generation:overflowOffer.grant.generation});
  assert.equal(overflow.ok,false);
  assert.equal(overflow.code,'NO_SLOT');
  assert.equal(peer.devices.size,3);
  // Full normalized system snapshot replaces the removed XINPUT_GAMEPAD SDK board.
  const snapshot=neutralSnapshot('pad');
  snapshot.buttons[0]=1;snapshot.buttons[9]=1;
  snapshot.axes=[-1,0.5,0,0];snapshot.triggers=[0.75,1];
  const first=grants[0];
  const applied=coordinator.applySnapshot({
    participantId:first.participantId,epoch,grantId:first.grant.grantId,generation:first.grant.generation,
    round:0,seq:1,snapshot,
  });
  assert.equal(applied.ok,true,JSON.stringify(applied));
  const state=peer.devices.get(first.device.backendHandle);
  assert.equal(state.state,'active');
  assert.equal(state.appliedCount,1);
  assert.deepEqual(peer.devices.get(first.device.backendHandle).lastReport??snapshot,snapshot);
  // Pause neutralizes without destroying identity; close destroys only session devices.
  const paused=coordinator.pauseGrant({grantId:first.grant.grantId,generation:first.grant.generation,actorId:'host',reason:'VIDEO_UNAVAILABLE'});
  assert.equal(paused.ok,true,JSON.stringify(paused));
  assert.equal(peer.devices.get(first.device.backendHandle).state,'neutral');
  assert.equal(peer.devices.size,3);
  const closed=coordinator.closeSession();
  assert.equal(closed.ok,true,JSON.stringify(closed));
  assert.equal(peer.devices.size,0);
  assert.equal(peer.stats().created,3);
  assert.equal(peer.stats().destroyed,3);
});

test('C02: legacy v1 peer gets a typed update-required refusal, no grant/input; v2 negotiation and ordinary room sharing stay intact',()=>{
  // v2 negotiation refuses v1 explicitly with update metadata.
  const legacyNegotiation=negotiateVersion({v:1,supported:[1]});
  assert.equal(legacyNegotiation.ok,false);
  assert.equal(legacyNegotiation.code,'UNSUPPORTED');
  assert.equal(legacyNegotiation.detail,'UNSUPPORTED_VERSION');
  assert.equal(legacyNegotiation.minVersion,SUPPORTED_VERSION);
  assert.deepEqual(legacyNegotiation.supported,[2]);
  const legacyOfferRaw=JSON.stringify({v:1,op:'offer',grant:randomUUID(),mode:'actions',slot:2});
  assert.ok(parseLegacy(legacyOfferRaw),'legacy frame is detected read-only for refusal');
  const v2Check=decodeV2(legacyOfferRaw,{fast:false});
  assert.equal(v2Check.ok,false);
  assert.equal(v2Check.code,'UNSUPPORTED');
  assert.equal(v2Check.detail,'UNSUPPORTED_VERSION');
  assert.equal(encodeV2('hello',{sessionId:'sess-v2',hostEpoch:1,supported:[2],nonce:'n'}).includes('"v":2'),true);
  // Old host -> new guest: offer/actions never grants input; compatible stop/ended frames only.
  const hostRoute={room:{},wire:{},link:{card:{id:'old-host',device:'dev-h'}},role:'host'};
  const guestRoute={room:{},wire:{},link:{card:{id:'new-guest',device:'dev-g'}},role:'guest'};
  const out=[],snapshots=[];
  const host=new PlaySession({route:()=>hostRoute,changed:()=>{},send:()=>true});
  const guest=new PlaySession({route:()=>guestRoute,changed:s=>snapshots.push(s),send:(peer,channel,raw,fast)=>{out.push({raw,fast});return true;}});
  host.bind('new-guest','h');guest.bind('old-host','g');host.select({window:1});
  const grant=randomUUID();
  guest.receive('old-host','g',JSON.stringify({v:1,op:'offer',grant,mode:'actions',slot:2}),false);
  assert.equal(out.length,2);
  assert.deepEqual(out.map(p=>JSON.parse(p.raw)),[
    {v:1,op:'ended',grant,reason:'unsupported'},
    {v:1,op:'stop',grant},
  ]);
  assert.equal(guest.peers.get('old-host').grant,null);
  assert.equal(guest.peers.get('old-host').updateRequired,true);
  assert.equal(snapshots.at(-1).reason,'update');
  assert.equal(snapshots.at(-1).remote,true);
  // Subsequent legacy input is dropped.
  guest.receive('old-host','g',JSON.stringify({v:1,op:'state',grant,seq:1,edge:0,tick:1,state:[1,10,20]}),true);
  assert.equal(out.length,2);
  // New local offer path is typed-refused; no grant exists.
  const refused=host.offer('new-guest','h','actions',2);
  assert.equal(refused.ok,false);
  assert.equal(refused.detail,'UPDATE_REQUIRED');
  assert.equal(refused.message,'REMOTE_PLAY_UPDATE_REQUIRED');
  assert.ok(legacyUpdateRefusal().supported.includes(2));
  // Ordinary room/stream sharing state is independent and still works.
  assert.equal(host.sharing,true);
  assert.equal(host.peers.get('new-guest').grant,null);
  host.select(null);
  assert.equal(host.sharing,false);
});
