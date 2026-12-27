// Viewer only. Reuse the room's existing stats; do not start a timer, signal
// the broadcaster, change the RTP receiver, or infer a fault from silence.
export class ScreenAudioRecovery {
  constructor({mixer,changed=()=>{},now=()=>performance.now()}){
    this.mixer=mixer;this.changed=changed;this.now=now;this.selection=null;
  }
  select(next){
    const s=this.selection;
    if(!next){this.selection=null;s?.scope.abort();return;}
    const {media,peerId,slot,track}=next;
    const requested=media.watchBuffer.preferences.get(peerId)||0;
    if(s&&s.media===media&&s.peerId===peerId&&s.slot===slot&&s.track===track&&s.requested===requested)return;
    s?.scope.abort();
    const scope=new AbortController();
    for(const event of ['mute','unmute','ended'])track.addEventListener?.(event,this.changed,{signal:scope.signal});
    this.selection={scope,media,peerId,slot,track,requested,pending:null,stalled:0,rough:0,
      clean:0,attempts:0,lastAttempt:-Infinity,stamp:null};
  }
  current(s=this.selection){
    if(!s||this.selection!==s)return false;
    const {media,peerId,slot,track}=s;
    return !media.closed&&peerId!==media.session.selfId&&media.watchBuffer.selected===peerId&&
      media.watchBuffer.interactive!==peerId&&!media.screenSubscriptions?.audioOnly&&
      media.peers.some(p=>p.id===peerId&&p.slot===slot&&p.sharing)&&
      media.videoSource(slot)!=='camera'&&media.getTrack(slot,'system')===track&&
      track?.kind==='audio'&&track.readyState==='live'&&this.mixer.getSetting(peerId,'system').active;
  }
  get busy(){return !!this.selection?.pending;}
  restart(){
    const s=this.selection;
    if(!this.current(s))return Promise.resolve(false);
    if(s.pending)return s.pending;
    s.stalled=s.rough=s.clean=0;s.attempts++;s.lastAttempt=this.now();
    const run=async()=>{
      if(!this.current(s))return false;
      const ok=await this.mixer.restartScreenAudio(s.peerId,s.track,s.scope.signal,()=>this.current(s));
      if(!ok||!this.current(s))return false;
      s.media.watchBuffer.recoverSound(s.peerId,s.track);
      return true;
    };
    s.pending=Promise.resolve().then(run).catch(()=>false).finally(()=>{
      s.pending=null;
      if(this.selection===s)this.changed();
    });
    this.changed();
    return s.pending;
  }
  observe(media,stats){
    const s=this.selection;
    if(!s||media!==s.media||s.pending||stats.peerId!==(media.isHost?s.peerId:media.session.hostId))return;
    if(!this.current(s)){this.select(null);return;}
    const reset=()=>{s.stalled=s.rough=s.clean=0;};
    const setting=this.mixer.getSetting(s.peerId,'system');
    if(stats.state!=='connected'||s.track.muted||!s.track.enabled||setting.muted||!setting.volume||
       this.mixer.deafened||!this.mixer.roomVolume){reset();return;}
    if(!stats.sampledAt||s.stamp===stats.sampledAt)return;
    s.stamp=stats.sampledAt;
    const ep=media.endpoints.get(stats.peerId);
    const lane=ep?.pc.getTransceivers().find(t=>t.receiver?.track===s.track);
    const row=lane?.mid!=null&&stats.audio?.find(a=>a.mid===lane.mid);
    if(!row||!(row.intervalSeconds>=.5&&row.intervalSeconds<=5&&row.receivedBytes>0)){reset();return;}
    const stalled=this.mixer.screenPlaybackStalled(s.peerId,s.track)||
      row.receivedSamples===0&&row.emittedSamples===0&&row.receivedBytes/row.intervalSeconds>=1024;
    // NetEQ speeding up and concealing samples can sound like broken
    // playback. Give a clean network time to settle before one local retry.
    // A user-selected long buffer can legitimately stretch playback.
    const rough=!s.requested&&row.lostPackets===0&&row.discardedPackets===0&&
      row.concealedPct>1.5&&row.acceleratedPct>2&&row.bufferMs>180;
    s.stalled=stalled?s.stalled+1:0;
    s.rough=rough?s.rough+1:0;
    s.clean=!stalled&&!rough&&row.receivedSamples>0&&row.emittedSamples>0&&
      Number.isFinite(row.concealedPct)&&row.concealedPct<=1&&Number.isFinite(row.acceleratedPct)&&row.acceleratedPct<=1?s.clean+1:0;
    if(s.clean>=3)s.attempts=0;
    if(this.now()-s.lastAttempt<20000)return;
    if(s.stalled>=2&&s.attempts<2||s.rough>=3&&!s.attempts)return this.restart();
  }
}
