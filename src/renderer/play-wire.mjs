// Signalling stays on the room channel. State and ordered transitions use
// independent lanes on the already authenticated, per-guest peer connection.
const reliable='link-play-control-v1',snapshots='link-play-state-v1';
export function playLabel(label){return label===reliable||label===snapshots;}
export class PlayWire {
  constructor({host,pc,peer,notify,current}){
    Object.assign(this,{host,pc,peer,notify,current});
    this.lanes=new Map();this.channel='';this.closed=false;
    this.budget=96;this.at=performance.now();
  }
  create(){
    if(!this.host||this.closed||this.lanes.size)return;
    try{
      this.attach(this.pc.createDataChannel(reliable,{ordered:true}));
      this.attach(this.pc.createDataChannel(snapshots,{ordered:false,maxRetransmits:0}));
    }catch{this.close();}
  }
  attach(lane){
    const label=lane.label,fast=label===snapshots;
    if(this.closed||!playLabel(label)||this.lanes.has(label)||lane.ordered===fast||
       lane.maxPacketLifeTime!=null||(fast?lane.maxRetransmits!==0:lane.maxRetransmits!=null)){
      lane.close();return;
    }
    this.lanes.set(label,lane);
    lane.onopen=()=>this.sync();
    lane.onclose=lane.onerror=()=>this.close();
    lane.onmessage=({data})=>{
      if(!this.channel||!this.live())return;
      const now=performance.now();
      this.budget=Math.min(96,this.budget+(now-this.at)*0.14);this.at=now;
      if(--this.budget<0||typeof data!=='string'||data.length>256){this.close();return;}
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
    }else if(!this.channel){
      this.channel=crypto.randomUUID();this.event('bind');
    }
  }
  send({channel,data,fast}){
    if(!this.channel||channel!==this.channel||!this.live()||typeof data!=='string'||data.length>256)return false;
    const lane=this.lanes.get(fast?snapshots:reliable);
    if(lane.bufferedAmount>4096){
      if(fast)return true; // Skip superseded motion. Native watchdog still applies.
      this.close();return false;
    }
    try{lane.send(data);return true;}catch{this.close();return false;}
  }
  close(){
    if(this.closed)return;
    this.closed=true;
    try{this.sync();}catch{} // The room bridge can already be disposed.
    this.channel='';
    for(const lane of this.lanes.values()){
      lane.onclose=lane.onmessage=lane.onerror=lane.onopen=null;
      try{lane.close();}catch{} // Release the other lane independently.
    }
    this.lanes.clear();
  }
}
