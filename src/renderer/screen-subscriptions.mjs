/* Optional per-viewer screen and system-sound demand. Voice and isolated
 * camera RTP lanes are not subscriptions. A legacy source can still reuse its
 * single video lane and therefore needs an explicit viewer on a modern host.
 * The host resolves current roster identities, never a sender-
 * supplied slot alone. Capability is agreed on the existing endpoint's offer/
 * answer; a legacy endpoint continues receiving the previous full media set.
 */
const VERSION=2;
const screenRoles=new Set(['screen','system','camera']);
const record=value=>!!value && typeof value==='object' && !Array.isArray(value);
const exact=(value,keys)=>record(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const equal=(a,b)=>a===b||!!a&&!!b&&a.peerId===b.peerId&&a.slot===b.slot;

export class ScreenSubscriptions {
  constructor(media,enabled=false){this.media=media;this.enabled=enabled===true;this.local=null;this.audioOnly=false;}

  peer(choice,viewer){
    if(!exact(choice,['peerId','slot']) || typeof choice.peerId!=='string' || !Number.isInteger(choice.slot))return null;
    return this.media.peers.find(p=>p.id===choice.peerId&&p.slot===choice.slot&&p.id!==viewer&&p.sharing===true&&this.media.allowed(p.slot,'screen')&&
      (this.media.visualNeedsSelection?.(p.slot)??this.media.videoSource(p.slot)!=='camera'))||null;
  }

  selected(peerId,directVideoReady=false){
    if(!this.enabled)return false;
    const p=this.media.peers.find(p=>p.id===peerId);
    const next=p&&this.peer({peerId:p.id,slot:p.slot},this.media.session.selfId)?{peerId:p.id,slot:p.slot}:null;
    // A direct game stream replaces only the forwarded screen of another guest.
    // Keep room audio subscribed and fall back as soon as the direct view ends.
    const audioOnly=directVideoReady===true&&!this.media.isHost&&!!next&&
      p.id!==this.media.session.hostId&&this.media.videoSource(p.slot)==='screen';
    if(equal(this.local,next)&&audioOnly===this.audioOnly)return false;
    this.local=next;this.audioOnly=audioOnly;return true;
  }

  prune(){
    if(!this.enabled)return;
    if(!this.peer(this.local,this.media.session.selfId)){this.local=null;this.audioOnly=false;}
    if(this.media.isHost)for(const ep of this.media.endpoints.values())if(!this.peer(ep.screenView,ep.id)){
      ep.screenView=null;ep.screenAudioOnly=false;
    }
  }

  sees(choice,viewer,slot){return this.peer(choice,viewer)?.slot===slot;}

  sourceWanted(ep,video=false){
    const slot=ep.remoteSlot;
    if(this.sees(this.local,this.media.session.selfId,slot))return true;
    // Unknown peers keep legacy behaviour until their answer proves support.
    for(const viewer of this.media.endpoints.values())if(viewer!==ep&&(viewer.pc.signalingState!=='closed')&&
      (!viewer.screenSubscriptions || ((!video||!viewer.screenAudioOnly)&&this.sees(viewer.screenView,viewer.id,slot))))return true;
    return false;
  }

  negotiation(ep,type){
    if(!this.enabled||!ep)return {};
    return this.media.isHost&&type==='offer'?{screenSubscription:VERSION,screenDemand:this.sourceWanted(ep)}:
      !this.media.isHost&&type==='answer'?{screenSubscription:VERSION,screenView:this.local,splitScreenDemand:1}:{};
  }

  receiveNegotiation(ep,data){
    // SDP signaling and the reliable control channel are independent. A later
    // retransmitted offer/answer must never undo a newer selection or cancel.
    if(!this.enabled||ep.screenSubscriptions||data.screenSubscription!==VERSION)return false;
    if(this.media.isHost&&data.type==='answer'){
      // Positive capability with an invalid choice never grants a screen.
      const p=this.peer(data.screenView,ep.id);
      ep.splitScreenDemand=data.splitScreenDemand===1;
      ep.screenSubscriptions=true;ep.screenView=p?{peerId:p.id,slot:p.slot}:null;return true;
    }
    if(!this.media.isHost&&ep.id===this.media.session.hostId&&data.type==='offer'){
      ep.screenSubscriptions=true;ep.screenDemand=data.screenDemand===true;return true;
    }
    return false;
  }

  control(ep){
    if(!this.enabled||!ep.screenSubscriptions)return null;
    if(!this.media.isHost)return {kind:'screen-view-v1',view:this.local,...(this.audioOnly?{audioOnly:true}:{})};
    // When every viewer already has this player's video, ask the source
    // to send system sound only. A single ordinary viewer needs the picture.
    const wanted=this.sourceWanted(ep);
    const soundOnly=wanted&&ep.splitScreenDemand&&!this.sourceWanted(ep,true);
    return {kind:'screen-demand-v1',wanted,...(soundOnly?{audioOnly:true}:{})};
  }

  receiveControl(ep,packet){
    if(!this.enabled||!ep.screenSubscriptions)return false;
    if(this.media.isHost&&packet?.kind==='screen-view-v1'){
      const audioOnly=packet.audioOnly===true;
      if(!exact(packet,audioOnly?['kind','view','audioOnly']:['kind','view']))return false;
      const choice=packet.view;
      if(choice===null&&!audioOnly){if(!ep.screenView)return false;ep.screenView=null;ep.screenAudioOnly=false;return true;}
      const peer=this.peer(choice,ep.id);
      if(!peer||audioOnly&&(peer.id===this.media.session.hostId||this.media.videoSource(peer.slot)!=='screen'))return false;
      if(equal(ep.screenView,choice)&&!!ep.screenAudioOnly===audioOnly)return false;
      ep.screenView={peerId:peer.id,slot:peer.slot};ep.screenAudioOnly=audioOnly;return true;
    }
    if(!this.media.isHost&&ep.id===this.media.session.hostId&&packet?.kind==='screen-demand-v1'&&typeof packet.wanted==='boolean'){
      const soundOnly=packet.wanted&&packet.audioOnly===true;
      if(!exact(packet,soundOnly?['kind','wanted','audioOnly']:['kind','wanted']))return false;
      if(ep.screenDemand===packet.wanted&&!!ep.soundOnly===soundOnly)return false;
      ep.screenDemand=packet.wanted;ep.soundOnly=soundOnly;return true;
    }
    return false;
  }

  channelClosed(ep){
    if(!this.enabled||!ep.screenSubscriptions)return false;
    if(this.media.isHost){const changed=!!ep.screenView;ep.screenView=null;ep.screenAudioOnly=false;return changed;}
    const changed=ep.screenDemand===true;ep.screenDemand=ep.soundOnly=false;return changed;
  }

  permits(ep,slot,role){
    if(!this.enabled||!ep.screenSubscriptions||!screenRoles.has(role))return true;
    if(role==='camera')return this.media.videoSource(slot)==='camera'&&this.media.allowed(slot,'screen')&&
      !(this.media.visualNeedsSelection?.(slot)??false);
    if(role==='system'&&this.media.videoSource(slot)==='camera')return false;
    // On v2 endpoints a camera has its own RTP lane. Never promote the
    // shared screen lane to an automatically forwarded camera lane.
    if(role==='screen'&&this.media.videoSource(slot)==='camera'&&
       !(this.media.visualNeedsSelection?.(slot)??false))return false;
    if(this.media.isHost)return !(role==='screen'&&ep.screenAudioOnly)&&this.sees(ep.screenView,ep.id,slot);
    return ep.id===this.media.session.hostId&&slot===this.media.selfSlot&&ep.screenDemand===true&&!(role==='screen'&&ep.soundOnly);
  }
}
