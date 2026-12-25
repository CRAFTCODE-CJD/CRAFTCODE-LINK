'use strict';
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {PlaySession}=require('./session.cjs');
const {legacyUpdateRefusal,systemInputRefusal}=require('./protocol.cjs');
const {PlayCoordinator}=require('./model/coordinator.cjs');
const {TransportV2Host,TransportV2Endpoint,decodeV2}=require('./transport-v2.cjs');
const deviceHost=require('./device-host.cjs');
const {REASON_SET}=require('../diag/schema.cjs');
const {validOwner,identical}=require('../window-sources.cjs');
const stopKey='Control+Shift+F9';
const V2_WIRE_ID_RE=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const HOST_TYPE={pad:'gamepad',keyboard:'keyboard',mouse:'mouse'};
const DEFAULT_PROFILES={pad:'xbox-360-wired',keyboard:'keychron-q6',mouse:'logitech-g502-hero'};
const READINESS={NEEDS_INSTALL:'DRIVER_NOT_INSTALLED',INCOMPATIBLE:'DRIVER_INCOMPATIBLE',DRIVER_SIGNATURE_INVALID:'DRIVER_SIGNATURE_INVALID',NOT_ELEVATED:'ELEVATION_REQUIRED'};
function validWireId(value){return typeof value==='string'&&V2_WIRE_ID_RE.test(value);}

// RP-07: legacy actions/pointer/both 8-key modes are removed. Only the new
// system device types (pad/keyboard/mouse) exist in Remote Play 2.0.
const MODE_PERMISSIONS=Object.freeze({
  pad:Object.freeze({pad:true,keyboard:false,mouse:false}),
  keyboard:Object.freeze({pad:false,keyboard:true,mouse:false}),
  mouse:Object.freeze({pad:false,keyboard:false,mouse:true}),
});
const DEVICE_MODES=new Set(['pad','keyboard','mouse']);

// RP-06: the panel hotkey is configurable, validated in the main process and
// registered through Electron globalShortcut. The default Shift+` is the
// physical key above Tab on US and Russian layouts (VK_OEM_3 with Shift), so
// it works as Shift+Ё without depending on the keyboard layout name.
const DEFAULT_PLAY_HOTKEY='Shift+`';
const HOTKEY_PRESETS=Object.freeze([DEFAULT_PLAY_HOTKEY,'Control+Alt+P','Control+Alt+G','Control+Shift+F10']);
const MODIFIER_ALIASES={control:'Control',ctrl:'Control',alt:'Alt',shift:'Shift'};
const MODIFIER_ORDER=['Control','Alt','Shift'];
const NAMED_KEYS={backquote:'`',tilde:'~',minus:'-',equal:'=',bracketleft:'[',bracketright:']',backslash:'\\',
  semicolon:';',quote:"'",comma:',',period:'.',slash:'/',space:'Space'};
const HELPER_PATH=path.join(__dirname,'..','..','bin','link-overlay.exe');
function normalizeHotkey(value){
  if(typeof value!=='string'||!value.length||value.length>64)return null;
  const parts=value.split('+').map(part=>part.trim());
  if(parts.length<2||parts.length>4||parts.some(part=>!part))return null;
  const mods=new Set();let key='';
  for(const part of parts){
    const mod=MODIFIER_ALIASES[part.toLowerCase()];
    if(mod){if(mods.has(mod))return null;mods.add(mod);continue;}
    if(key)return null;
    let token=part;
    if(/^f([1-9]|1[0-9]|2[0-4])$/i.test(token))token=token.toUpperCase();
    else if(/^key([a-z])$/i.test(token))token=token.slice(3).toUpperCase();
    else if(/^digit([0-9])$/i.test(token))token=token.slice(5);
    else if(NAMED_KEYS[token.toLowerCase()])token=NAMED_KEYS[token.toLowerCase()];
    else if(/^[a-z0-9]$/i.test(token))token=token.toUpperCase();
    else if(token.length!==1||!'`~-=[]\\;\',./'.includes(token))return null;
    key=token;
  }
  if(!key||!mods.size)return null;
  const combo=[...MODIFIER_ORDER.filter(mod=>mods.has(mod)),key].join('+');
  if(combo===stopKey||combo==='Alt+F4')return null; // Emergency stop and OS close always stay exclusive.
  return combo;
}
function modePermissions(mode){
  const permissions=MODE_PERMISSIONS[mode];
  return permissions?{...permissions}:null;
}

function honestBackendStatus(){
  // No proven HIDMaestro driver probe is available to the legacy/v1 facade by
  // default. Live v2 reports the supervisor status only after a real probe;
  // unstarted, failed or mock backends are never reported as AVAILABLE.
  let helper='UNAVAILABLE';
  try{helper=fs.existsSync(HELPER_PATH)?'AVAILABLE':'UNAVAILABLE';}catch{}
  return {driver:'NEEDS_INSTALL',pad:'NEEDS_INSTALL',keyboard:'NEEDS_INSTALL',mouse:'NEEDS_INSTALL',helper};
}

const V2_PHASE_BY_STATE=Object.freeze({
  Offered:'offered',Accepted:'accepted',Active:'active',Paused:'paused',
  Revoked:'ended',Expired:'ended',None:'none',
  offered:'offered',accepted:'accepted',active:'active',paused:'paused',stale:'paused',
  ended:'ended',fenced:'ended',expired:'ended',none:'none',
});

// A01/A05: pure projection of v2 coordinator/transport state into the
// v1-compatible play-panel snapshot. It never grants input and never reports
// the backend as AVAILABLE unless the caller explicitly supplies a proven
// backend status. It does not mutate the coordinator or transport.
function projectV2Status(options={}){
  const {coordinator=null,transport=null,role='none',backend=null,hotkey=null,overlay='',
    idlePeers=[],peerChannels=null,now=null,sharing:sharingOverride=null}=
    options&&typeof options==='object'?options:{};
  let cs=null,ts=null;
  try{cs=coordinator&&typeof coordinator.snapshot==='function'?coordinator.snapshot():null;}catch{cs=null;}
  try{ts=transport&&typeof transport.snapshot==='function'?transport.snapshot():null;}catch{ts=null;}
  const session=cs&&cs.session&&typeof cs.session==='object'?cs.session:null;
  const rawGrants=cs&&cs.grants&&Array.isArray(cs.grants.grants)?cs.grants.grants:[];
  const bindings=cs&&Array.isArray(cs.bindings)?cs.bindings:[];
  const tGrant=ts&&ts.grant&&typeof ts.grant==='object'?ts.grant:null;
  const tBinding=ts&&ts.binding&&typeof ts.binding==='object'?ts.binding:null;
  const tActive=ts&&ts.activeBinding&&typeof ts.activeBinding==='object'?ts.activeBinding:null;
  const usable=value=>typeof value==='string'&&value.length>0&&value.length<=128;
  const channelOf=(grant,fallbackPeer)=>{
    if(tBinding&&usable(tBinding.channelId)&&(!tGrant||!grant||!grant.grantId||tGrant.grantId===grant.grantId))return tBinding.channelId;
    if(tActive&&grant&&grant.grantId&&tActive.grantId===grant.grantId&&usable(tActive.channelId))return tActive.channelId;
    const binding=grant?bindings.find(b=>b&&typeof b==='object'&&
      b.participantId===grant.participantId&&
      (b.generation===undefined||b.generation===grant.generation)&&
      (b.slot===undefined||b.slot===grant.slot)&&
      (b.mode===undefined||b.mode===grant.mode)&&
      (b.grantId===undefined||b.grantId===grant.grantId)):null;
    if(binding){
      for(const key of ['channelId','channel','identifier'])if(usable(binding[key]))return binding[key];
    }
    if(grant)for(const key of ['channelId','channel'])if(usable(grant[key]))return grant[key];
    // Offered grants have no coordinator binding yet; resolve the wire channel
    // from the live peer channel table so revoking an unaccepted offer (and
    // every other row) carries the real channelId instead of participantId.
    if(peerChannels&&typeof peerChannels==='object'){
      const peerId=grant&&typeof grant.participantId==='string'?grant.participantId
        :(typeof fallbackPeer==='string'?fallbackPeer:'');
      if(usable(peerChannels[peerId]))return peerChannels[peerId];
    }
    return typeof fallbackPeer==='string'?fallbackPeer:'';
  };
  const rowOf=(g,peer,channelFallback)=>{
    const state=typeof g.state==='string'?g.state:'None';
    const phase=V2_PHASE_BY_STATE[state]||'none';
    const rawReason=(state==='Paused'||state==='paused'?g.pauseReason:g.endReason)||g.staleReason||'';
    const mode=typeof g.mode==='string'&&DEVICE_MODES.has(g.mode)?g.mode
      :(typeof g.type==='string'&&DEVICE_MODES.has(g.type)?g.type:'');
    let offerMs=0;
    if(phase==='offered'&&typeof g.offerDeadline==='number'&&Number.isFinite(g.offerDeadline)&&
       typeof now==='number'&&Number.isFinite(now)){
      offerMs=Math.max(0,Math.ceil(g.offerDeadline-now));
    }
    return {
      peer,channel:channelOf(g,channelFallback),phase,
      grant:typeof g.grantId==='string'?g.grantId:'',
      mode,slot:Number.isInteger(g.slot)?g.slot:0,
      reason:typeof rawReason==='string'?rawReason:'',
      state,generation:Number.isInteger(g.generation)?g.generation:0,
      round:Number.isInteger(g.round)?g.round:0,
      responseMs:null,retain:false,cause:'',recoveryMs:0,offerMs,askMs:0,updateRequired:false,
    };
  };
  const rows=[];
  const seen=new Set();
  for(const g of rawGrants){
    if(!g||typeof g!=='object')continue;
    const peer=typeof g.participantId==='string'?g.participantId:'';
    if(typeof g.grantId==='string')seen.add(g.grantId);
    rows.push(rowOf(g,peer,peer));
  }
  // Transport-only fallback: if no coordinator grant list is available (or it
  // is empty) still project the transport's current grant when present.
  if(!rows.length&&tGrant){
    const peer=typeof tGrant.participantId==='string'?tGrant.participantId
      :(tActive&&typeof tActive.participantId==='string'?tActive.participantId
        :(tBinding&&typeof tBinding.peerId==='string'?tBinding.peerId:''));
    if(!tGrant.grantId||!seen.has(tGrant.grantId))rows.push(rowOf(tGrant,peer,peer));
  }
  // A01 live integration: authenticated/bound peers without a grant still need
  // a watch row (with channel=wireId) so the host can choose a player and the
  // guest can render its host row. Never add a duplicate for a grant row.
  const idle=Array.isArray(idlePeers)?idlePeers:[];
  const idleSeen=new Set();
  for(const entry of idle){
    if(!entry||typeof entry!=='object'||typeof entry.peer!=='string'||!entry.peer||idleSeen.has(entry.peer))continue;
    idleSeen.add(entry.peer);
    if(rows.some(row=>row.peer===entry.peer))continue;
    const channel=usable(entry.channel)?entry.channel:entry.peer;
    rows.push(rowOf({},entry.peer,channel));
  }
  const resolvedRole=['host','guest','none'].includes(role)?role:'none';
  const sharing=typeof sharingOverride==='boolean'?sharingOverride
    :(!!(session&&session.lifecycle==='Active')||rows.some(row=>!!row.grant));
  let resolvedBackend=null;
  try{
    const value=typeof backend==='function'?backend():backend;
    if(value&&typeof value==='object')resolvedBackend={...value};
  }catch{resolvedBackend=null;}
  if(!resolvedBackend)resolvedBackend=honestBackendStatus();
  const snapshot={
    role:resolvedRole,sharing,peers:rows,backend:resolvedBackend,
    protocol:{version:2,legacyInput:false},
    hotkey:hotkey&&typeof hotkey==='object'?{...hotkey}:null,
    overlay:typeof overlay==='string'?overlay:'',
  };
  let reason=(session&&typeof session.pauseReason==='string'&&session.pauseReason)||'';
  if(!reason){
    for(let i=rows.length-1;i>=0;i--)if(rows[i].reason){reason=rows[i].reason;break;}
  }
  if(reason)snapshot.reason=reason;
  return snapshot;
}

// ---------------------------------------------------------------------------
// A01/A02 live runtime support: honest unavailable backend, minimal host/
// guest v2 runtime around PlayCoordinator + TransportV2Host/Endpoint and the
// optional async DeviceHost supervisor. No legacy v1 input is ever enabled.
// ---------------------------------------------------------------------------
class UnavailableDeviceBackend {
  constructor(){this.failure={ok:false,code:'BACKEND_ERROR',status:'NEEDS_INSTALL',reason:'DRIVER_NOT_INSTALLED',detail:'V2_BACKEND_UNAVAILABLE'};}
  supportsProfile(type,profile){const hostType=HOST_TYPE[type];return !!hostType&&profile===DEFAULT_PROFILES[type];}
  defaultProfile(type){return DEFAULT_PROFILES[type]||null;}
  info(){return {backend:'unavailable',version:'unavailable',capabilities:{gamepad:false,keyboard:false,mouse:false},xinput:{limit:4,physical:[],occupied:[],free:[]},profiles:{pad:[DEFAULT_PROFILES.pad],keyboard:[DEFAULT_PROFILES.keyboard],mouse:[DEFAULT_PROFILES.mouse]}};}
  createDevice(){return {...this.failure};}
  updateProfile(){return {...this.failure};}
  arm(){return {...this.failure};}
  applyInput(){return {...this.failure};}
  neutralize(){return {...this.failure};}
  destroyDevice(){return {...this.failure};}
  health(){return {ok:false,code:'NOT_FOUND',detail:'HANDLE'};}
  emergencyStop(){return {ok:true,emergency:true,cleared:false,neutralizedCount:0,devices:[]};}
  close(){return {ok:true};}
}

function sanitizeBackendStatus(value){
  if(!value||typeof value!=='object')return null;
  const strings=['driver','pad','keyboard','mouse','helper'];
  const out={};
  for(const key of strings){
    if(typeof value[key]==='string'&&/^[A-Z_]{1,40}$/.test(value[key]))out[key]=value[key];
  }
  return Object.keys(out).length?out:null;
}

function hostError(reply,fallback='BACKEND_ERROR'){
  const raw=reply&&typeof reply==='object'?reply:{};
  const code=typeof raw.code==='string'?raw.code:fallback;
  if(READINESS[code]){
    return {ok:false,code:'BACKEND_ERROR',status:code,reason:READINESS[code],detail:typeof raw.detail==='string'?raw.detail:code};
  }
  if(code==='BACKEND_ERROR'){
    const out={ok:false,code:'BACKEND_ERROR',reason:typeof raw.reason==='string'?raw.reason:'BACKEND_ERROR',detail:typeof raw.detail==='string'?raw.detail:'BACKEND_ERROR'};
    if(typeof raw.status==='string')out.status=raw.status;
    return out;
  }
  return {ok:false,code:code,detail:typeof raw.detail==='string'?raw.detail:code,
    ...(typeof raw.reason==='string'?{reason:raw.reason}:{}),
    ...(typeof raw.status==='string'?{status:raw.status}:{})};
}

class V2Runtime {
  constructor({role,route,roomInfo,now,emitPacket,emitStatus,diagnostics=null,backend=null,supervisor=null,launch=null,supervisorOptions={},backendStatus=null,allowMockBackend=false}={}){
    this.role=role==='guest'?'guest':'host';
    this.route=typeof route==='function'?route:()=>null;
    this.roomInfo=typeof roomInfo==='function'?roomInfo:()=>null;
    this.now=typeof now==='function'?now:()=>performance.now();
    this.emitPacket=typeof emitPacket==='function'?emitPacket:()=>{};
    this.emitStatus=typeof emitStatus==='function'?emitStatus:()=>{};
    this.diagnostics=diagnostics;
    this.backendStatusFn=typeof backendStatus==='function'?backendStatus:null;
    this.allowMockBackend=allowMockBackend===true;
    this.closed=false;
    this.backendFailure=null;
    this.sharing=false;
    this.channels=new Map();
    this.transports=new Map();
    this.guest=null;
    this.coordinator=null;
    // Only the host owns a DeviceHost child: a guest never creates virtual
    // devices, so spawning a supervisor/process there is pure overhead.
    this.supervisor=this.role==='host'?(supervisor||null):null;
    if(this.role==='host'&&!this.supervisor&&launch){
      try{this.supervisor=new deviceHost.DeviceHostSupervisor({launch,onEvent:event=>this.#onBackendEvent(event),...supervisorOptions});}
      catch{this.backendFailure={ok:false,code:'BACKEND_ERROR',detail:'SUPERVISOR_INIT'};}
    }
    this.shadow=null;
    if(this.role==='host'&&this.supervisor&&typeof deviceHost.ShadowDeviceBackend==='function'){
      this.shadow=new deviceHost.ShadowDeviceBackend({supervisor:this.supervisor});
      this.backend=this.shadow;
    }else{
      this.backend=backend||new UnavailableDeviceBackend();
    }
    this.supervisorStart=null;
    this.hostChain=Promise.resolve();
    this.pollQueued=false;
    this.lastBeat=new Map();
    this.fence=0;
    this.lastLegacy=null;
    const info=this.roomInfo()||{};
    const rawHostId=typeof info.hostId==='string'?info.hostId:'host';
    this.hostId=validWireId(rawHostId)?rawHostId:'host';
    this.selfId=typeof info.selfId==='string'&&validWireId(info.selfId)?info.selfId:this.hostId;
    this.sessionId=this.hostId; // deterministic per room; both sides know hostId.
    this.hostEpoch=1;
    if(this.role==='host')this.#initHost();
    if(this.supervisor){Promise.resolve().then(()=>this.ensureReady()).then(()=>this.emitStatus()).catch(()=>{});}
  }

  #initHost(){
    if(!this.backend)this.backend=new UnavailableDeviceBackend();
    this.coordinator=new PlayCoordinator({sessionId:this.sessionId,backend:this.backend,now:this.now,onEvent:e=>this.#onCoordEvent(e)});
    const prepared=this.coordinator.prepareSession({sessionId:this.sessionId,roomRef:'room-'+this.hostId,hostId:this.hostId,participants:[{id:this.hostId}]});
    if(!prepared.ok){this.backendFailure={ok:false,code:prepared.code||'INVALID_STATE',detail:'COORDINATOR_PREPARE'};return;}
    const activated=this.coordinator.activateSession({participantId:this.hostId,target:{id:'play-session'},consent:true});
    if(!activated.ok)this.backendFailure={ok:false,code:activated.code||'INVALID_STATE',detail:'COORDINATOR_ACTIVATE'};
  }

  #routeFor(peer){
    if(typeof peer!=='string'||!peer)return null;
    let r=null;
    try{r=this.route(peer);}catch{return null;}
    if(!r||!r.wire||!validWireId(r.wire.wireId))return null;
    const routeKey=validWireId(r.link?.route)?r.link.route:(validWireId(r.routeKey)?r.routeKey:'direct');
    return {peer,channelId:r.wire.wireId,routeKey,
      deviceId:typeof r.link?.card?.device==='string'?r.link.card.device:null,
      identityId:typeof r.link?.card?.id==='string'?r.link.card.id:null};
  }

  #diagRef(kind,raw){
    const pattern=kind==='dev'?/^dev-[0-9a-f]{12}$/:/^grant-[0-9a-f]{12}$/;
    let value=null;
    try{value=this.diagnostics?.ref?.(kind,raw);}catch{}
    if(typeof value==='string'&&pattern.test(value))return value;
    const text=String(raw??kind);
    let h1=0x811c9dc5,h2=0x9e3779b9;
    for(let i=0;i<text.length;i++){
      const c=text.charCodeAt(i);
      h1=Math.imul(h1^c,0x01000193)>>>0;
      h2=Math.imul(h2^c,0x85ebca6b)>>>0;
    }
    return kind+'-'+((h1.toString(16).padStart(8,'0')+h2.toString(16).padStart(8,'0')).slice(0,12));
  }

  #diagRecord(input){
    try{if(this.diagnostics?.record)this.diagnostics.record(input);}catch{}
  }

  #diagInt(value,min,max,fallback=0){
    const n=Number(value);
    if(!Number.isFinite(n))return fallback;
    return Math.max(min,Math.min(max,Math.trunc(n)));
  }

  #backendKind(){
    if(!this.supervisor)return 'mock';
    try{
      const st=this.supervisor.status?.();
      if(st&&(st.launchMode==='real'||st.mode==='real'))return 'hidmaestro';
      if(st&&(st.launchMode==='mock'||st.mode==='mock'))return 'mock';
    }catch{}
    return 'system';
  }

  #diagDeviceType(value){
    return ['gamepad','keyboard','mouse','keyboardMouse','unknown'].includes(value)?value:'unknown';
  }

  #diagModeFor(deviceType){
    if(deviceType==='gamepad'||deviceType==='pad')return 'pad';
    if(deviceType==='keyboard'||deviceType==='keyboardMouse')return 'keyboard';
    if(deviceType==='mouse')return 'mouse';
    return null;
  }

  #diagProfile(deviceType,profile){
    const allowed=new Set(['xbox-360-wired','keyboard','relative-mouse','absolute-mouse','unknown']);
    if(typeof profile==='string'&&allowed.has(profile))return profile;
    if(deviceType==='gamepad')return 'xbox-360-wired';
    if(deviceType==='keyboard'||deviceType==='keyboardMouse')return 'keyboard';
    if(deviceType==='mouse')return 'relative-mouse';
    return 'unknown';
  }

  #onCoordEvent(event){
    try{
      if(!event||typeof event!=='object')return;
      if(event.type==='grant.transition'&&typeof event.from==='string'&&typeof event.to==='string'){
        const from=String(event.from).toLowerCase(),to=String(event.to).toLowerCase();
        const map={offered:'offered',accepted:'accepted',active:'active',paused:'paused',revoked:'revoked',expired:'expired',none:'none'};
        if(map[from]&&map[to]){
          const reasonCode=typeof event.reason==='string'&&REASON_SET.has(event.reason)?event.reason:'UNKNOWN';
          const mode=typeof event.mode==='string'&&DEVICE_MODES.has(event.mode)?event.mode:null;
          const fields={from:map[from],to:map[to],...(mode?{mode}:{}),...(Number.isInteger(event.slot)&&event.slot>=0&&event.slot<=8?{slot:event.slot}:{})};
          const grantId=typeof event.grantId==='string'&&event.grantId?event.grantId:null;
          this.#diagRecord({event:'play.grant.transition',reasonCode,fields,...(grantId?{refs:{grant:grantId}}:{})});
        }
        return;
      }
      if(event.type==='device.created'&&typeof event.deviceId==='string'&&event.deviceId){
        const deviceType=this.#diagDeviceType(event.deviceType);
        const fields={deviceType,deviceRef:this.#diagRef('dev',event.deviceId),backend:this.#backendKind(),profile:this.#diagProfile(deviceType,event.profile)};
        if(Number.isInteger(event.logicalSlot)&&event.logicalSlot>=0&&event.logicalSlot<=8)fields.logicalSlot=event.logicalSlot;
        if(Number.isInteger(event.slot)&&event.slot>=0&&event.slot<=8)fields.slot=event.slot;
        if(!Object.hasOwn(fields,'slot')&&!Object.hasOwn(fields,'logicalSlot'))fields.slot=0;
        if(Number.isInteger(event.xinputIndex)&&event.xinputIndex>=0&&event.xinputIndex<=3)fields.xinputIndex=event.xinputIndex;
        if(Number.isInteger(event.generation))fields.generation=this.#diagInt(event.generation,0,1000000000,0);
        this.#diagRecord({event:'play.device.created',fields});
        const mode=this.#diagModeFor(deviceType);
        this.#diagRecord({event:'play.input.device',fields:{deviceType,action:'connected',...(mode?{mode}:{})}});
        return;
      }
      if(event.type==='device.profile.changed'){
        const deviceType=this.#diagDeviceType(event.deviceType);
        const mode=this.#diagModeFor(deviceType);
        this.#diagRecord({event:'play.input.device',fields:{deviceType,action:'profile_changed',...(mode?{mode}:{})}});
        return;
      }
      if(event.type==='device.destroyed'){
        const deviceType=this.#diagDeviceType(event.deviceType);
        const mode=this.#diagModeFor(deviceType);
        this.#diagRecord({event:'play.input.device',fields:{deviceType,action:'disconnected',...(mode?{mode}:{})}});
        return;
      }
      if(event.type==='device.watchdog'&&typeof event.deviceId==='string'&&event.deviceId){
        const reasonCode=typeof event.reason==='string'&&REASON_SET.has(event.reason)?event.reason:'DEVICE_LEASE_EXPIRED';
        this.#diagRecord({event:'play.device.watchdog',reasonCode,fields:{
          deviceRef:this.#diagRef('dev',event.deviceId),
          generation:this.#diagInt(event.generation,0,1000000000,0),
          elapsedMs:this.#diagInt(event.elapsedMs,0,86400000,0),
          neutralObserved:event.neutralObserved===true,
        }});
      }
    }catch{/* diagnostics never affect control flow */}
  }

  #onBackendEvent(event){
    try{
      if(!event||typeof event!=='object')return;
      if(event.type==='watchdog'){
        const first=Array.isArray(event.devices)&&event.devices[0]?event.devices[0]:null;
        const raw=first&&typeof first.handle==='string'&&first.handle?first.handle:'devicehost-watchdog';
        const reasonCode=typeof event.reason==='string'&&REASON_SET.has(event.reason)?event.reason:'DEVICE_LEASE_EXPIRED';
        const elapsed=Number.isFinite(event.overdueMs)?event.overdueMs:(Number.isFinite(event.elapsedMs)?event.elapsedMs:event.leaseMs);
        this.#diagRecord({event:'play.device.watchdog',reasonCode,fields:{
          deviceRef:this.#diagRef('dev',raw),
          generation:this.#diagInt(first&&first.generation!==undefined?first.generation:event.generation,0,1000000000,0),
          elapsedMs:this.#diagInt(elapsed,0,86400000,0),
          neutralObserved:event.neutralObserved===true,
        }});
        return;
      }
      if(event.type==='failure'){
        const failure=this.#normalizeFailure(event.failure||{code:event.code,reason:event.reason,detail:event.detail});
        this.backendFailure=this.backendFailure&&this.backendFailure.stderr?this.backendFailure:failure;
        try{
          const owned=this.shadow&&this.shadow.contexts?this.shadow.contexts.size:0;
          const exitKind=failure.detail==='REQUEST_TIMEOUT'||failure.reason==='REQUEST_TIMEOUT'?'timeout':'unexpected';
          this.#diagRecord({event:'play.device.host.exit',reasonCode:'DEVICE_HOST_EXIT',fields:{exitKind,ownedDevices:Math.max(0,Math.min(64,owned)),safetyDisposition:owned>0?'unknown':'no_devices'}});
        }catch{}
        if(this.role==='host')this.#enqueueHost(async()=>{await this.#failAllClosed('BACKEND_ERROR');});
        return;
      }
      if(event.type==='exit'){
        if(event.expected===true)return;
        try{
          const owned=this.shadow&&this.shadow.contexts?this.shadow.contexts.size:0;
          const exitKind=typeof event.signal==='string'&&event.signal?'killed':(Number.isInteger(event.exitCode)&&event.exitCode!==0?'crashed':'unexpected');
          this.#diagRecord({event:'play.device.host.exit',reasonCode:'DEVICE_HOST_EXIT',fields:{exitKind,ownedDevices:Math.max(0,Math.min(64,owned)),safetyDisposition:owned>0?'unknown':'no_devices'}});
        }catch{}
        const failure={ok:false,code:'BACKEND_ERROR',reason:'DEVICE_HOST_EXIT',detail:'DEVICE_HOST_EXIT',
          ...(Number.isInteger(event.exitCode)?{exitCode:event.exitCode}:{}),
          ...(typeof event.signal==='string'&&event.signal?{signal:event.signal}:{}),
          ...(typeof event.stderr==='string'&&event.stderr?{stderr:event.stderr}:{})};
        this.backendFailure=this.backendFailure||failure;
        if(this.role==='host')this.#enqueueHost(async()=>{await this.#failAllClosed('BACKEND_ERROR');});
        return;
      }
      if(['closed','protocol_error'].includes(event.type)){
        const failure={ok:false,code:'BACKEND_ERROR',detail:event.detail||event.type};
        this.backendFailure=this.backendFailure||failure;
        if(this.role==='host')this.#enqueueHost(async()=>{await this.#failAllClosed('BACKEND_ERROR');});
      }
    }catch{}
  }

  #onTransportEvent(event){
    try{
      if(!event||typeof event!=='object'||event.type!=='play.input.metrics')return;
      const fields={
        intervalMs:this.#diagInt(event.intervalMs,100,600000,100),
        reportCount:this.#diagInt(event.reportCount,0,2147483647,0),
        droppedCount:this.#diagInt(event.droppedCount,0,2147483647,0),
        sequenceGapCount:this.#diagInt(event.sequenceGapCount,0,2147483647,0),
        queueDepth:this.#diagInt(event.queueDepth,0,1000000,0),
      };
      if(typeof event.applyP95Ms==='number'&&Number.isFinite(event.applyP95Ms)&&event.applyP95Ms>=0)fields.applyP95Ms=Math.min(600000,event.applyP95Ms);
      if(Number.isInteger(event.sampleCount)&&event.sampleCount>=0)fields.sampleCount=Math.min(2147483647,event.sampleCount);
      this.#diagRecord({event:'play.input.metrics',fields});
    }catch{}
  }

  #liveRoute(peer){return this.#routeFor(peer);}

  #addHostParticipant(peer){
    try{
      const has=this.coordinator.session.participants&&this.coordinator.session.participants.has(peer);
      if(!has)this.coordinator.session.addParticipant({id:peer});
    }catch{}
  }

  #bindHost(info){
    const existing=this.transports.get(info.peer);
    if(existing&&!existing.transport.closed&&existing.channelId===info.channelId&&existing.routeKey===info.routeKey)return {ok:true,reused:true};
    if(existing){
      existing.revision=(existing.revision||0)+1;
      this.channels.delete(info.peer);
      this.transports.delete(info.peer);
      try{existing.transport.disconnect('ROUTE_REPLACED');}catch{}
      this.#enqueueHost(async()=>{const flushed=await this.#flushBackend();if(!flushed.ok)this.emitStatus();});
    }
    this.#addHostParticipant(info.peer);
    let transport=null;
    try{transport=new TransportV2Host({coordinator:this.coordinator,now:this.now,onEvent:e=>this.#onTransportEvent(e)});}
    catch{return {ok:false,code:'BACKEND_ERROR',detail:'TRANSPORT_CREATE'};}
    const auth=transport.authenticatePeer({participantId:info.peer,peerId:info.peer,routeKey:info.routeKey,channelId:info.channelId,deviceId:info.deviceId,identityId:info.identityId});
    if(!auth.ok){try{transport.disconnect('NOT_AUTHORIZED');}catch{}return {ok:false,code:auth.code||'NOT_AUTHORIZED',detail:auth.detail||'BINDING'};}
    const entry={peer:info.peer,channelId:info.channelId,routeKey:info.routeKey,transport,revision:0};
    this.transports.set(info.peer,entry);
    this.channels.set(info.peer,entry);
    return {ok:true};
  }

  #bindGuest(info){
    if(this.guest&&this.guest.channelId===info.channelId&&this.guest.routeKey===info.routeKey&&!this.guest.endpoint.closed)return {ok:true,reused:true};
    if(this.guest){try{this.guest.endpoint.disconnect('ROUTE_REPLACED');}catch{}this.guest=null;this.channels.clear();}
    let endpoint=null;
    try{endpoint=new TransportV2Endpoint({role:'guest',sessionId:this.sessionId,hostEpoch:this.hostEpoch,now:this.now,onEvent:e=>this.#onTransportEvent(e)});}
    catch{return {ok:false,code:'BACKEND_ERROR',detail:'ENDPOINT_CREATE'};}
    const auth=endpoint.authenticate({peerId:this.hostId,routeKey:info.routeKey,channelId:info.channelId});
    if(!auth.ok)return {ok:false,code:auth.code||'NOT_AUTHORIZED',detail:auth.detail||'BINDING'};
    const hello=endpoint.startHello();
    if(!hello.ok)return {ok:false,code:hello.code||'BACKEND_ERROR',detail:hello.detail||'HELLO'};
    this.guest={endpoint,peerId:this.hostId,channelId:info.channelId,routeKey:info.routeKey};
    this.channels.set(this.hostId,{peer:this.hostId,channelId:info.channelId,routeKey:info.routeKey});
    this.#sendPackets(this.hostId,info.channelId,hello.packet?[hello.packet]:[]);
    return {ok:true};
  }

  bind(peer,channelId){
    if(this.closed)return {ok:false,code:'INVALID_STATE',detail:'CLOSED'};
    if(!validWireId(channelId))return {ok:false,code:'INVALID_ARGUMENT',detail:'CHANNEL'};
    const info=this.#routeFor(peer);
    if(!info||info.channelId!==channelId)return {ok:false,code:'NOT_AUTHORIZED',detail:'ROUTE'};
    const result=this.role==='host'?this.#bindHost(info):this.#bindGuest(info);
    if(result.ok)this.emitStatus();
    return result;
  }

  hasChannel(peer,channelId){const entry=this.channels.get(peer);return !!entry&&entry.channelId===channelId;}
  hasChannels(){return this.channels.size>0;}

  #sendPackets(peer,channelId,packets){
    if(this.closed)return;
    for(const packet of packets||[]){
      if(!packet||typeof packet.raw!=='string')continue;
      this.emitPacket({type:'play-packet',peer,channel:channelId,data:packet.raw,fast:packet.fast===true});
    }
  }

  #normalizeFailure(reply){
    const value=reply&&typeof reply==='object'?reply:{ok:false,code:'BACKEND_ERROR',detail:'BACKEND_ERROR'};
    const out={
      ok:false,code:typeof value.code==='string'?value.code:'BACKEND_ERROR',
      ...(typeof value.detail==='string'?{detail:value.detail}:{}),
      ...(typeof value.status==='string'?{status:value.status}:{}),
      ...(typeof value.reason==='string'?{reason:value.reason}:{}),
    };
    if(Number.isInteger(value.exitCode))out.exitCode=value.exitCode;
    if(typeof value.signal==='string'&&/^[A-Za-z0-9_+.-]{1,32}$/.test(value.signal))out.signal=value.signal;
    if(typeof value.stderr==='string'&&value.stderr.trim())out.stderr=value.stderr.trim().slice(0,480);
    if(typeof value.spawnError==='string'&&value.spawnError.trim())out.spawnError=value.spawnError.trim().slice(0,240);
    return out;
  }

  receive(peer,channelId,data,fast){
    if(this.closed)return false;
    const entry=this.channels.get(peer);
    if(!entry||entry.channelId!==channelId)return false;
    if(this.role==='guest'){
      if(!this.guest)return false;
      let res={ok:false};
      try{res=this.guest.endpoint.receive(data,{fast:fast===true,peerId:this.hostId,routeKey:this.guest.routeKey,channelId:this.guest.channelId});}catch{res={ok:false,code:'BACKEND_ERROR'};}
      if(res.ok||res.op)this.emitStatus();
      return res.ok===true;
    }
    const token=this.fence, revision=entry.revision||0;
    this.#enqueueHost(()=>this.#receiveHost(entry,data,fast,token,revision));
    return true;
  }

  #entryCurrent(entry,revision=null,token=null){
    if(this.closed||this.channels.get(entry.peer)!==entry||this.transports.get(entry.peer)!==entry)return false;
    if(revision!==null&&(entry.revision||0)!==revision)return false;
    if(token!==null&&this.fence!==token)return false;
    return true;
  }

  #frameOp(raw,fast){
    try{const decoded=decodeV2(raw,{fast:fast===true});return decoded.ok&&decoded.frame?decoded.frame.op:null;}catch{return null;}
  }

  #enqueueHost(fn){
    const task=this.hostChain.then(fn).catch(error=>{this.lastHostError=error&&error.stack?String(error.stack):String(error);return {ok:false,code:'BACKEND_ERROR',detail:'HOST_TASK'};});
    this.hostChain=task.then(()=>undefined);
    return task;
  }

  async #flushBackend(){
    if(this.backendFailure)return this.#normalizeFailure(this.backendFailure);
    if(!this.supervisor)return {ok:true};
    try{
      const res=await this.supervisor.flush();
      if(!res||!res.ok){
        const fail=this.#normalizeFailure(res);
        this.backendFailure=this.backendFailure||fail;
        return fail;
      }
      return {ok:true};
    }catch{
      const fail={ok:false,code:'BACKEND_ERROR',detail:'SUPERVISOR_FLUSH'};
      this.backendFailure=this.backendFailure||fail;
      return fail;
    }
  }

  async #receiveHost(entry,raw,fast,token,revision){
    if(!this.#entryCurrent(entry,revision))return;
    const op=this.#frameOp(raw,fast);
    // A safety stop (emergency/stop-all) invalidates already queued frames.
    // Keep the session-level hello so the peer connection can still negotiate.
    if(token!==this.fence&&op!=='hello')return;
    let res={ok:false,outbox:[]};
    try{res=entry.transport.receive(raw,{fast:fast===true,peerId:entry.peer,routeKey:entry.routeKey,channelId:entry.channelId,deferStart:true});}
    catch{return this.#failClosed(entry,{ok:false,code:'BACKEND_ERROR',detail:'TRANSPORT_RECEIVE'});}
    const outbox=Array.isArray(res.outbox)?res.outbox:[];
    const isInput=res.ok===true&&res.applied===true&&['edge','state','quick'].includes(res.op);
    if(isInput){
      const flushed=await this.#flushBackend();
      // Post-await fencing: drop stale route/grant/stop work before real apply/ACK.
      if(!this.#entryCurrent(entry,revision)||this.fence!==token)return;
      if(!flushed.ok)return this.#failClosed(entry,flushed);
      if(this.supervisor&&this.shadow){
        const applied=await this.#applyReal(entry,res,raw,fast);
        if(!this.#entryCurrent(entry,revision)||this.fence!==token)return;
        if(!applied.ok)return this.#failClosed(entry,applied);
      }
      if(!this.#entryCurrent(entry,revision)||this.fence!==token)return;
      this.#sendPackets(entry.peer,entry.channelId,outbox);
      this.emitStatus();
      return;
    }
    // Deferred accept: keep the transport grant in "accepted" while the real
    // DeviceHost creates the device (can take seconds on a slow host), without
    // blocking this host queue (heartbeats for active grants, stop/emergency).
    // start+beat are emitted only after flush() confirms the device exists.
    if(res.ok===true&&res.pendingStart){
      void this.#completePendingStart(entry,revision,token,res.pendingStart,outbox);
      return;
    }
    const flushed=await this.#flushBackend();
    if(!this.#entryCurrent(entry,revision))return;
    if(this.fence!==token&&op!=='hello')return;
    if(!flushed.ok&&outbox.some(packet=>packet&&(packet.op==='start'||packet.op==='beat'||packet.op==='ack')))return this.#failClosed(entry,flushed);
    this.#sendPackets(entry.peer,entry.channelId,outbox);
    if(!res.ok||outbox.length||res.watchdog)this.emitStatus();
  }

  async #completePendingStart(entry,revision,token,pending,pendingOutbox=[]){
    const flushed=await this.#flushBackend();
    if(!this.#entryCurrent(entry,revision)||this.fence!==token)return;
    if(!flushed.ok){
      await this.#enqueueHost(async()=>{
        if(!this.#entryCurrent(entry,revision)||this.fence!==token)return;
        await this.#failClosed(entry,flushed);
      });
      return;
    }
    await this.#enqueueHost(async()=>{
      if(!this.#entryCurrent(entry,revision)||this.fence!==token)return;
      let started=null;
      try{started=entry.transport.startAccepted(pending);}catch{started=null;}
      if(started&&started.ok){
        const packets=[...(Array.isArray(pendingOutbox)?pendingOutbox:[]),...(Array.isArray(started.outbox)?started.outbox:[])];
        if(packets.length)this.#sendPackets(entry.peer,entry.channelId,packets);
        this.emitStatus();
        return;
      }
      // Grant was stopped/revoked/fenced/expired while the device was being
      // created: do not start it. A hard activation/send failure is fenced
      // fail-closed so the guest never waits on a dead accepted grant.
      const why=started&&typeof started==='object'?started:{ok:false,code:'BACKEND_ERROR',detail:'START_FAILED'};
      const benign=['STALE_GENERATION','INVALID_STATE','UNSUPPORTED'].includes(why.code);
      if(!benign){
        await this.#failClosed(entry,why);
        return;
      }
      if(Array.isArray(pendingOutbox)&&pendingOutbox.length)this.#sendPackets(entry.peer,entry.channelId,pendingOutbox);
      this.emitStatus();
    });
  }

  async #applyReal(entry,res,raw,fast){
    const device=this.coordinator.devices.get(res.deviceId);
    const placeholder=device&&device.backendHandle;
    const real=placeholder&&this.shadow?this.shadow.realHandle(placeholder):null;
    if(!real)return {ok:false,code:'BACKEND_ERROR',detail:'NO_REAL_HANDLE'};
    const decoded=decodeV2(raw,{fast:fast===true});
    if(!decoded.ok)return {ok:false,code:'INVALID_ARGUMENT',detail:'SNAPSHOT_FRAME'};
    let applied=null;
    try{applied=await this.supervisor.applyInput({handle:real,report:decoded.frame.snapshot,generation:res.generation,ownerEpoch:device.ownerEpoch,type:device.type,logicalSlot:device.logicalSlot});}
    catch{return {ok:false,code:'BACKEND_ERROR',detail:'APPLY_FAILED'};}
    if(!applied||!applied.ok){
      const fail=this.#normalizeFailure(applied);
      // A typed UNSUPPORTED apply is a rejected snapshot, not a host failure:
      // the grant is still fenced below, but the DeviceHost stays healthy and
      // the host can offer again without a manual reconnect.
      if(fail.code!=='UNSUPPORTED')this.backendFailure=this.backendFailure||fail;
      return fail;
    }
    return {ok:true};
  }

  async #failClosed(entry,failure){
    const fail=this.#normalizeFailure(failure);
    entry.revision=(entry.revision||0)+1;
    try{
      if(entry.transport&&!entry.transport.closed){
        const revoked=entry.transport.revoke({reason:'BACKEND_ERROR'});
        if(revoked&&revoked.ok)this.#sendPackets(entry.peer,entry.channelId,revoked.outbox||[]);
        else entry.transport.disconnect('BACKEND_ERROR');
      }
    }catch{}
    this.emitStatus();
    return fail;
  }

  async #failAllClosed(reason){
    if(this.role!=='host')return;
    this.fence+=1;
    for(const entry of [...this.transports.values()]){
      entry.revision=(entry.revision||0)+1;
      try{
        if(entry.transport&&!entry.transport.closed){
          const revoked=entry.transport.revoke({reason});
          if(revoked&&revoked.ok)this.#sendPackets(entry.peer,entry.channelId,revoked.outbox||[]);
          else entry.transport.disconnect(reason);
        }
      }catch{}
    }
    this.emitStatus();
  }

  async ensureReady(){
    if(this.closed)return {ok:false,code:'INVALID_STATE',detail:'CLOSED'};
    if(this.backendFailure)return this.#normalizeFailure(this.backendFailure);
    if(!this.supervisor)return {ok:true};
    if(!this.supervisorStart){
      this.supervisorStart=Promise.resolve().then(()=>this.supervisor.start()).then(res=>res&&typeof res==='object'?res:{ok:false,code:'BACKEND_ERROR',detail:'SUPERVISOR_START'}).catch(()=>({ok:false,code:'BACKEND_ERROR',detail:'SUPERVISOR_START'}));
    }
    const ready=await this.supervisorStart;
    if(!ready.ok){
      let rich=this.#normalizeFailure(ready);
      try{const sf=this.supervisor.status?.().failure;if(sf&&typeof sf==='object')rich=this.#normalizeFailure(sf);}catch{}
      this.backendFailure=rich;
      this.emitStatus();
      return rich;
    }
    // If the driver was installed/removed after DeviceHost started, refresh the
    // child once (no devices exist at this point) so the probe is not stale.
    const synced=await this.syncBackend();
    if(synced&&synced.ok===false){
      const fail=this.#normalizeFailure(synced);
      this.backendFailure=this.backendFailure||fail;
      this.emitStatus();
      return fail;
    }
    return {ok:true};
  }

  // True while any virtual device can still receive input: an armed shadow
  // context or a live coordinator grant. Neutralized devices stay in
  // shadow.contexts by design (identity is kept), so contexts.size alone used
  // to block reconnect/sync forever after the first completed turn.
  #livePlaybackActive(){
    try{
      if(this.shadow&&this.shadow.contexts){
        for(const ctx of this.shadow.contexts.values())if(ctx&&ctx.armed===true)return true;
      }
      const list=this.coordinator&&this.coordinator.grants&&typeof this.coordinator.grants.list==='function'
        ?this.coordinator.grants.list():[];
      for(const g of list||[])if(g&&(g.state==='Accepted'||g.state==='Active'||g.state==='Paused'))return true;
    }catch{}
    return false;
  }

  // Re-read the driver probe and restart DeviceHost only when its cached probe
  // differs (or a driver command/reconnect explicitly asks to retry a failed
  // or latched child). Skipped while any virtual device exists so active input
  // is never dropped.
  async syncBackend({retryFailed=false,force=false}={}){
    try{
      if(this.closed||!this.supervisor)return {ok:false,skipped:true,code:'INVALID_STATE',detail:'NO_SUPERVISOR'};
      if(!force&&typeof this.backendStatusFn!=='function')return {ok:true,skipped:true};
      if(this.supervisor._restarting||this.supervisor._restartPromise)return {ok:true,skipped:true,reason:'RESTART_IN_PROGRESS'};
      if(this.supervisorStart){try{await this.supervisorStart;}catch{}}
      let st=null;try{st=this.supervisor.status?.();}catch{st=null;}
      if(!st)return {ok:true,skipped:true};
      if(!force&&(st.mode!=='real'||st.launchMode!=='real'))return {ok:true,skipped:true};
      if(force&&st.launchMode!=='real'&&st.launchMode!=='mock')return {ok:true,skipped:true,reason:'LAUNCH_MODE'};
      if(this.#livePlaybackActive())return {ok:true,skipped:true,reason:'ACTIVE_DEVICES'};
      let fresh=null;try{fresh=typeof this.backendStatusFn==='function'?sanitizeBackendStatus(this.backendStatusFn()):null;}catch{fresh=null;}
      const raw=fresh&&typeof fresh.driver==='string'?fresh.driver:null;
      const freshState=raw==='AVAILABLE'?'READY':raw;
      // Only a completed read-only probe is evidence of the driver state. A
      // bridge that reports probed=false (its fallback NEEDS_INSTALL while
      // the first probe is pending/failed, or no installer in a dev checkout)
      // must not trigger a DeviceHost restart, otherwise every ensureReady()
      // loops restart -> mismatch -> restart. A status source without the
      // flag (older fakes/tests) is treated as probed.
      const freshProbed=!(fresh&&fresh.probed===false);
      if(!force&&(!freshProbed||!freshState||!['READY','NEEDS_INSTALL','INCOMPATIBLE','DRIVER_SIGNATURE_INVALID'].includes(freshState)))return {ok:true,skipped:true};
      const target=freshState;
      if(this._syncTargetSeen!==target){this._syncTargetSeen=target;this._syncTried=null;}
      const cached=st.info&&typeof st.info.status==='string'?st.info.status:null;
      if(!force){
        if(st.failed||this.backendFailure){
          if(!retryFailed)return {ok:true,skipped:true};
        }else if(!st.started||cached===target||this._syncTried===target){
          return {ok:true,unchanged:true};
        }
      }
      if(typeof this.supervisor.restart!=='function')return {ok:true,skipped:true};
      this._syncTried=target;
      this.backendFailure=null;
      const res=await this.supervisor.restart();
      this.supervisorStart=Promise.resolve(res&&typeof res==='object'?res:{ok:false,code:'BACKEND_ERROR',detail:'SUPERVISOR_START'});
      if(!res||res.ok!==true){
        let fail=this.#normalizeFailure(res||{ok:false,code:'BACKEND_ERROR',detail:'SUPERVISOR_START'});
        try{
          const sf=this.supervisor.status?.().failure;
          if(sf&&typeof sf==='object'){
            const rich=this.#normalizeFailure(sf);
            for(const key of ['detail','reason','status','exitCode','signal','stderr','spawnError']){
              if(fail[key]===undefined&&rich[key]!==undefined)fail[key]=rich[key];
            }
          }
        }catch{}
        this.backendFailure=this.backendFailure||fail;
        return fail;
      }
      return res;
    }catch{return {ok:false,code:'BACKEND_ERROR',detail:'SYNC_FAILED'};}
  }

  // Manual "Reconnect DeviceHost": clear a latched failure and force one
  // clean restart. Active virtual devices are never torn down.
  async reconnectBackend(){
    if(this.closed)return {ok:false,code:'INVALID_STATE',reason:'SESSION_CLOSED',detail:'CLOSED'};
    if(!this.supervisor)return {ok:false,code:'INVALID_STATE',reason:'BACKEND_ERROR',detail:'SUPERVISOR_MISSING'};
    if(this.#livePlaybackActive()){
      return {ok:false,code:'BUSY',reason:'ACTIVE_DEVICES',detail:'ACTIVE_DEVICES'};
    }
    this.backendFailure=null;
    const res=await this.syncBackend({retryFailed:true,force:true});
    if(res&&res.skipped){
      return {ok:false,code:'BUSY',reason:'RECONNECT_SKIPPED',detail:res.reason||'RECONNECT_SKIPPED'};
    }
    return res;
  }

  failureDetails(){
    return this.#readinessCause(null);
  }

  #readinessCause(cause=null){
    if(cause&&typeof cause==='object')return this.#normalizeFailure(cause);
    if(this.backendFailure)return this.#normalizeFailure(this.backendFailure);
    if(this.supervisor){
      try{
        const st=this.supervisor.status?.();
        if(st&&st.failed&&st.failure)return this.#normalizeFailure(st.failure);
        if(st&&st.started&&typeof this.supervisor.readyRefusal==='function'){
          const r=this.supervisor.readyRefusal();
          if(r)return this.#normalizeFailure(r);
        }
      }catch{}
    }
    return null;
  }

  uiBackendStatus(){
    const helper=honestBackendStatus().helper;
    const fromFn=()=>{try{const value=this.backendStatusFn();return sanitizeBackendStatus(value);}catch{return null;}};
    if(this.supervisor&&typeof this.supervisor.statusUi==='function'){
      const st=sanitizeBackendStatus(this.supervisor.statusUi());
      if(st)return {helper,...st};
    }
    const explicit=fromFn();
    if(explicit)return {helper,...explicit};
    try{
      const info=this.backend&&typeof this.backend.info==='function'?this.backend.info():null;
      if(info&&typeof info==='object'&&String(info.backend||'').includes('mock')){
        return {driver:'MOCK',pad:'MOCK',keyboard:'MOCK',mouse:'MOCK',helper};
      }
    }catch{}
    if(this.backendFailure||!this.backend||this.backend instanceof UnavailableDeviceBackend){
      return {driver:'NEEDS_INSTALL',pad:'NEEDS_INSTALL',keyboard:'NEEDS_INSTALL',mouse:'NEEDS_INSTALL',helper};
    }
    return {driver:'UNAVAILABLE',pad:'UNAVAILABLE',keyboard:'UNAVAILABLE',mouse:'UNAVAILABLE',helper};
  }

  canOfferBackend(){
    if(this.role!=='host'||this.backendFailure||this.closed)return false;
    if(this.supervisor&&typeof this.supervisor.status==='function'){
      try{
        const st=this.supervisor.status();
        if(st&&st.readyForInput)return true;
        if(this.allowMockBackend&&st&&st.mode==='mock')return true;
      }catch{}
      return false;
    }
    if(this.backendStatusFn){try{const st=this.backendStatusFn();if(st&&['AVAILABLE','OK'].includes(st.pad))return true;}catch{}}
    if(this.allowMockBackend)return true;
    return false;
  }

  refusal(mode='pad',cause=null){
    const status=this.uiBackendStatus();
    const key=mode==='keyboard'?'keyboard':mode==='mouse'?'mouse':'pad';
    let value=typeof status[key]==='string'?status[key]:'NEEDS_INSTALL';
    const fail=this.#readinessCause(cause);
    const failStatus=fail&&typeof fail.status==='string'?fail.status:null;
    if(value==='NEEDS_INSTALL'||failStatus==='NEEDS_INSTALL'){
      const code=fail&&typeof fail.detail==='string'&&fail.detail?fail.detail:null;
      return systemInputRefusal({mode,status:'NEEDS_INSTALL',...(code&&code!=='NEEDS_INSTALL'?{backendCode:code}:{})});
    }
    const readiness=['NOT_ELEVATED','INCOMPATIBLE','DRIVER_SIGNATURE_INVALID'].includes(failStatus);
    if(readiness&&(value==='UNAVAILABLE'||value==='READY'||value==='NEEDS_INSTALL'))value=failStatus;
    if(!['NOT_ELEVATED','INCOMPATIBLE','DRIVER_SIGNATURE_INVALID','UNAVAILABLE','READY','MOCK'].includes(value))value='UNAVAILABLE';
    const reason=(fail&&typeof fail.reason==='string'&&fail.reason)||READINESS[value]||'BACKEND_NOT_READY';
    const backendCode=(fail&&typeof fail.detail==='string'&&fail.detail)
      ||(fail&&typeof fail.reason==='string'&&fail.reason)
      ||(this.supervisor?'BACKEND_NOT_READY':'DEVICE_HOST_NOT_CONFIGURED');
    const result={
      ok:false,code:'BACKEND_ERROR',detail:'SYSTEM_INPUT_NOT_READY',reason,status:value,mode,
      message:'REMOTE_PLAY_SYSTEM_INPUT_UNAVAILABLE',backendCode,
    };
    if(fail&&Number.isInteger(fail.exitCode))result.exitCode=fail.exitCode;
    if(fail&&typeof fail.signal==='string')result.signal=fail.signal;
    if(fail&&typeof fail.stderr==='string')result.stderr=fail.stderr;
    if(fail&&typeof fail.spawnError==='string')result.spawnError=fail.spawnError;
    return Object.freeze(result);
  }

  async offer(peer,channelId,slot,mode){
    if(this.role!=='host')return {ok:false,code:'NOT_AUTHORIZED',detail:'ROLE'};
    if(this.closed)return {ok:false,code:'INVALID_STATE',detail:'CLOSED'};
    if(!DEVICE_MODES.has(mode))return legacyUpdateRefusal({peer,channel:channelId,mode,slot});
    if(!Number.isInteger(slot)||slot<1||slot>8)return false;
    const entry=this.channels.get(peer);
    if(!entry||entry.channelId!==channelId)return {ok:false,code:'NOT_AUTHORIZED',detail:'V2_NOT_BOUND'};
    return this.#enqueueHost(async()=>{
      if(this.closed||this.channels.get(peer)!==entry)return {ok:false,code:'INVALID_STATE',detail:'CLOSED'};
      const ready=await this.ensureReady();
      if(!ready.ok)return this.refusal(mode,ready);
      if(this.closed||this.channels.get(peer)!==entry)return {ok:false,code:'INVALID_STATE',detail:'CLOSED'};
      const live=this.#liveRoute(peer);
      if(!live||live.channelId!==channelId)return {ok:false,code:'NOT_AUTHORIZED',detail:'ROUTE'};
      if(!this.canOfferBackend())return this.refusal(mode);
      let res={ok:false,outbox:[]};
      try{res=entry.transport.offer({participantId:peer,slot,type:mode});}catch{return {ok:false,code:'BACKEND_ERROR',detail:'OFFER'};}
      if(!res.ok){
        const out=this.#normalizeFailure(res);
        return {...out,detail:res.detail||out.detail};
      }
      this.#sendPackets(peer,channelId,res.outbox||[]);
      this.emitStatus();
      return {ok:true,grant:res.grant};
    });
  }

  stopGrant(peer,channelId,reason='USER_REVOKE'){
    const entry=this.channels.get(peer);
    if(!entry||entry.channelId!==channelId)return {ok:false,code:'NOT_AUTHORIZED',detail:'V2_NOT_BOUND'};
    if(this.role==='guest'){
      if(!this.guest)return false;
      const sent=this.guest.endpoint.sendStop(reason);
      if(!sent.ok)return {...this.#normalizeFailure(sent)};
      this.#sendPackets(this.hostId,this.guest.channelId,sent.packet?[sent.packet]:[]);
      this.emitStatus();
      return true;
    }
    const transportEntry=this.transports.get(peer);
    if(!transportEntry||transportEntry!==entry)return false;
    // Safety stop first: fence queued input, mutate coordinator and send the
    // stop/revoke frame synchronously. Only the backend neutralization waits.
    entry.revision=(entry.revision||0)+1;
    let res=null;
    try{res=transportEntry.transport.stop({reason});}catch{res=null;}
    if(!res||!res.ok){
      try{res=transportEntry.transport.revoke({reason});}catch{res=null;}
    }
    if(!res||!res.ok){
      try{transportEntry.transport.disconnect(reason);}catch{}
      this.emitStatus();
      return res?{...this.#normalizeFailure(res)}:false;
    }
    this.#sendPackets(peer,channelId,res.outbox||[]);
    this.emitStatus();
    return this.#enqueueHost(async()=>{
      const flushed=await this.#flushBackend();
      if(!flushed.ok){this.emitStatus();return this.#normalizeFailure(flushed);}
      this.emitStatus();
      return true;
    });
  }

  accept(peer,channelId){
    if(this.role!=='guest'||!this.guest||this.guest.channelId!==channelId)return false;
    if(peer!==this.hostId)return false;
    const sent=this.guest.endpoint.sendAccept();
    if(!sent.ok)return {...this.#normalizeFailure(sent)};
    this.#sendPackets(this.hostId,channelId,sent.packet?[sent.packet]:[]);
    this.emitStatus();
    return true;
  }

  resume(peer,channelId){
    if(this.role!=='guest'||!this.guest||this.guest.channelId!==channelId||peer!==this.hostId)return false;
    const sent=this.guest.endpoint.sendResume();
    if(!sent.ok)return {...this.#normalizeFailure(sent)};
    this.#sendPackets(this.hostId,channelId,sent.packet?[sent.packet]:[]);
    this.emitStatus();
    return true;
  }

  pause(peer,channelId){
    if(this.role==='guest'&&this.guest&&this.guest.channelId===channelId&&peer===this.hostId)return true;
    if(this.role==='host'&&this.hasChannel(peer,channelId))return true;
    return false;
  }

  sample(peer,channelId,snapshot){
    if(this.role!=='guest'||!this.guest||this.guest.channelId!==channelId||peer!==this.hostId)return false;
    const res=this.guest.endpoint.sample(snapshot);
    if(!res.ok)return {...this.#normalizeFailure(res)};
    this.#sendPackets(this.hostId,channelId,res.packets||[]);
    this.emitStatus();
    return {ok:true,seq:res.seq,edge:res.edge,changed:res.changed===true,packets:(res.packets||[]).length};
  }

  drop(peer,channelId){
    const entry=this.channels.get(peer);
    if(!entry||entry.channelId!==channelId)return false;
    entry.revision=(entry.revision||0)+1;
    this.channels.delete(peer);
    if(this.role==='guest'){
      try{this.guest?.endpoint.disconnect('ICE_DISCONNECTED');}catch{}
      this.guest=null;
      this.emitStatus();
      return true;
    }
    const transportEntry=this.transports.get(peer);
    this.transports.delete(peer);
    if(transportEntry){try{transportEntry.transport.disconnect('ICE_DISCONNECTED');}catch{}}
    this.emitStatus();
    if(transportEntry)this.#enqueueHost(async()=>{
      const flushed=await this.#flushBackend();
      if(!flushed.ok)this.emitStatus();
    });
    return true;
  }

  setSharing(active,target=null){
    this.sharing=active===true;
    if(this.role==='host'){
      // Target/share transitions must not apply input that was queued for the
      // previous target. The session-level hello still passes the fence.
      this.fence+=1;
    }
    if(this.role==='host'&&this.sharing){
      let id=null;
      if(typeof target==='string'&&validWireId(target))id=target;
      else if(target&&typeof target==='object'&&validWireId(String(target.id??'')))id=String(target.id);
      if(id)this.#enqueueHost(()=>{
        if(!this.closed&&this.coordinator&&this.coordinator.session.lifecycle==='Active'){
          try{this.coordinator.changeTarget({target:{id}});}catch{}
        }
      });
    }
    this.emitStatus();
  }

  stopAll(reason='USER_REVOKE'){
    if(this.closed)return Promise.resolve();
    if(this.role==='guest'){
      if(this.guest){
        const sent=this.guest.endpoint.sendStop(reason);
        if(sent.ok)this.#sendPackets(this.hostId,this.guest.channelId,sent.packet?[sent.packet]:[]);
      }
      this.emitStatus();
      return Promise.resolve();
    }
    // Emergency priority: execute fencing/stop synchronously before any queued
    // input, then await backend neutralization in the serialized queue.
    this.fence+=1;
    const outboxes=[];
    try{this.coordinator?.stopAllInput(reason);}catch{}
    for(const entry of [...this.transports.values()]){
      entry.revision=(entry.revision||0)+1;
      try{
        const p=entry.transport.poll();
        if(p&&p.ok&&Array.isArray(p.outbox)&&p.outbox.length)outboxes.push({entry,packets:p.outbox});
      }catch{}
    }
    for(const item of outboxes){
      const safe=item.packets.filter(packet=>packet&&['stop','revoke','pause'].includes(packet.op));
      if(safe.length)this.#sendPackets(item.entry.peer,item.entry.channelId,safe);
    }
    this.emitStatus();
    return this.#enqueueHost(async()=>{
      const flushed=await this.#flushBackend();
      this.emitStatus();
      return flushed.ok?{ok:true}:this.#normalizeFailure(flushed);
    });
  }

  poll(){
    if(this.closed)return Promise.resolve();
    if(this.role==='guest'){
      if(!this.guest)return Promise.resolve();
      try{
        const before=JSON.stringify(this.guest.endpoint.grantSummary());
        const rep=this.guest.endpoint.repair();
        if(rep&&rep.ok&&rep.packets&&rep.packets.length)this.#sendPackets(this.hostId,this.guest.channelId,rep.packets);
        this.guest.endpoint.poll();
        const after=JSON.stringify(this.guest.endpoint.grantSummary());
        if(before!==after)this.emitStatus();
      }catch{}
      return Promise.resolve();
    }
    // Heartbeats are sent synchronously on every poll tick, outside hostChain:
    // they never depend on backend effects, and queueing them behind a slow
    // create/apply (supervisor.flush() waits the whole #tail) starved active
    // grants into HEARTBEAT_TIMEOUT. Transport state is plain JS, so this
    // cannot race the serialized host tasks.
    const now=this.now();
    let beatChanged=false;
    for(const entry of [...this.transports.values()]){
      if(!entry.transport||entry.transport.closed){this.lastBeat.delete(entry.peer);continue;}
      let grant=null;try{grant=entry.transport.endpoint.grant;}catch{grant=null;}
      if(grant&&grant.state==='active'){
        const last=this.lastBeat.get(entry.peer)??-Infinity;
        if(now-last>=80){
          this.lastBeat.set(entry.peer,now);
          let beat=null;try{beat=entry.transport.heartbeat();}catch{beat=null;}
          if(beat&&beat.ok&&beat.outbox&&beat.outbox.length){
            this.#sendPackets(entry.peer,entry.channelId,beat.outbox);
            beatChanged=true;
          }
        }
      }else this.lastBeat.delete(entry.peer);
    }
    if(beatChanged)this.emitStatus();
    if(this.pollQueued)return Promise.resolve();
    this.pollQueued=true;
    return this.#enqueueHost(async()=>{
      this.pollQueued=false;
      if(this.closed)return;
      let changed=false;
      for(const entry of [...this.transports.values()]){
        if(entry.transport.closed)continue;
        let p=null;
        try{p=entry.transport.poll();}catch{p=null;}
        if(p&&p.ok&&p.outbox&&p.outbox.length){
          const flushed=await this.#flushBackend();
          if(!flushed.ok)await this.#failClosed(entry,flushed);else this.#sendPackets(entry.peer,entry.channelId,p.outbox);
          changed=true;
        }
        if(p&&(p.watchdog||p.metrics))changed=true;
      }
      if(changed)this.emitStatus();
    });
  }

  projectStatus({sharing,hotkey=null,overlay='',backend=null}={}){
    let coordinatorView=null;
    if(this.coordinator){
      coordinatorView={snapshot:()=>{
        const snap=this.coordinator.snapshot();
        const bindings=Array.isArray(snap.bindings)?snap.bindings.map(binding=>({...binding,
          channelId:this.channels.get(binding.participantId)?.channelId||null})):[];
        return {...snap,bindings};
      }};
    }
    let transportView=null;
    if(this.role==='guest'&&this.guest){
      const endpoint=this.guest.endpoint;
      const rawGrant=typeof endpoint.grantSummary==='function'?endpoint.grantSummary():null;
      const ended=!!rawGrant&&['ended','fenced','expired'].includes(String(rawGrant.state||'').toLowerCase());
      const grant=rawGrant&&!ended?{...rawGrant,participantId:this.guest.peerId,hostEpoch:this.hostEpoch}:null;
      const binding=endpoint.binding?{...endpoint.binding}:{peerId:this.hostId,routeKey:this.guest.routeKey,channelId:this.guest.channelId};
      transportView={snapshot:()=>({sessionId:this.sessionId,hostEpoch:this.hostEpoch,binding,grant,
        activeBinding:grant&&['active','paused'].includes(String(grant.state).toLowerCase())?{...binding,participantId:this.guest.peerId,grantId:grant.grantId,generation:grant.generation,round:grant.round,slot:grant.slot,type:grant.type}:null,
        closed:endpoint.closed===true})};
    }
    const idlePeers=[...this.channels.values()].map(entry=>({peer:entry.peer,channel:entry.channelId}));
    const peerChannels={};
    for(const [peer,entry] of this.channels)if(entry&&typeof entry.channelId==='string')peerChannels[peer]=entry.channelId;
    const explicitSharing=this.role==='host'?sharing===true:undefined;
    return projectV2Status({coordinator:coordinatorView,transport:transportView,role:this.role,backend,hotkey,overlay,idlePeers,peerChannels,
      now:typeof this.now==='function'?this.now():null,
      ...(typeof explicitSharing==='boolean'?{sharing:explicitSharing}:{})});
  }

  async close(){
    if(this.closed){await (this.closePromise||Promise.resolve());return;}
    this.closed=true;
    this.channels.clear();
    let closeResult=null;
    try{
      if(this.role==='host'&&this.coordinator){
        try{this.coordinator.closeSession();}catch{}
        for(const entry of this.transports.values()){try{entry.transport.disconnect('SESSION_CLOSED');}catch{}}
      }else if(this.guest){try{this.guest.endpoint.disconnect('SESSION_CLOSED');}catch{}}
    }catch{}
    this.transports.clear();this.guest=null;
    const finish=(async()=>{
      try{
        // Lifecycle teardown (PnP destroy) can take seconds; 350 ms killed
        // DeviceHost mid-destroy and left emergencyStop unconfirmed. The
        // supervisor still bounds the wait and the client caps emergencyStop.
        if(this.supervisor&&typeof this.supervisor.close==='function')closeResult=await this.supervisor.close({emergency:true,timeoutMs:2500});
        else if(this.backend&&typeof this.backend.close==='function'){try{closeResult=this.backend.close();}catch{}}
      }catch{closeResult={ok:false};}
      return closeResult;
    })();
    this.closePromise=finish;
    await finish;
  }
}

function playIPC({handle,route,emit,focused,shortcut,now=()=>performance.now(),overlay,diagnostics=null,role=null,backend=null,roomInfo=null,v2Backend=null,v2BackendFactory=null,v2BackendStatus=null,v2Supervisor=null,v2Launch=null,v2SupervisorOptions={},v2AllowMock=false,hidmaestro=null,logger=null}){
  const playSessionId=randomUUID();
  const MODES=DEVICE_MODES;
  const roleOf=()=>{try{const value=typeof role==='function'?role():'none';return ['host','guest','none'].includes(value)?value:'none';}catch{return 'none';}};
  const logDeviceHost=(message,extra)=>{try{if(logger&&typeof logger.warn==='function')logger.warn(message,extra);}catch{/* logging must not affect control flow */}};
  function hidmaestroStatus(){
    if(!hidmaestro||typeof hidmaestro.status!=='function')return null;
    try{
      const raw=hidmaestro.status();
      const clean=sanitizeBackendStatus(raw);
      if(clean&&raw&&typeof raw.probed==='boolean')clean.probed=raw.probed;
      return clean;
    }catch{return null;}
  }
  function runtimeFailure(rt=runtime){
    if(!rt||typeof rt.failureDetails!=='function')return null;
    try{
      const value=rt.failureDetails();
      if(!value||typeof value!=='object')return null;
      const failure={};
      if(typeof value.code==='string')failure.code=value.code;
      if(typeof value.status==='string')failure.status=value.status;
      if(typeof value.reason==='string')failure.reason=value.reason;
      if(typeof value.detail==='string')failure.detail=value.detail;
      if(typeof failure.detail==='string')failure.backendCode=failure.detail;
      else if(typeof failure.reason==='string')failure.backendCode=failure.reason;
      if(Number.isInteger(value.exitCode))failure.exitCode=value.exitCode;
      if(typeof value.signal==='string'&&value.signal)failure.signal=value.signal;
      if(typeof value.stderr==='string'&&value.stderr)failure.stderr=value.stderr;
      if(typeof value.spawnError==='string'&&value.spawnError)failure.spawnError=value.spawnError;
      return Object.keys(failure).length?failure:null;
    }catch{return null;}
  }
  function backendStatus(){
    const helper=honestBackendStatus().helper;
    const probe=hidmaestroStatus();
    let value=null;
    if(runtime){const live=runtime.uiBackendStatus();if(live)value=live;}
    if(!value){
      if(typeof backend==='function'){
        try{const candidate=backend();if(candidate&&typeof candidate==='object')value=candidate;}catch{/* Fall through to the honest default. */}
      }
      if(!value)value=honestBackendStatus();
    }
    const out={...value,helper:value.helper||helper};
    const failure=runtimeFailure();
    if(failure)out.failure=failure;
    // Driver probe (installer plan) is kept separate from system-input
    // readiness: READY only means the kernel driver is installed, never that
    // DeviceHost has opened HIDMaestro and can accept input.
    if(probe&&typeof probe.driver==='string'){
      out.driverProbe=probe.driver;
      // probed=false means the read-only installer probe has not completed
      // yet (or failed): the UI shows "checking" instead of a false NEEDS_INSTALL.
      if(typeof probe.probed==='boolean')out.driverProbed=probe.probed;
      if(!runtime){
        out.driver=probe.driver;
        const inputs=['READY','AVAILABLE'].includes(probe.driver)?'UNAVAILABLE':probe.driver;
        out.pad=inputs;out.keyboard=inputs;out.mouse=inputs;
      }
    }
    return out;
  }
  function systemInputRefusalFor(mode,status){
    const current=status||backendStatus();
    const key=mode==='pad'?'pad':mode==='keyboard'?'keyboard':'mouse';
    if(current[key]!=='AVAILABLE'&&current[key]!=='OK'){
      const value=typeof current[key]==='string'?current[key]:'NEEDS_INSTALL';
      if(value==='NEEDS_INSTALL')return systemInputRefusal({mode,status:value});
      if(READINESS[value])return Object.freeze({ok:false,code:'BACKEND_ERROR',detail:'SYSTEM_INPUT_NOT_READY',reason:READINESS[value],status:value,mode,message:'REMOTE_PLAY_SYSTEM_INPUT_UNAVAILABLE'});
      const failure=current.failure&&typeof current.failure==='object'?current.failure:null;
      const fallbackCode=runtime&&!runtime.supervisor?'DEVICE_HOST_NOT_CONFIGURED':'RUNTIME_NOT_CONNECTED';
      return Object.freeze({ok:false,code:'BACKEND_ERROR',detail:'SYSTEM_INPUT_NOT_READY',reason:'BACKEND_NOT_READY',status:value,mode,message:'REMOTE_PLAY_SYSTEM_INPUT_UNAVAILABLE',
        backendCode:(failure&&typeof failure.backendCode==='string'&&failure.backendCode)||fallbackCode,
        ...(failure&&Number.isInteger(failure.exitCode)?{exitCode:failure.exitCode}:{}),
        ...(failure&&typeof failure.signal==='string'?{signal:failure.signal}:{}),
        ...(failure&&typeof failure.stderr==='string'?{stderr:failure.stderr}:{}),
        ...(failure&&typeof failure.spawnError==='string'?{spawnError:failure.spawnError}:{})});
    }
    // Even if a backend probe is injected as available, the legacy v1
    // channel is not a fallback. System input must enter through transport-v2
    // and the local DeviceHost, which are not wired to this legacy facade.
    return Object.freeze({ok:false,code:'UNSUPPORTED',detail:'V2_RUNTIME_NOT_CONNECTED',reason:'BACKEND_ERROR',mode,status:current[key]});
  }
  function diag(kind,data){
    if(!diagnostics?.record||!data)return;
    try{
      const refs={gameSession:playSessionId};
      if(data.grantId){const g=diagnostics.ref?.('grant',data.grantId);if(g)refs.grant=g;}
      if(kind==='session'){
        diagnostics.record({event:'play.session.transition',fields:{from:data.from,to:data.to,hostEpoch:0},refs});
      }
    }catch{/* Diagnostics must never affect control flow. */}
  }
  let pending=null,expiry=null,activeToken='',timer=null,registered=false,panel=null,overlayState='',snapshot;
  let runtime=null,lastLegacy=null,closing=Promise.resolve();
  const panelHotkey={accelerator:DEFAULT_PLAY_HOTKEY,registered:false,reason:'uninitialized'};
  let hotkeyWanted=false;
  function ensureRuntime(forcedRole=null){
    if(runtime&&!runtime.closed)return runtime;
    const role=roleOf();
    // The Play panel and device status are host-side views even before a room
    // exists; creating the host runtime here starts DeviceHost so an elevated
    // launch reports AVAILABLE without waiting for a guest v2 channel bind.
    const targetRole=forcedRole||(role==='guest'?'guest':'host');
    let resolvedBackend=null;
    try{
      if(typeof v2BackendFactory==='function')resolvedBackend=v2BackendFactory();
      else if(typeof v2Backend==='function')resolvedBackend=v2Backend();
      else if(v2Backend)resolvedBackend=v2Backend;
    }catch{resolvedBackend=null;}
    runtime=new V2Runtime({role:targetRole,route,roomInfo,now,emitPacket:event=>emit(event),
      emitStatus:()=>publishStatus(),diagnostics,
      backend:resolvedBackend,supervisor:v2Supervisor,launch:v2Launch,supervisorOptions:v2SupervisorOptions,
      backendStatus:v2BackendStatus||(hidmaestro?()=>hidmaestroStatus():null)||(typeof backend==='function'?backend:null),allowMockBackend:v2AllowMock===true});
    return runtime;
  }
  function publishStatus(){
    const legacy=lastLegacy||{peers:[],sharing:session.sharing,reason:'',remote:false,protocol:{version:2,legacyInput:false},hotkey:hotkeyInfo(),overlay:overlayState,role:roleOf()};
    let next=null;
    if(runtime&&!runtime.closed){
      const base=runtime.projectStatus({sharing:session.sharing===true,hotkey:hotkeyInfo(),overlay:overlayState,backend:backendStatus()});
      const rows=new Map();
      for(const row of base.peers||[])if(row&&typeof row.peer==='string')rows.set(row.peer,{...row});
      for(const old of legacy.peers||[]){
        if(!old||typeof old.peer!=='string')continue;
        const existing=rows.get(old.peer);
        if(existing){existing.askMs=Number.isFinite(old.askMs)?old.askMs:0;existing.updateRequired=!!old.updateRequired;}
        else rows.set(old.peer,{...old});
      }
      next={...base,runtime:'v2',peers:[...rows.values()],role:roleOf()||base.role,backend:backendStatus(),hotkey:hotkeyInfo(),overlay:overlayState,protocol:{version:2,legacyInput:false}};
      if(roleOf()==='host')next.sharing=!!session.sharing;
      if(legacy.reason&&!next.reason)next.reason=legacy.reason;
    }else{
      next={...legacy,overlay:overlayState,hotkey:hotkeyInfo(),role:roleOf()||legacy.role,backend:backendStatus()};
    }
    snapshot=next;
    // Safety stop (Ctrl+Shift+F9) is registered on both sides while any grant
    // row exists. Previously register() was only called from offer(), so a
    // guest in pad/mouse mode had no global emergency stop at all.
    if(snapshot.peers.some(row=>row.grant))register();
    else unregister();
    emit({type:'play-status',snapshot});
  }
  function ensureTimer(){
    if(timer)return;
    timer=setInterval(poll,40);timer.unref();
  }
  function hotkeyInfo(){
    return {accelerator:panelHotkey.accelerator,registered:panelHotkey.registered,reason:panelHotkey.reason,
      default:DEFAULT_PLAY_HOTKEY,presets:[...HOTKEY_PRESETS]};
  }
  function registerPanelHotkey(){
    if(!hotkeyWanted)return false;
    if(panel){panelHotkey.registered=false;panelHotkey.reason='overlay';return false;}
    if(panelHotkey.registered)return true;
    if(typeof shortcut?.register!=='function'){panelHotkey.registered=false;panelHotkey.reason='unavailable';return false;}
    try{
      const ok=shortcut.register(panelHotkey.accelerator,()=>{try{emit({type:'play-hotkey'});}catch{/* Closing window must not throw. */}});
      panelHotkey.registered=!!ok;
      panelHotkey.reason=ok?'ok':'conflict';
    }catch{panelHotkey.registered=false;panelHotkey.reason='invalid';}
    return panelHotkey.registered;
  }
  function unregisterPanelHotkey(){
    if(!panelHotkey.registered)return;
    try{shortcut?.unregister?.(panelHotkey.accelerator);}catch{}
    panelHotkey.registered=false;
    if(panelHotkey.reason==='ok')panelHotkey.reason='';
  }
  function restorePanelHotkey(){
    if(hotkeyWanted&&!panel&&!panelHotkey.registered)registerPanelHotkey();
  }
  function setHotkey(value){
    if(value===undefined){
      hotkeyWanted=true;registerPanelHotkey();
      return {ok:panelHotkey.registered&&panelHotkey.reason==='ok',...hotkeyInfo()};
    }
    const next=normalizeHotkey(value);
    if(!next)return {...hotkeyInfo(),ok:false,reason:'invalid'};
    hotkeyWanted=true;
    if(next===panelHotkey.accelerator&&(panelHotkey.registered||panelHotkey.reason==='overlay'))
      return {ok:panelHotkey.registered,...hotkeyInfo()};
    unregisterPanelHotkey();
    panelHotkey.accelerator=next;panelHotkey.reason='';
    registerPanelHotkey();
    return {ok:panelHotkey.registered,...hotkeyInfo()};
  }
  function statusPayload(){
    ensureRuntime();
    return {hotkey:hotkeyInfo(),overlay:overlayState,role:roleOf(),sharing:session.sharing,
      backend:backendStatus(),protocol:{version:2,legacyInput:false}};
  }
  async function driverCommand(op){
    if(!hidmaestro||typeof hidmaestro[op]!=='function')return {ok:false,code:'INSTALLER_MISSING',backend:backendStatus()};
    ensureRuntime();
    let result=null;
    try{result=await hidmaestro[op]();}catch{result=null;}
    if(!result||typeof result!=='object')result={ok:false,code:'INTERNAL_ERROR'};
    let sync=null;
    const rt=ensureRuntime();
    if(rt&&typeof rt.syncBackend==='function'){
      try{sync=await rt.syncBackend({retryFailed:true,...(op==='probe'?{}:{force:true})});}catch{sync=null;}
    }
    if(sync&&sync.ok===false){
      logDeviceHost('runtime sync failed',{op,backendCode:sync.detail||sync.reason||'BACKEND_ERROR',status:sync.status||null,reason:sync.reason||null,
        exitCode:Number.isInteger(sync.exitCode)?sync.exitCode:null,signal:sync.signal||null,stderr:sync.stderr||null,spawnError:sync.spawnError||null});
    }
    publishStatus();
    const runtimeInfo=sync&&typeof sync==='object'
      ?{ok:sync.ok!==false,skipped:sync.skipped===true,...(typeof sync.detail==='string'?{detail:sync.detail}:{}),...(Number.isInteger(sync.exitCode)?{exitCode:sync.exitCode}:{}),...(typeof sync.stderr==='string'?{stderr:sync.stderr}:{}),...(typeof sync.spawnError==='string'?{spawnError:sync.spawnError}:{})}
      :null;
    return {...result,...(runtimeInfo?{runtime:runtimeInfo}:{}),backend:backendStatus()};
  }
  async function reconnectBackend(){
    const active=ensureRuntime();
    if(!active)return {ok:false,code:'INVALID_STATE',reason:'BACKEND_ERROR',detail:'NO_RUNTIME',backend:backendStatus()};
    let probeResult=null;
    if(hidmaestro&&typeof hidmaestro.probe==='function'){
      try{probeResult=await hidmaestro.probe();}catch{probeResult=null;}
    }
    let res=null;
    try{res=typeof active.reconnectBackend==='function'?await active.reconnectBackend():{ok:false,code:'INVALID_STATE',reason:'BACKEND_ERROR',detail:'RECONNECT_UNAVAILABLE'};}
    catch{res={ok:false,code:'BACKEND_ERROR',reason:'RECONNECT_FAILED',detail:'RECONNECT_FAILED'};}
    publishStatus();
    const backend=backendStatus();
    if(!res||res.ok!==true){
      const failure=res&&typeof res==='object'?res:{ok:false,code:'BACKEND_ERROR',reason:'RECONNECT_FAILED',detail:'RECONNECT_FAILED'};
      const failureFromBackend=backend.failure&&typeof backend.failure==='object'?backend.failure:null;
      const status=typeof failure.status==='string'?failure.status
        :(failureFromBackend&&typeof failureFromBackend.status==='string'?failureFromBackend.status
          :(typeof backend.driver==='string'?backend.driver:'UNAVAILABLE'));
      const backendCode=typeof failure.detail==='string'&&failure.detail?failure.detail
        :(typeof failure.reason==='string'&&failure.reason?failure.reason
          :(failureFromBackend&&typeof failureFromBackend.backendCode==='string'?failureFromBackend.backendCode:'RECONNECT_FAILED'));
      const exitCode=Number.isInteger(failure.exitCode)?failure.exitCode:(failureFromBackend&&Number.isInteger(failureFromBackend.exitCode)?failureFromBackend.exitCode:null);
      const signal=typeof failure.signal==='string'?failure.signal:(failureFromBackend&&typeof failureFromBackend.signal==='string'?failureFromBackend.signal:null);
      const stderr=typeof failure.stderr==='string'?failure.stderr:(failureFromBackend&&typeof failureFromBackend.stderr==='string'?failureFromBackend.stderr:null);
      const spawnError=typeof failure.spawnError==='string'?failure.spawnError:(failureFromBackend&&typeof failureFromBackend.spawnError==='string'?failureFromBackend.spawnError:null);
      logDeviceHost('manual reconnect failed',{backendCode,status,reason:failure.reason||null,exitCode,signal,stderr,spawnError});
      return {...failure,ok:false,status,backendCode,...(exitCode!==null?{exitCode}:{}),...(signal?{signal}:{}),...(stderr?{stderr}:{}),...(spawnError?{spawnError}:{}),backend,...(probeResult?{probe:probeResult}:{})};
    }
    logDeviceHost('manual reconnect ok',{driver:backend.driver,pad:backend.pad,keyboard:backend.keyboard,mouse:backend.mouse});
    return {...res,ok:true,backend,...(probeResult?{probe:probeResult}:{})};
  }
  function clearPending(){
    clearTimeout(expiry);expiry=null;pending=null;
  }
  function expireSelection(){
    clearPending();
    if(!session.sharing)session.select(null);
  }
  function closePanel(){
    // Invalidate callbacks before destroying the native window and its watcher.
    const old=panel;panel=null;activeToken='';overlayState='';
    try{old?.close();}catch{} // The game or overlay may have already exited.
    restorePanelHotkey();
  }
  function offer(peer,channel,mode,slot){
    if(!session.sharing||overlay&&!panel)return false;
    if(!modePermissions(mode))return legacyUpdateRefusal({peer,channel:typeof channel==='string'?channel:''});
    if(!Number.isInteger(slot)||slot<1||slot>8)return false;
    if(!register())return 'shortcut';
    // Cutover: no grant, seat, device or legacy wire is created. Legacy
    // actions/pointer/both are refused with UPDATE_REQUIRED; new system modes
    // return a typed NEEDS_INSTALL / runtime-not-connected refusal.
    return systemInputRefusalFor(mode);
  }
  function startPanel(){
    if(!overlay)return;
    const token=activeToken;
    const valid=()=>token&&token===activeToken&&!!session.target;
    unregisterPanelHotkey();
    try{
      const next=overlay({target:session.target,
        read:()=>valid()?snapshot:null,
        foreground:active=>{if(valid())session.hostState(session.sharing,active);},
        gone:()=>{if(valid()){closePanel();session.stopAll('window');if(runtime){void runtime.stopAll('window');runtime.setSharing(false);}session.select(null);}},
        revoke:(peer,grant)=>{if(valid()){session.stop(peer,grant);const channel=runtime?.channels?.get?.(peer)?.channelId;if(channel)void runtime.stopGrant(peer,channel,'USER_REVOKE');}},
        status:value=>{
          if(!valid()||value===overlayState)return;
          overlayState=value;session.notify();
        }
      });
      if(!valid()){next?.close();restorePanelHotkey();return;}
      panel=next;
    }catch{panel=null;}
    if(!valid()){panel=null;restorePanelHotkey();return;}
    if(!panel){
      overlayState='unavailable';
      session.notify();
      restorePanelHotkey();
    }
  }
  function unregister(){
    if(!registered)return;
    shortcut.unregister(stopKey);registered=false;
  }
  function emergency(){
    session.stopAll('emergency');
    if(runtime){void runtime.stopAll('USER_REVOKE');runtime.setSharing(false);}
    unregister();
    publishStatus();
  }
  function register(){
    if(registered)return true;
    try{registered=shortcut.register(stopKey,emergency);}catch{return false;}
    return registered;
  }
  const session=new PlaySession({route,focused,now,diag,
    send:(peer,channel,data,fast)=>{
      emit({type:'play-packet',peer,channel,data,fast});return true;
    },
    changed:value=>{
      lastLegacy=value;
      publishStatus();
    }
  });
  const poll=()=>{
    if(pending&&now()>=pending.until)expireSelection();
    session.poll();
    if(runtime){const result=runtime.poll();if(result&&typeof result.catch==='function')result.catch(()=>{});}
    if(activeToken&&!session.sharing&&![...session.peers.values()].some(e=>e.grant)&&!(runtime&&runtime.hasChannels())){
      closePanel();session.select(null);
    }
    if(!session.peers.size&&!(runtime&&runtime.hasChannels())){clearInterval(timer);timer=null;}
  };
  const reset=()=>{
    closePanel();clearPending();clearInterval(timer);timer=null;
    const old=runtime;runtime=null;
    session.close();unregister();
    const pendingClose=old?Promise.resolve().then(()=>old.close()).catch(()=>{}):Promise.resolve();
    closing=Promise.allSettled([closing,pendingClose]).then(()=>undefined);
    return closing;
  };
  async function close(){
    const p=reset();
    await Promise.allSettled([p,closing]);
  }
  function selection(token,owner){
    const same=!session.sharing&&identical(session.target,owner);
    closePanel();clearPending();
    if(!same)session.select(null);
    if(validOwner(owner)){
      pending={token,owner,until:now()+15000};
      expiry=setTimeout(expireSelection,15000);expiry.unref();
    }
  }
  // A failed/cancelled display capture must not leave a stale pending Play
  // selection that could later be mistaken for an active share consent.
  // With no token, any pending selection is cleared (a new source supersedes it).
  function cancelSelection(token){
    if(!pending||(token!==undefined&&pending.token!==token))return false;
    clearPending();
    if(!session.sharing)session.select(null);
    return true;
  }
  handle('play',raw=>{
    if(!raw||typeof raw!=='object')return false;
    const {op,channel,peer,grant}=raw;
    if(op==='hotkey')return setHotkey(raw.accelerator);
    if(op==='status')return statusPayload();
    if(op==='driver-probe')return driverCommand('probe');
    if(op==='driver-install')return driverCommand('install');
    if(op==='driver-uninstall')return driverCommand('uninstall');
    if(op==='devicehost-reconnect')return reconnectBackend();
    if(op==='v2-route'){
      if(typeof peer!=='string'||!peer.length||peer.length>128)return null;
      let selected=null;try{selected=route(peer);}catch{selected=null;}
      const channelId=selected&&selected.wire&&selected.wire.wireId;
      return validWireId(channelId)?{protocol:2,channelId}:null;
    }
    if(op==='ask'){
      if(raw.peer!==undefined)return false;
      return session.ask();
    }
    if(op==='share'){
      if(!pending||pending.token!==raw.token||now()>=pending.until)return false;
      const owner=pending.owner;
      activeToken=pending.token;
      if(identical(session.target,owner))session.hostState(true,false);
      else session.select(owner);
      clearPending();startPanel();
      if(runtime)runtime.setSharing(true,owner);
      return true;
    }
    if(op==='seats'){
      const target=session.target;
      if(!target||!activeToken||raw.token!==activeToken||!focused())return null;
      const active=ensureRuntime();
      if(active&&active.role==='host'){
        const decide=()=>{
          if(!active||active.closed)return null;
          if(!active.canOfferBackend())return active.refusal('pad');
          if(!active.hasChannels())return systemInputRefusalFor('pad');
          return 'turn';
        };
        if(active.supervisor)return Promise.resolve().then(()=>active.ensureReady()).then(decide);
        return decide();
      }
      // Legacy window/helper seat probe removed. Report the typed system
      // input state instead of launching an input-capable helper.
      return systemInputRefusalFor('pad');
    }
    if(op==='park'){
      if(!activeToken||raw.token!==activeToken||!session.sharing)return false;
      closePanel();session.select(null);
      if(runtime){runtime.setSharing(false);void runtime.stopAll('USER_REVOKE');}
      return true;
    }
    if(op==='end'){
      if(!activeToken||raw.token!==activeToken)return false;
      closePanel();session.select(null);
      if(runtime){runtime.setSharing(false);void runtime.stopAll('USER_REVOKE');}
      return true;
    }
    if(op==='emergency'){emergency();return true;}
    if(typeof peer!=='string'||!peer.length||peer.length>128)return false;
    switch(op){
      case 'bind':{
        if(typeof channel!=='string'||!channel.length||channel.length>64)return false;
        let selected=null;try{selected=route(peer);}catch{selected=null;}
        const wireChannel=selected&&selected.wire&&selected.wire.wireId;
        if(validWireId(wireChannel)&&channel===wireChannel){
          const targetRole=selected&&selected.role==='guest'?'guest':(selected&&selected.role==='host'?'host':roleOf());
          if(targetRole!=='host'&&targetRole!=='guest')return false;
          const active=ensureRuntime(targetRole);if(!active)return false;
          const result=active.bind(peer,channel);
          if(!result||result.ok===false)return false;
          if(targetRole==='host'&&session.sharing)active.setSharing(true,session.target);
          ensureTimer();return true;
        }
        if(channel.length!==36||!session.bind(peer,channel))return false;
        ensureTimer();return true;
      }
      case 'drop':
        if(typeof channel!=='string')return false;
        if(runtime&&runtime.hasChannel(peer,channel)){runtime.drop(peer,channel);return true;}
        session.drop(peer,channel);return true;
      case 'receive':
        if(typeof raw.fast!=='boolean')return false;
        if(runtime&&runtime.hasChannel(peer,channel))return runtime.receive(peer,channel,raw.data,raw.fast);
        session.receive(peer,channel,raw.data,raw.fast);return true;
      case 'offer':{
        if(!focused()||raw.token!==activeToken||!activeToken)return false;
        const active=ensureRuntime();
        if(active&&active.role==='host'&&active.hasChannel(peer,channel)){
          if(!register())return 'shortcut';
          return active.offer(peer,channel,raw.slot,raw.mode);
        }
        return offer(peer,channel,raw.mode,raw.slot);
      }
      case 'accept':{
        if(!runtime||runtime.role!=='guest')return false;
        const ch=channel??runtime.channels.get(peer)?.channelId;
        return ch?runtime.accept(peer,ch):false;
      }
      case 'decline':{
        if(!runtime)return false;
        const ch=channel??runtime.channels.get(peer)?.channelId;
        return ch?runtime.stopGrant(peer,ch,'declined'):false;
      }
      case 'stop':{
        if(!runtime)return false;
        const ch=channel??runtime.channels.get(peer)?.channelId;
        return ch?runtime.stopGrant(peer,ch,typeof raw.reason==='string'?raw.reason:'USER_REVOKE'):false;
      }
      case 'pause':{
        if(!runtime)return false;
        const ch=channel??runtime.channels.get(peer)?.channelId;
        return ch?runtime.pause(peer,ch):false;
      }
      case 'resume':{
        if(!runtime||runtime.role!=='guest')return false;
        const ch=channel??runtime.channels.get(peer)?.channelId;
        return ch?runtime.resume(peer,ch):false;
      }
      case 'sample':{
        if(!runtime||runtime.role!=='guest')return false;
        const ch=channel??runtime.channels.get(peer)?.channelId;
        return ch&&raw.snapshot&&typeof raw.snapshot==='object'?runtime.sample(peer,ch,raw.snapshot):false;
      }
      default:return false;
    }
  });
  return {reset,close,selection,cancelSelection,poll,blur(){/* cutover: no guest grant exists to pause */}};
}
module.exports={playIPC,normalizeHotkey,modePermissions,projectV2Status,DEFAULT_PLAY_HOTKEY,HOTKEY_PRESETS,V2Runtime};
