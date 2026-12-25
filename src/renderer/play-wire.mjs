// Play data channels on the already authenticated per-guest peer connection.
// v1 (link-play-*-v1) stays the default: RP-07 removed v1 remote input, so
// these lanes only let an old peer receive the typed update refusal (or a
// guest self-offer hint). v2 lanes (link-play-*-v2) mirror the lane names and
// byte limits of src/play/transport-v2.cjs; this class never interprets frames
// or applies input.
//
// A01 live v2: peer.mjs requests the authenticated wireId from main
// (playCommand op:'v2-route'), constructs PlayWire({protocol:'v2', channelId:
// wireId}) alongside the v1 compatibility wire, and advertises capability v1
// and v2. The v2 bind channel and transport-v2 auth binding share one ID.
const WIRE_ID_RE=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
export const PLAY_WIRE_V1=Object.freeze({
  protocol:1,
  lanes:Object.freeze({control:'link-play-control-v1',state:'link-play-state-v1'}),
  limits:Object.freeze({control:256,state:256}),
});
export const PLAY_WIRE_V2=Object.freeze({
  protocol:2,
  lanes:Object.freeze({control:'link-play-control-v2',state:'link-play-state-v2'}),
  limits:Object.freeze({control:1024,state:2048}),
});
export function isPlayChannelId(value){return typeof value==='string'&&WIRE_ID_RE.test(value);}
export function playChannelId(value){return isPlayChannelId(value)?value:null;}
export function playLabel(label){
  return label===PLAY_WIRE_V1.lanes.control||label===PLAY_WIRE_V1.lanes.state||
    label===PLAY_WIRE_V2.lanes.control||label===PLAY_WIRE_V2.lanes.state;
}
export function playLabelV2(label){return label===PLAY_WIRE_V2.lanes.control||label===PLAY_WIRE_V2.lanes.state;}
const encoder=typeof TextEncoder==='function'?new TextEncoder():null;
function wireBytes(value){return encoder?encoder.encode(value).length:value.length;}
export class PlayWire {
  constructor({host,pc,peer,notify,current,protocol='v1',channelId=null}={}){
    const spec=protocol==='v2'||protocol===2?PLAY_WIRE_V2
      :protocol==='v1'||protocol===1?PLAY_WIRE_V1:null;
    if(!spec)throw new TypeError('unsupported PlayWire protocol');
    let fixedChannel=null;
    if(channelId!==null&&channelId!==undefined){
      fixedChannel=playChannelId(channelId);
      if(!fixedChannel)throw new TypeError('invalid PlayWire channelId');
    }
    Object.assign(this,{host,pc,peer,notify,current});
    this.protocol=spec.protocol;this.spec=spec;
    this.reliable=spec.lanes.control;this.snapshots=spec.lanes.state;
    this.limits={...spec.limits};
    this.fixedChannel=fixedChannel;
    this.lanes=new Map();this.channel='';this.closed=false;
    this.early=[];
    // Inbound frame budget. transport-v2 accepts up to 130 input samples/s
    // plus 30 quick frames/s on the host side (and up to ~130 acks/s plus
    // 12.5 beats/s on the guest side). 220 frames/s refill with a 140 burst
    // leaves headroom above those protocol rates; a real flood still closes.
    this.budget=140;this.at=performance.now();
  }
  create(){
    if(!this.host||this.closed||this.lanes.size)return;
    try{
      this.attach(this.pc.createDataChannel(this.reliable,{ordered:true}));
      this.attach(this.pc.createDataChannel(this.snapshots,{ordered:false,maxRetransmits:0}));
    }catch{this.close();}
  }
  attach(lane){
    const label=lane.label,fast=label===this.snapshots;
    const known=label===this.reliable||label===this.snapshots;
    if(this.closed||!known||this.lanes.has(label)||lane.ordered===fast||
       lane.maxPacketLifeTime!=null||(fast?lane.maxRetransmits!==0:lane.maxRetransmits!=null)){
      lane.close();return;
    }
    this.lanes.set(label,lane);
    lane.onopen=()=>this.sync();
    lane.onclose=lane.onerror=()=>this.close();
    lane.onmessage=({data})=>{
      if(this.closed)return;
      const now=performance.now();
      this.budget=Math.min(140,this.budget+(now-this.at)*0.22);this.at=now;
      const limit=fast?this.limits.state:this.limits.control;
      if(--this.budget<0||typeof data!=='string'||wireBytes(data)>limit){this.close();return;}
      // The peer's first frame (v2 hello) can arrive before this side has both
      // lanes open and emitted bind. Keep a bounded early queue and deliver it
      // right after bind so the initial handshake is never dropped.
      if(!this.channel||!this.live()){if(this.early.length<16)this.early.push({data,fast});return;}
      this.event('receive',{data,fast});
    };
    this.sync();
  }
  event(op,extra={}){
    this.notify({op,peer:this.peer,channel:this.channel,...extra});
  }
  live(){
    return !this.closed&&this.current()&&this.pc.connectionState==='connected'&&
      !['failed','disconnected','closed'].includes(this.pc.iceConnectionState)&&
      this.lanes.size===2&&[...this.lanes.values()].every(l=>l.readyState==='open');
  }
  sync(){
    if(!this.live()){
      if(this.channel){this.event('drop');this.channel='';}
      return;
    }
    if(!this.channel){
      this.channel=this.fixedChannel||crypto.randomUUID();this.event('bind');
    }
    for(const item of this.early.splice(0))this.event('receive',item);
  }
  send({channel,data,fast}){
    const limit=fast?this.limits.state:this.limits.control;
    if(!this.channel||channel!==this.channel||!this.live()||typeof data!=='string'||wireBytes(data)>limit)return false;
    const lane=this.lanes.get(fast?this.snapshots:this.reliable);
    if(lane.bufferedAmount>4096){
      if(fast)return true; // Skip superseded motion. Native watchdog still applies.
      this.close();return false;
    }
    try{lane.send(data);return true;}catch{this.close();return false;}
  }
  close(){
    if(this.closed)return;
    this.closed=true;
    this.early.length=0;
    try{this.sync();}catch{} // The room bridge can already be disposed.
    this.channel='';
    for(const lane of this.lanes.values()){
      lane.onclose=lane.onmessage=lane.onerror=lane.onopen=null;
      try{lane.close();}catch{} // Release the other lane independently.
    }
    this.lanes.clear();
  }
}
