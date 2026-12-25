'use strict';

// RP-07 cutover: the v1 window-message remote input protocol and its eight
// key frames are removed. This module only recognises legacy v1 frames and
// builds an explicit typed refusal telling the peer to update Remote Play.
// It never validates, decodes into state or encodes input.
const LEGACY_VERSION=1;
const SUPPORTED_VERSION=2;
// Legacy data-channel labels are kept solely to receive an old peer's v1
// controls and answer with a refusal. No v1 grant or input is ever created.
const LEGACY_CONTROL_LANE='link-play-control-v1';
const LEGACY_STATE_LANE='link-play-state-v1';
const UPDATE_DETAIL='UPDATE_REQUIRED';
const UPDATE_REASON='LEGACY_INPUT_REMOVED';
const UPDATE_MESSAGE='REMOTE_PLAY_UPDATE_REQUIRED';
const SYSTEM_DETAIL='SYSTEM_INPUT_NOT_READY';
const SYSTEM_MESSAGE='REMOTE_PLAY_SYSTEM_INPUT_UNAVAILABLE';
const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);

function legacyLane(label){
  return label===LEGACY_CONTROL_LANE||label===LEGACY_STATE_LANE;
}

// Read-only detection of a legacy v1 frame. Unknown/malformed data is null.
// The returned object is only used to identify refusal targets (offer/grant);
// it is never applied as input.
function parseLegacy(data){
  if(typeof data!=='string'||!data.length||data.length>2048)return null;
  let message;
  try{message=JSON.parse(data);}catch{return null;}
  if(!message||typeof message!=='object'||Array.isArray(message)||message.v!==LEGACY_VERSION)return null;
  if(typeof message.op!=='string'||message.op.length>32)return null;
  return message;
}

function legacyUpdateRefusal(extra={}){
  return Object.freeze({
    ok:false,code:'UNSUPPORTED',detail:UPDATE_DETAIL,reason:UPDATE_REASON,
    minVersion:SUPPORTED_VERSION,supported:Object.freeze([SUPPORTED_VERSION]),
    message:UPDATE_MESSAGE,legacy:true,...extra,
  });
}

// New system input is only available through Remote Play 2.0 transport v2 and
// the HIDMaestro DeviceHost. Until that runtime is attached and the driver is
// ready, the live app returns this typed refusal instead of any legacy path.
function systemInputRefusal(extra={}){
  return Object.freeze({
    ok:false,code:'NEEDS_INSTALL',detail:SYSTEM_DETAIL,reason:'DRIVER_NOT_INSTALLED',
    status:'NEEDS_INSTALL',message:SYSTEM_MESSAGE,...extra,
  });
}

// Minimal v1-compatible refusal frames for an old host that offered a v1
// grant. They can only end/stop that grant (reason `unsupported` exists in
// the old decoder); they carry no input, no new grant and no capabilities.
function legacyRefusalFrames(grant){
  if(!id(grant))return [];
  return [
    JSON.stringify({v:LEGACY_VERSION,op:'ended',grant,reason:'unsupported'}),
    JSON.stringify({v:LEGACY_VERSION,op:'stop',grant}),
  ];
}

class Rate {
  constructor(perSecond,burst,now){
    this.perSecond=perSecond;this.burst=burst;this.tokens=burst;this.time=now;
  }
  take(now){
    this.tokens=Math.min(this.burst,this.tokens+Math.max(0,now-this.time)*this.perSecond/1000);
    this.time=now;
    if(this.tokens<1)return false;
    this.tokens--;return true;
  }
}

module.exports={
  LEGACY_VERSION,SUPPORTED_VERSION,LEGACY_CONTROL_LANE,LEGACY_STATE_LANE,
  UPDATE_DETAIL,UPDATE_REASON,UPDATE_MESSAGE,SYSTEM_DETAIL,SYSTEM_MESSAGE,
  legacyLane,parseLegacy,legacyUpdateRefusal,systemInputRefusal,legacyRefusalFrames,Rate,
};
