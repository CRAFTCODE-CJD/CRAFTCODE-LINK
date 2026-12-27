import {nativeGame} from './game-capture.mjs';
import {gameReport,acceptsReport} from './game-latency.mjs';
import {isFastGameTrack} from './stream-profile.mjs';
import {PlayWire,playLabel} from './play-wire.mjs';
import {tr} from './locale.mjs';
/* CRAFTCODE LINK media plane. Host-owned star topology. Account calls use authorized ICE services. */
import { WatchBuffer } from './watch-buffer.mjs';
import { LinkQuality, audioContinuity, mediaAudioReserve, voicePlayoutPressure, systemPlayoutPressure } from './link-quality.mjs';
import { streamRelays } from './relay-settings.mjs';
import { MediaRelayRoute, DirectPathCheck, DirectRouteUpgrade, RouteRecoveryEvidence, mediaIceGeneration, directCheckServers, directUpgradeSnapshot, directMediaCandidate, directMediaDescription, bridgeOnlyDescription, isMediaRelayCandidate, mediaRelayDescription } from './media-relay-route.mjs';
import { videoSamples, activeOutboundVideo, activeVideoRows } from './video-stats.mjs';
import { outboundAudioSamples } from './audio-stats.mjs';
import { ScreenSubscriptions } from './screen-subscriptions.mjs';
import { ScreenSenderCodec } from './stream-codec.mjs';
export const MAX_PARTICIPANTS = 8;
export const ROLES = Object.freeze(['voice', 'screen', 'system']);
const VISUAL_ROLES = Object.freeze([...ROLES, 'camera']);
const videoRole = role => role==='screen'||role==='camera';
export const UDP_MIN = 45832;
export const UDP_MAX = 45863;
// Interface notifications can precede Chromium's actual rebind by many seconds.
// One bounded watch per endpoint coalesces repeated notifications and never forces
// ICE restart while the selected path is demonstrably alive.
const ROUTE_WATCH_INTERVAL=4000, ROUTE_WATCH_WINDOW=24000, ROUTE_WATCH_LIMIT=36000, ROUTE_PROBE_TIMEOUT=3500;
const MIN_RESTART_INTERVAL=1500, ESTABLISHED_FALLBACK_AFTER=6000;

export function trackIndex(slot, role) {
  const r = ROLES.indexOf(role);
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_PARTICIPANTS || r < 0) throw new Error('Invalid media slot');
  return slot * ROLES.length + r;
}

export function trackIdentity(index) {
  if (!Number.isInteger(index) || index < 0 || index >= MAX_PARTICIPANTS * ROLES.length) return null;
  return { slot: Math.floor(index / ROLES.length), role: ROLES[index % ROLES.length] };
}

// Project WebRTC reports onto an allowlist. Never serialize raw RTCStatsReport.
export function inboundCounters(report,identity=trackIdentity) {
  const bySlot = new Map();
  const clocks = new Map();
  for (const stat of report.values()) {
    if (stat.type !== 'inbound-rtp' || !/^\d+$/.test(stat.mid)) continue;
    const raw = identity(Number(stat.mid));
    if (!raw || stat.kind !== (videoRole(raw.role) ? 'video' : 'audio')) continue;
    const track = raw.role==='camera'?{slot:raw.slot,role:'screen'}:raw;
    const row = bySlot.get(track.slot) ?? { slot: track.slot, voiceBytes: 0, screenBytes: 0, systemBytes: 0, framesDecoded: 0 };
    row[track.role + 'Bytes'] += stat.bytesReceived || 0;
    if (track.role === 'screen') row.framesDecoded += stat.framesDecoded || 0;
    bySlot.set(track.slot, row);
    if (raw.role === 'camera' || track.role === 'voice' || !Number.isFinite(stat.estimatedPlayoutTimestamp) || stat.estimatedPlayoutTimestamp <= 0) continue;
    const packetAge = stat.timestamp - stat.lastPacketReceivedTimestamp;
    if (!Number.isFinite(packetAge) || packetAge < 0 || packetAge > 1000) continue;
    const clock = clocks.get(track.slot) || new Map();
    // Two live SSRCs for one role are ambiguous during a handover.
    clock.set(track.role, clock.has(track.role) ? null : stat.estimatedPlayoutTimestamp);
    clocks.set(track.slot, clock);
  }
  for (const [slot, clock] of clocks) {
    if (Number.isFinite(clock.get('system')) && Number.isFinite(clock.get('screen'))) {
      bySlot.get(slot).estimatedScreenSkewMs = Math.round(clock.get('system') - clock.get('screen'));
    }
  }
  return [...bySlot.values()].sort((a, b) => a.slot - b.slot);
}

export function validIPv4(address) {
  return typeof address === 'string' && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(address)
    && address.split('.').every(x => Number(x) <= 255 && String(Number(x)) === x)
    && address !== '0.0.0.0' && Number(address.split('.')[0]) < 224;
}

/** Advertise a USER-CONFIGURED, same-port NAT mapping, never a discovered address. */
export function forwardedCandidate(init, address, min = UDP_MIN, max = UDP_MAX) {
  if (!init || typeof init.candidate !== 'string' || !validIPv4(address)) return null;
  const p = init.candidate.trim().split(/\s+/);
  if (p.length < 8 || !p[0].startsWith('candidate:') || p[2].toLowerCase() !== 'udp' || p[6] !== 'typ' || p[7] !== 'host') return null;
  const port = Number(p[5]);
  if (!Number.isInteger(port) || port < min || port > max || p[4] === address) return null;
  if (p[4].includes(':')) return null; // This release's explicit forwarding mode is IPv4 only.
  const component = Number(p[1]);
  if (component !== 1 && component !== 2) return null;
  const localAddress = validIPv4(p[4]) ? p[4] : '0.0.0.0';
  const priority = (100 * 2 ** 24) + (65535 * 256) + (256 - component);
  const extras = [];
  for (let i = 8; i + 1 < p.length; i += 2) {
    if (['generation', 'ufrag', 'network-id', 'network-cost'].includes(p[i])) extras.push(p[i], p[i + 1]);
  }
  return {
    candidate: [`candidate:cl${p[0].slice(10)}`, component, 'udp', priority, address, port,
      'typ', 'srflx', 'raddr', localAddress, 'rport', port, ...extras].join(' '),
    sdpMid: init.sdpMid ?? null,
    sdpMLineIndex: init.sdpMLineIndex ?? null,
    ...(init.usernameFragment ? { usernameFragment: init.usernameFragment } : {}),
  };
}

// A bundled Opus payload number must have identical fmtp across ALL m-lines.
// Microphone capture remains mono/64kbps; system capture can negotiate stereo.
export function stereoDescription(description) {
  const sections = description.sdp.split(/(?=^m=)/m);
  let index = -1;
  const sdp = sections.map(section => {
    if (!section.startsWith('m=')) return section;
    index++;
    if (!section.startsWith('m=audio ')) return section;
    const codec = section.match(/^a=rtpmap:(\d+) opus\/48000\/2\r?$/m)?.[1];
    if (!codec) return section;
    const re = new RegExp(`^a=fmtp:${codec} ([^\\r\\n]*)`, 'm');
    const match = section.match(re);
    const fields = (match?.[1] || '').split(';').filter(x => x && !/^(stereo|sprop-stereo|maxaveragebitrate|useinbandfec)=/.test(x));
    fields.push('stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=192000','useinbandfec=1');
    const line = `a=fmtp:${codec} ${fields.join(';')}`;
    return match ? section.replace(re, line) : section.replace(`a=rtpmap:${codec} opus/48000/2\r\n`, `a=rtpmap:${codec} opus/48000/2\r\n${line}\r\n`);
  }).join('');
  return { type: description.type, sdp };
}

import {viewHint} from './play-view.mjs';

export class RoomMedia {
  constructor({ session, sendSignal, onPlayView=null, playEvent=null, playTurn=()=>null, playChanged=()=>{}, files=null, rightsChanged=()=>{}, videoSourceChanged=()=>{}, onTrack = () => {}, onState = () => {}, onError = () => {}, onStats = () => {}, onChat = () => {}, onControl = () => {}, onRouteEvent = () => {}, refreshIce = null, requestLinkRelay = null, signalingReady = () => true, peerFactory, directCheckFactory, directCheckPolicy=()=>session.relayOnly?null:session.iceServers||[], directUpgradeEnabled=false, screenOutputDelay = null, screenSubscriptions=false, codecOptimization=true }) {
    this.session = session;
    this.rightsKnown = this.isHost || !!session.groupVoice;
    this.files=files;this.rightsChanged=rightsChanged;this.moderated=false;this.speakers=new Set();this.allowedVoice=true;
    this.rawTracks=new Map();
    this.slots=session.internet ? 3 : MAX_PARTICIPANTS;
    this.sendSignal = sendSignal;
    this.refreshIce = refreshIce;
    this.requestLinkRelay = requestLinkRelay;
    this.signalingReady = signalingReady;
    this.onTrack = onTrack;
    this.onChat = onChat;
    this.onControl = onControl;
    this.onPlayView=onPlayView;
    this.playEvent=playEvent;
    this.playChanged=playChanged;
    this.playTurn=playTurn;
    this.onRouteEvent = onRouteEvent;
    this.watchBuffer = new WatchBuffer(screenOutputDelay);
    this.videoSources = new Map();
    this.isolatedVisuals = new Set();
    this.videoSourceChanged = videoSourceChanged;
    this.screenGroups = new Map();
    this.voiceGroups = new Map();
    this.viewHeight = 0;
    this.inputHeights = new Map();
    this.onState = onState;
    this.onError = onError;
    this.onStats = onStats;
    this.peerFactory = peerFactory || (iceServers => new RTCPeerConnection({ iceServers, iceTransportPolicy:session.internet && session.relayOnly ? 'relay' : 'all', bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' }));
    this.directCheckFactory=directCheckFactory;this.directCheckPolicy=directCheckPolicy;
    // Test-only until the full relay→direct→relay cycle is verified with
    // real fresh RTP after the last nomination. No settings/IPC toggle.
    this.directUpgradeEnabled=directUpgradeEnabled===true;
    this.endpoints = new Map();
    this.peers = [];
    this.tracks = new Map();
    // Deliberately opt-in until the explicit viewer UI and source switching
    // lifecycle are integrated. Ordinary and older clients keep their UX.
    this.screenSubscriptions=new ScreenSubscriptions(this,screenSubscriptions);
    this.screenCodec=codecOptimization?new ScreenSenderCodec():null;
    this.bitrate = 8_000_000;
    this.fps = 30;
    this.closed = false;
    this.rosterQueue = Promise.resolve();
    this.statHistory = new Map();
    this.statsTimer = setInterval(() => {
      if(this.readingStats)return;
      this.readingStats=this.collectStats().catch(()=>{}).finally(()=>{this.readingStats=null;});
    },2000);
  }

  get selfSlot() { return this.peers.find(p => p.id === this.session.selfId)?.slot ?? (this.session.role === 'host' ? 0 : -1); }
  get isHost() { return this.session.role === 'host'; }
  actualTrack(slot,role){return this.tracks.get(`${slot}:${role}`)||null;}
  getTrack(slot, role) {
    if(role==='screen' && this.videoSource(slot)==='camera'&&!this.visualNeedsSelection(slot))
      return this.actualTrack(slot,'camera')||(!this.screenSubscriptions.enabled||!this.isHost&&
        !this.endpoints.get(this.session.hostId)?.screenSubscriptions?this.actualTrack(slot,'screen'):null);
    return this.actualTrack(slot,role);
  }

  // The initial SDP is always the legacy three roles per slot. Only after a
  // v2 answer does the host append a separate camera lane per slot, never
  // changing the identities or order of the original m-lines.
  endpointTrackIdentity(ep,index){
    if(ep.cameraLanes && index>=ep.baseSlots*ROLES.length)
      return index<ep.baseSlots*(ROLES.length+1)?{slot:index-ep.baseSlots*ROLES.length,role:'camera'}:null;
    return trackIdentity(index);
  }
  endpointTrackIndex(ep,slot,role){
    return role==='camera'?(ep.cameraLanes?ep.baseSlots*ROLES.length+slot:-1):trackIndex(slot,role);
  }
  endpointMidIdentity(ep,mid){
    // The data channel m-line can be assigned a MID before camera lanes. MID
    // is not the transceiver array index on an extended endpoint.
    const transceivers=ep.pc.getTransceivers();
    const index=transceivers.findIndex(t=>t.mid===String(mid));
    return index>=0?this.endpointTrackIdentity(ep,index):ep.cameraLanes?null:trackIdentity(Number(mid));
  }
  visualNeedsSelection(slot){
    if(this.videoSource(slot)!=='camera')return true;
    if(!this.screenSubscriptions.enabled||slot===this.selfSlot)return false;
    if(this.isHost){
      const peer=this.peers.find(p=>p.slot===slot);
      return !this.endpoints.get(peer?.id)?.screenSubscriptions;
    }
    const host=this.endpoints.get(this.session.hostId);
    // A legacy host will not understand per-source layouts; its cameras
    // retain normal legacy behavior. A modern host vouches only for sources
    // with an isolated camera lane.
    return !!host?.screenSubscriptions&&!this.isolatedVisuals.has(slot);
  }
  legacyVisualSource(slot){
    if(slot===this.selfSlot)return false;
    if(this.isHost)return !this.endpoints.get(this.peers.find(p=>p.slot===slot)?.id)?.screenSubscriptions;
    return !this.endpoints.get(this.session.hostId)?.screenSubscriptions || !this.isolatedVisuals.has(slot);
  }
  outgoingTrack(ep,slot,role){
    if(role==='camera')return ep.cameraLanes?this.actualTrack(slot,'camera'):null;
    if(role==='screen'&&!ep.screenSubscriptions)
      return this.videoSource(slot)==='camera'&&!this.visualNeedsSelection(slot)?
        this.actualTrack(slot,'camera')||this.actualTrack(slot,'screen'):this.actualTrack(slot,'screen');
    return this.actualTrack(slot,role);
  }

  videoSource(slot) {
    const peer = this.peers.find(p => p.slot === slot);
    return this.videoSources.get(peer?.id) || 'screen';
  }

  // Unlike videoSource(), this never assumes a source from the lane layout.
  // A new connection, even in the same slot, must announce its own source.
  confirmedGuestSource(peer) {
    if(this.closed||!peer||peer.slot===0||!this.allowed(peer.slot,'screen'))return null;
    const ep=this.endpoints.get(this.isHost?peer.id:this.session.hostId);
    if(this.isHost)return ep?.remoteSlot===peer.slot?ep.confirmedSource??null:null;
    // Only the room creator supplies the validated roster-wide source list.
    const row=ep?.confirmedSources?.find(item=>item.peerId===peer.id&&item.slot===peer.slot);
    return row?.source===this.videoSource(peer.slot)?row.source:null;
  }

  updateVideoSource(peer, source, refresh = false) {
    if (!refresh && (this.videoSources.get(peer.id) || 'screen') === source) return false;
    if (source === 'camera') this.videoSources.set(peer.id, source);
    else this.videoSources.delete(peer.id);
    for (const ep of this.endpoints.values()) {
      const transceiver = ep.pc.getTransceivers()[trackIndex(peer.slot, 'screen')];
      if (transceiver && !ep.screenSubscriptions && (this.isHost ? ep.remoteSlot !== peer.slot : peer.id === this.session.selfId)) {
        transceiver.sender.setStreams(...this.senderStreams(peer.slot, 'screen',ep));
      }
      if (this.isHost) this.scheduleVideoNegotiation(ep);
    }
    this.watchBuffer.update(this);
    this.refreshScreenSubscriptions();
    if(this.isHost&&this.endpoints.size&&this.screenSubscriptions.enabled)
      this.forwardTrack(peer.slot,'screen',this.outgoingTrack({screenSubscriptions:false},peer.slot,'screen')).catch(error=>this.onError(error.message));
    this.videoSourceChanged();
    return true;
  }

  setVideoSource(source) {
    const peer = this.peers.find(p => p.id === this.session.selfId);
    if (this.closed || !peer || !['camera', 'screen'].includes(source)) return;
    if (source === 'camera' && !this.allowed(peer.slot, 'screen')) return;
    this.updateVideoSource(peer, source, true);
    this.publishVideoSources(undefined, true);
  }

  publishVideoSources(target, renegotiate = false) {
    const peers = this.isHost ? this.peers : this.peers.filter(p => p.id === this.session.selfId);
    const targets = target ? [target] : [...this.endpoints.values()];
    const sources = peers.map(peer => ({peerId: peer.id, slot: peer.slot, source: this.videoSource(peer.slot)}));
    for (const ep of targets) {
      const rows=ep.screenSubscriptions&&this.isHost?sources.map(row=>({...row,isolated:!this.visualNeedsSelection(row.slot)||row.source==='screen'&&
        (row.slot===this.selfSlot||!!this.endpoints.get(row.peerId)?.screenSubscriptions)})):sources;
      if (renegotiate && !this.isHost) ep.videoSourceNegotiation = true;
      const packet = this.isHost ? {kind: 'video-sources', sources:rows} : sources.length && {
        kind: 'video-source', ...sources[0], ...(ep.videoSourceNegotiation ? {renegotiate: true} : {}),
      };
      if (!packet) continue;
      if (this.sendControl(ep.id, packet)) {
        clearTimeout(ep.videoSourceRetry);
        ep.videoSourceRetry = null;
        ep.videoSourceNegotiation = false;
      } else if (!this.closed && ep.channel?.readyState === 'open' && !ep.videoSourceRetry) {
        ep.videoSourceRetry = setTimeout(() => {
          ep.videoSourceRetry = null;
          if (!this.closed && this.endpoints.get(ep.id) === ep) this.publishVideoSources(ep);
        }, 250);
      }
    }
  }

  receiveVideoSources(ep, packet) {
    if (this.closed || this.isHost || ep.id !== this.session.hostId || this.endpoints.get(ep.id)!==ep ||
        Object.keys(packet).some(key => !['kind', 'sources'].includes(key)) ||
        !Array.isArray(packet.sources) || packet.sources.length > MAX_PARTICIPANTS) return;
    const ids = new Set();
    for (const row of packet.sources) {
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          Object.keys(row).some(key => !['peerId', 'slot', 'source',...(ep.screenSubscriptions?['isolated']:[])].includes(key)) ||
          (row.isolated!==undefined&&typeof row.isolated!=='boolean') ||
          !Number.isInteger(row.slot) || !['camera', 'screen'].includes(row.source) || ids.has(row.peerId) ||
          !this.peers.some(peer => peer.id === row.peerId && peer.slot === row.slot)) return;
      ids.add(row.peerId);
    }
    ep.confirmedSources=packet.sources;
    for (const {isolated,...row} of packet.sources){
      if(ep.screenSubscriptions){
        if(isolated)this.isolatedVisuals.add(row.slot);else this.isolatedVisuals.delete(row.slot);
      }
      this.receiveVideoSource(ep, {kind:'video-source',...row});
    }
    this.refreshScreenSubscriptions();
    this.videoSourceChanged({confirmedSources:packet.sources});
  }

  receiveVideoSource(ep, packet) {
    if (this.closed || this.endpoints.get(ep.id)!==ep ||
        Object.keys(packet).some(key => !['kind', 'peerId', 'slot', 'source', 'renegotiate'].includes(key)) ||
        !Number.isInteger(packet.slot) || !['camera', 'screen'].includes(packet.source) ||
        (packet.renegotiate !== undefined && packet.renegotiate !== true)) return;
    const peer = this.peers.find(p => p.id === packet.peerId && p.slot === packet.slot);
    if (!peer || peer.id === this.session.selfId) return;
    if (this.isHost) {
      if (peer.id !== ep.id || peer.slot !== ep.remoteSlot ||
          (packet.source === 'camera' && !this.allowed(peer.slot, 'screen'))) return;
    } else if (ep.id !== this.session.hostId) return;
    const fresh=this.isHost&&ep.confirmedSource!==packet.source;
    if(fresh)ep.confirmedSource=packet.source;
    const changed = this.updateVideoSource(peer, packet.source);
    if (this.isHost) {
      if(fresh&&!changed)this.videoSourceChanged();
      if (changed) this.publishVideoSources();
      else if (packet.renegotiate) this.scheduleVideoNegotiation(ep);
    }
  }

  scheduleVideoNegotiation(ep) {
    ep.videoNegotiationPending = true;
    ep.queue = ep.queue.then(async () => {
      if (this.closed || this.endpoints.get(ep.id) !== ep || ep.pc.signalingState !== 'stable' || !ep.videoNegotiationPending || ep.directUpgrade?.job?.tried) return;
      ep.videoNegotiationPending = false;
      await this.offer(ep);
    }).catch(error => { if (!this.closed) this.onError(error.message); });
  }

  allowed(slot,role){
    if(!this.moderated||slot===0)return true;
    if(!this.isHost)return role==='voice'&&this.allowedVoice;
    const peer=this.peers.find(p=>p.slot===slot);
    return role==='voice'&&!!peer&&this.speakers.has(peer.id);
  }
  sendRights(ep){
    if(this.isHost&&!this.session.groupVoice)this.sendControl(ep.id,{kind:'room-rights',moderated:this.moderated,voice:this.speakers.has(ep.id)});
  }
  async setRights(enabled,id,grant){
    if(!this.isHost||this.session.groupVoice)return;
    this.moderated=!!enabled;
    if(!enabled)this.speakers.clear();
    if(id&&this.endpoints.has(id)){if(grant)this.speakers.add(id);else this.speakers.delete(id);}
    for(const ep of this.endpoints.values())this.sendRights(ep);
    for (const peer of this.peers) {
      if (!this.allowed(peer.slot, 'screen')) this.updateVideoSource(peer, 'screen');
    }
    this.publishVideoSources();
    for(const [key,track] of this.rawTracks){
      const [n,role]=key.split(':'),slot=Number(n),next=this.allowed(slot,role)&&track.readyState==='live'?track:null;
      if(this.actualTrack(slot,role)===next)continue;
      if(next)this.tracks.set(key,next);else this.tracks.delete(key);
      this.onTrack({slot,role,track:next});await this.forwardTrack(slot,role,next);
    }
    this.refreshScreenSubscriptions();
    this.rightsChanged();
  }
  screenGroup(slot) {
    if (!this.screenGroups.has(slot)) this.screenGroups.set(slot, new MediaStream());
    return this.screenGroups.get(slot);
  }

  senderStreams(slot, role,ep) {
    if (role === 'voice'||role==='camera' || (role === 'screen' && !ep?.screenSubscriptions && this.videoSource(slot) === 'camera')) {
      if (!this.voiceGroups.has(slot)) this.voiceGroups.set(slot, new MediaStream());
      return [this.voiceGroups.get(slot)];
    }
    return [this.screenGroup(slot)];
  }

  restoreCameraStreams(ep) {
    // Chromium can restore the original MSID during replaceTrack/setParameters.
    // Reapply the current camera/voice grouping after native sender mutations.
    const transceivers = ep.pc.getTransceivers();
    for (const id of this.videoSources.keys()) {
      const peer = this.peers.find(p => p.id === id);
      if (!peer || (this.isHost ? peer.slot === ep.remoteSlot : id !== this.session.selfId)) continue;
      const role=ep.screenSubscriptions?'camera':'screen';
      transceivers[this.endpointTrackIndex(ep,peer.slot,role)]?.sender.setStreams(...this.senderStreams(peer.slot,role,ep));
    }
  }

  // Room ownership determines the RTC topology. Only the local, authenticated
  // grant determines which endpoint plays and which one streams the game.
  gameChannel(ep){
    const channel=ep?.play?.channel;
    if(!channel||this.closed||!this.session.direct||this.session.groupVoice||ep.directRouteRevoked||
       this.endpoints.get(ep.id)!==ep||!ep.play.live()||ep.id===this.session.selfId||
       (!this.isHost&&ep.id!==this.session.hostId)||!this.peers.some(p=>p.id===ep.id&&p.slot===ep.remoteSlot))return null;
    return channel;
  }

  gameTurn(ep,gameRole){
    const channel=this.gameChannel(ep);
    if(!channel)return null;
    const turn=this.playTurn(ep.id,channel);
    return turn?.phase==='active'&&turn.gameRole===gameRole&&turn.peer===ep.id&&turn.channel===channel&&
      turn.grant&&Number.isInteger(turn.round)&&turn.round>=0?turn:null;
  }

  gameView(peerId,acceptedOffer=null) {
    if(this.closed)return;
    const ep=this.endpoints.get(peerId);
    // The local Accept click can start draining a spectator buffer before
    // the host finishes preparing the device. It never authorizes a game
    // report, an encoder change or input. Those still require an active turn.
    const preparing=acceptedOffer?.phase==='offered'&&acceptedOffer.gameRole==='guest'&&
      acceptedOffer.grant&&acceptedOffer.peer===peerId&&acceptedOffer.channel&&
      this.watchBuffer.selected===peerId&&this.gameChannel(ep)===acceptedOffer.channel&&
      this.peers.some(p=>p.id===peerId&&p.sharing);
    this.watchBuffer.interactive=(preparing||this.gameTurn(ep,'guest'))&&this.videoSource(ep.remoteSlot)==='screen'?peerId:null;
    this.watchBuffer.update(this);
  }

  watch(peerId, milliseconds) {
    this.watchBuffer.select(peerId, milliseconds);
    return this.watchBuffer.update(this);
  }

  // Separate an explicit view from the existing playback buffer selection.
  // In particular, changing the buffer/thumbnail is NOT a subscription action.
  setScreenViewer(peerId=null,directVideoReady=false){
    if(this.closed||!this.screenSubscriptions.selected(peerId,directVideoReady))return Promise.resolve();
    return this.refreshScreenSubscriptions();
  }

  subscribedTrack(ep,slot,role,track){
    return this.screenSubscriptions.permits(ep,slot,role)?track:null;
  }

  reconcileEndpointScreens(ep){
    if(!this.screenSubscriptions.enabled||!ep.screenSubscriptions)return Promise.resolve();
    const current=()=>!this.closed&&this.endpoints.get(ep.id)===ep&&ep.pc.signalingState!=='closed';
    // Selection may change while a replaceTrack promise is pending. Read the
    // desired state at execution, with only one active worker and one dirty
    // bit. A slow native operation cannot grow an unbounded update queue.
    ep.screenTrackDirty=true;
    if(ep.screenTrackQueue)return ep.screenTrackQueue;
    ep.screenTrackQueue=Promise.resolve().then(async()=>{
      while(current()&&ep.screenTrackDirty){
        ep.screenTrackDirty=false;
        const transceivers=ep.pc.getTransceivers();
        for(let index=0;index<transceivers.length;index++){
          const identity=this.endpointTrackIdentity(ep,index);
          if(!identity||identity.role==='voice')continue;
          const {slot,role}=identity;
          if(this.isHost?slot===ep.remoteSlot:slot!==this.selfSlot)continue;
          const sender=transceivers[index].sender;
          const candidate=this.outgoingTrack(ep,slot,role);
          const desired=this.subscribedTrack(ep,slot,role,candidate?.readyState==='ended'?null:candidate);
          if(sender.track===desired)continue;
          if(!current())return;
          try{
            await sender.replaceTrack(desired);
            if(!current())return;
            sender.setStreams(...this.senderStreams(slot,role,ep));
          }catch(error){if(current())this.onError(`${tr('Пересылка медиа: ')}${error.message}`);}
        }
        // Even if replaceTrack(null) fails, the separate encoding gate must
        // stop that unsubscribed sender, rather than revive the old video.
        if(current())await this.applyEncoding(ep);
      }
    }).catch(error=>{if(current())this.onError(`${tr('Пересылка медиа: ')}${error.message}`);}).finally(()=>{
      ep.screenTrackQueue=null;
      if(current()&&ep.screenTrackDirty)return this.reconcileEndpointScreens(ep);
    });
    return ep.screenTrackQueue;
  }

  publishScreenSubscriptions(ep){
    const packet=this.screenSubscriptions.control(ep);
    if(!packet||this.closed||ep.channel?.readyState!=='open')return;
    const key=JSON.stringify(packet);
    if(ep.screenControlKey===key)return;
    const delay=Math.max(0,250-(Date.now()-(ep.screenControlSent||0)));
    if(!delay&&this.sendControl(ep.id,packet)){
      ep.screenControlKey=key;ep.screenControlSent=Date.now();clearTimeout(ep.screenControlRetry);ep.screenControlRetry=null;
    }else if(!ep.screenControlRetry){
      ep.screenControlRetry=setTimeout(()=>{
        ep.screenControlRetry=null;
        if(!this.closed&&this.endpoints.get(ep.id)===ep)this.publishScreenSubscriptions(ep);
      },delay||250);
    }
  }

  refreshScreenSubscriptions(){
    if(this.closed||!this.screenSubscriptions.enabled)return Promise.resolve();
    this.screenSubscriptions.prune();
    const endpoints=[...this.endpoints.values()];
    for(const ep of endpoints)this.publishScreenSubscriptions(ep);
    return Promise.all(endpoints.map(ep=>this.reconcileEndpointScreens(ep)));
  }

  updatePeers(peers) {
    this.rosterQueue = this.rosterQueue.then(async () => {
      if (this.closed) return;
      const oldPeers = this.peers;
      this.peers = peers.slice();
      const creator=!this.isHost&&this.endpoints.get(this.session.hostId);
      if(creator?.confirmedSources)creator.confirmedSources=creator.confirmedSources.filter(row=>
        peers.some(peer=>peer.id===row.peerId&&peer.slot===row.slot));
      if(this.screenSubscriptions.enabled && (oldPeers.length!==peers.length||peers.some(p=>!oldPeers.some(old=>old.id===p.id&&old.slot===p.slot&&old.sharing===p.sharing)))){
        // A watch sent just before a roster update may have named a peer the
        // host didn't know yet. Resend the current bounded intent, never a
        // previously queued stale selection.
        for(const ep of this.endpoints.values())ep.screenControlKey=null;
      }
      for (const id of this.videoSources.keys()) {
        if (!peers.some(peer => peer.id === id)) this.videoSources.delete(id);
      }
      for(const old of oldPeers)if(!peers.some(p=>p.id===old.id&&p.slot===old.slot))this.isolatedVisuals.delete(old.slot);
      this.watchBuffer.prune(peers);
      this.watchBuffer.update(this);
      if (this.isHost) {
        for (const old of oldPeers) {
          if (old.id !== this.session.selfId && !peers.some(p => p.id === old.id)) await this.removeEndpoint(old.id, old.slot);
        }
        for (const peer of peers) {
          if (peer.id !== this.session.selfId && !this.endpoints.has(peer.id)) {
            const ep = this.createEndpoint(peer.id, peer.slot, this.session.direct ? peer.usePeerIce===true : this.session.usePeerIce);
            // A network hint can arrive while these tracks are being assembled.
            // Negotiate the initial offer on the same endpoint queue as restarts.
            ep.queue=ep.queue.then(async()=>{
              const slots=this.session.internet && peer.mediaSlots===3 ? this.slots : MAX_PARTICIPANTS;
              ep.baseSlots=slots;
              for (let slot = 0; slot < slots; slot++) {
                for (const role of ROLES) {
                  const t = ep.pc.addTransceiver(role === 'screen' ? 'video' : 'audio', {
                    direction: slot === peer.slot ? 'recvonly' : 'sendonly',
                    ...(slot === peer.slot ? {} : {sendEncodings: [{active: false}]}),
                    streams: slot !== peer.slot ? this.senderStreams(slot, role,ep) : [],
                  });
                  const track = this.outgoingTrack(ep,slot,role);
                  if (slot !== peer.slot && track?.readyState === 'live') await t.sender.replaceTrack(track);
                }
              }
              await this.offer(ep);
            }).catch(e=>{if(!this.closed)this.onError(`${tr("Не удалось подготовить соединение: ")}${e.message}`);});
            await ep.queue;
          }
        }
        const sourceChanged = peers.some(peer => {
          const before = oldPeers.find(old => old.id === peer.id);
          return before && peer.id !== this.session.selfId &&
            (before.sharing !== peer.sharing || before.micMuted !== peer.micMuted);
        });
        if(sourceChanged)await Promise.all([...this.endpoints.values()].map(ep=>this.applyEncoding(ep)));
      } else if (!this.endpoints.has(this.session.hostId)) {
        this.createEndpoint(this.session.hostId, 0);
      }
      this.publishVideoSources();
      if (!this.isHost) this.sendControl(this.session.hostId, {kind: 'video-source-sync'});
      await this.refreshScreenSubscriptions();
    }).catch(e => this.onError(`${tr("Не удалось подготовить соединение: ")}${e.message}`));
    return this.rosterQueue;
  }

  createEndpoint(id, remoteSlot, usePeerIce = this.session.usePeerIce) {
    const useIceServers = this.session.internet || (this.session.direct || this.session.groupVoice) && usePeerIce;
    const pc = this.peerFactory(useIceServers ? this.session.iceServers || [] : []);
    const ep = { id, remoteSlot, pc, useIceServers, quality:new LinkQuality(), routeEvidence:new RouteRecoveryEvidence(), audioHistory:new Map(), createdAt:Date.now(), iceErrors:new Set(), queue: Promise.resolve(), encodingQueue: Promise.resolve(), candidates: [], candidateSet: new Set(), restartCount: 0, lastRestart: 0, recovery: false, videoHistory: new Map(), disconnectedTimer: null, connectionTimer: null };
    this.endpoints.set(id, ep);
    if(this.endpoints.size===2&&nativeGame(this.actualTrack(this.selfSlot,'screen'))){
      for(const other of this.endpoints.values())if(other!==ep)this.applyEncoding(other);
    }
    if(this.requestLinkRelay && this.session.direct && !this.session.groupVoice && !this.session.internet && !this.session.relayOnly && useIceServers){
      ep.linkRelay=new MediaRelayRoute({request:reason=>this.requestLinkRelay({peerId:id,reason}),
        current:()=>!this.closed && this.endpoints.get(id)===ep});
      // Start with an independent, data-only proof. Only two compatible
      // endpoints with actually received media and live permission may then
      // negotiate a mixed direct/relay ICE trial on their existing PC.
      const current=()=>!this.closed&&this.endpoints.get(id)===ep&&ep.linkRelayActive&&this.directCheckPolicy()!==null;
      const canStart=()=>current()&&ep.bridgeSelected&&ep.linkRelay.servers.length>0&&
        !ep.recovery&&ep.outageAt===undefined&&!ep.restartWork&&!ep.videoNegotiationPending&&
        this.routeHealth(ep)==='connected'&&ep.pc.signalingState==='stable'&&ep.channel?.readyState==='open';
      if(this.directUpgradeEnabled)ep.directUpgrade=new DirectRouteUpgrade({host:this.isHost,current,canStart,
        servers:()=>this.directCheckPolicy()||[],send:packet=>this.sendControl(ep.id,packet),
        acquire:()=>{if(this.activeDirectCheck||this.activeDirectUpgrade)return false;this.activeDirectUpgrade=ep;return true;},
        release:()=>{if(this.activeDirectUpgrade===ep)this.activeDirectUpgrade=null;},
        negotiate:job=>this.beginDirectUpgrade(ep,job),onResult:(result,job)=>this.directUpgradeResult(ep,result,job)});
      ep.directCheck=new DirectPathCheck({host:this.isHost,factory:this.directCheckFactory,
        current:()=>!this.closed&&this.endpoints.get(id)===ep&&ep.linkRelayActive&&ep.bridgeSelected&&this.directCheckPolicy()!==null&&
          !ep.recovery&&!ep.directUpgrade?.job&&ep.outageAt===undefined&&this.routeHealth(ep)==='connected'&&ep.pc.signalingState==='stable'&&ep.channel?.readyState==='open',
        servers:()=>this.directCheckPolicy()||[],send:packet=>this.sendControl(ep.id,packet),
        acquire:()=>{if(this.activeDirectCheck||this.activeDirectUpgrade)return false;this.activeDirectCheck=ep;return true;},
        release:()=>{if(this.activeDirectCheck===ep)this.activeDirectCheck=null;},
        onResult:(result,nonce)=>{
          this.routeEvent(ep,'direct-check-'+result);
          if(result==='verified')ep.directUpgrade?.verifyPath(nonce);
        }});
    }
    if(this.playEvent&&this.session.direct&&!this.session.groupVoice){
      ep.play=new PlayWire({host:this.isHost,pc,peer:id,notify:this.playEvent,
        control:packet=>this.sendControl(ep.id,packet),changed:this.playChanged,
        current:()=>!this.closed&&this.endpoints.get(id)===ep&&!ep.directRouteRevoked&&ep.channel?.readyState==='open'});
    }
    if(this.isHost && (this.session.internet||this.files||this.screenSubscriptions.enabled))this.installChat(ep,pc.createDataChannel('room-chat'));
    if(this.isHost && this.files)this.files.attach(id,pc.createDataChannel('link-files-v1'));
    if(!this.isHost)pc.ondatachannel=({channel})=>{
      if(this.closed||ep.directRouteRevoked||this.endpoints.get(id)!==ep){channel.close();return;}
      if(ep.play&&playLabel(channel.label)){ep.play.attach(channel);return;}
      if(channel.label==='link-files-v1'&&this.files)this.files.attach(id,channel);else this.installChat(ep,channel);
    };
    pc.onicecandidate = e => {
      if (!e.candidate || this.closed) return;
      if(this.directCheckPolicy()===null&&(ep.directPreferred||ep.directUpgrade?.job?.tried)){this.closeRevokedDirect(ep);return;}
      let candidate = e.candidate.toJSON();
      const mediaRelay=isMediaRelayCandidate(candidate.candidate);
      if(mediaRelay && !ep.linkRelayActive)return;
      if(ep.directUpgrade&&ep.linkRelayActive&&!mediaRelay){
        if(!ep.directPreferred&&!ep.directUpgrade?.job?.tried)return;
        // A revocation after native gathering began must not publish the
        // newly gathered direct candidates.
        if(this.directCheckPolicy()===null){this.closeRevokedDirect(ep);return;}
        if(ep.directUpgrade?.job&&!ep.directUpgrade.live(ep.directUpgrade.job))return;
        candidate=directMediaCandidate(candidate);if(!candidate)return;
      }
      this.emitSignal(id, { type: 'ice', candidate,...(mediaRelay?{mediaRelay:true}:{}) });
      const advertised = this.session.internet || (this.session.direct && !this.session.forwardPublic) ? null : this.isHost ? this.session.publicAddress : null;
      if (advertised) {
        const configured = forwardedCandidate(candidate, advertised, this.session.udpMin, this.session.udpMax);
        if (configured) this.emitSignal(id, { type: 'ice', candidate: configured });
      }
    };
    pc.onicecandidateerror=e=>{if(Number.isInteger(e.errorCode) && ep.iceErrors.size<8)ep.iceErrors.add(e.errorCode);};
    pc.ontrack = event => {
      if(this.closed||ep.directRouteRevoked||this.endpoints.get(id)!==ep)return;
      const index = pc.getTransceivers().indexOf(event.transceiver);
      const identity = this.endpointTrackIdentity(ep,index);
      if (!identity || (this.isHost && identity.slot !== ep.remoteSlot) || (!this.isHost && identity.slot === this.selfSlot)) return;
      const { slot, role } = identity;
      const track = event.track;
      this.watchBuffer.update(this);
      if(this.isHost && role==='screen' && ep.shareProfile)track.contentHint=ep.shareProfile.content;
      if(this.isHost && this.rawTracks.get(`${slot}:${role}`)!==track){
        this.rawTracks.set(`${slot}:${role}`,track);
        const updateForwarders = () => {
          if(this.closed || this.actualTrack(slot,role)!==track)return;
          for(const other of this.endpoints.values())if(other!==ep)this.applyEncoding(other);
        };
        ep.trackEvents ??= new AbortController();
        const options={signal:ep.trackEvents.signal};
        track.addEventListener('mute',updateForwarders,options);
        track.addEventListener('unmute',updateForwarders,options);
      }
      if(this.isHost&&!this.allowed(slot,role))return;
      this.tracks.set(`${slot}:${role}`, track);
      this.onTrack({ slot, role, track });
      if (this.isHost) this.forwardTrack(slot, role, track).catch(e => this.onError(`${tr("Пересылка медиа: ")}${e.message}`));
      track.addEventListener('ended', () => {
        if (this.actualTrack(slot, role) !== track) return;
        this.tracks.delete(`${slot}:${role}`);
        this.onTrack({ slot, role, track: null });
        if (this.isHost) this.forwardTrack(slot, role, null).catch(() => {});
      });
    };
    pc.onconnectionstatechange = () => {
      ep.play?.sync();
      const state = pc.connectionState;
      this.onState({ peerId: id, state });
      this.iceStateChanged(ep);
      if (state === 'connected') {
        clearTimeout(ep.connectionTimer);
        ep.advertisedHeight=undefined;this.publishViewHeights();this.publishShareProfile();
        this.applyEncoding(ep).catch(() => {});
      }
    };
    pc.oniceconnectionstatechange=()=>{ep.play?.sync();this.iceStateChanged(ep);};
    ep.connectionTimer = setTimeout(() => {
      if (!this.closed && pc.connectionState !== 'connected') {
        ep.iceTimeouts=(ep.iceTimeouts||0)+1;
        ep.recoveryReason='timeout';
        this.onState({ peerId: id, state: 'unreachable' });
        if(this.session.internet || this.session.direct || this.session.groupVoice)this.scheduleRestart(ep,200);
        else this.onError(tr('Управление комнатой работает, но медиа не соединяется. Проверьте UDP 45832–45863, брандмауэр и переадресацию портов у создателя.'));
      }
    }, 25_000);
    return ep;
  }

  installChat(ep,channel) {
    if (channel.label !== 'room-chat' || ep.channel) { channel.close(); return; }
    ep.channel = channel;
    channel.onclose=()=>{
      ep.play?.dispose();
      ep.gameReport=null;
      ep.directCheck?.cancel();
      ep.directUpgrade?.cancel();
      this.chatChanged?.();clearTimeout(ep.screenControlRetry);ep.screenControlRetry=null;ep.screenControlKey=null;
      ep.remotePressureUntil=ep.remoteVoicePressureUntil=ep.remoteSystemPressureUntil=0;
      ep.voicePressureSamples=ep.systemPressureSamples=0;
      if(this.endpoints.get(ep.id)===ep&&this.screenSubscriptions.channelClosed(ep))this.refreshScreenSubscriptions();
    };
    channel.onopen=()=>{
      ep.play?.sync();
      if(ep.play&&!this.isHost)this.sendControl(ep.id,{kind:'play-capable-v1'});
      this.sendRights(ep);this.chatChanged?.();ep.advertisedHeight=undefined;this.publishViewHeights();this.publishShareProfile();
      this.publishVideoSources(ep);
      ep.screenControlKey=null;this.publishScreenSubscriptions(ep);
      if (!this.isHost) this.sendControl(ep.id, {kind: 'video-source-sync'});
    };
    channel.onmessage = ({data}) => {
      if (this.closed || this.endpoints.get(ep.id)!==ep || typeof data !== 'string' || data.length>25000) return;
      if(this.directCheckPolicy()===null&&(ep.directPreferred||ep.directUpgrade?.job?.tried)){this.closeRevokedDirect(ep);return;}
      let message; try { message=JSON.parse(data); } catch { return; }
      if(message?.playView){
        if(data.length<=96&&Object.keys(message).length===1)viewHint(this,message.playView,ep);
        return;
      }
      if (message?.control) {
        const now=performance.now();
        if (now-(ep.controlWindow ?? -Infinity)>2000) { ep.controlWindow=now; ep.controlCount=0; }
        if (++ep.controlCount>32) return;
        const {kind,nonce}=message.control;
        if(kind==='play-capable-v1'){
          if(this.isHost&&Object.keys(message.control).length===1)ep.play?.create();
        }else if(kind==='play-reconnect-v1'){
          ep.play?.retrySignal(message.control);
        }else if(kind==='room-rights'){
          if(!this.session.groupVoice&&!this.isHost&&ep.id===this.session.hostId&&typeof message.control.moderated==='boolean'&&typeof message.control.voice==='boolean'){
            this.rightsKnown=true;this.moderated=message.control.moderated;this.allowedVoice=message.control.voice;this.rightsChanged();
          }
        }else if(kind==='route-ping' && Number.isSafeInteger(nonce)){
          this.sendControl(ep.id,{kind:'route-pong',nonce});
        }else if(kind==='direct-route-check-v1'){
          ep.directCheck?.receive(message.control);
        }else if(kind==='direct-route-upgrade-v1'){
          ep.directUpgrade?.receive(message.control);
        }else if(kind==='game-video-v1'){
          if(now-(ep.lastGameReport??-Infinity)>=1000&&this.videoSource(this.selfSlot)==='screen'&&
            isFastGameTrack(this.actualTrack(this.selfSlot,'screen'))&&acceptsReport(message.control,this.gameTurn(ep,'host'))){
            ep.lastGameReport=now;ep.gameReport={at:now,channel:ep.play.channel,packet:message.control};
          }
        }else if(kind==='playout-pressure' && typeof message.control.rough==='boolean'){
          // Older peers use the aggregate rough flag. Newer peers separate
          // diagnostic audio signals from the general video feedback.
          const general=typeof message.control.general==='boolean'?message.control.general:message.control.rough;
          ep.remotePressureUntil=general?Date.now()+6500:0;
          ep.remoteVoicePressureUntil=message.control.voice===true?Date.now()+6500:0;
          ep.remoteSystemPressureUntil=message.control.system===true?Date.now()+6500:0;
        }else if(kind==='route-pong'){
          if(ep.probeTimer && nonce===ep.probeNonce){
            clearTimeout(ep.probeTimer);ep.probeTimer=null;
            const started=ep.probeStarted;ep.probeStarted=undefined;
            this.routeEvent(ep,'probe-ok');
            this.routeProof(ep,started);
          }
        }else if(kind==='video-source'){
          this.receiveVideoSource(ep,message.control);
        }else if(kind==='video-sources'){
          this.receiveVideoSources(ep,message.control);
        }else if(kind==='video-source-sync'){
          if(this.isHost && Object.keys(message.control).length===1)this.publishVideoSources(ep);
        }else if(kind==='share-profile'){
          this.receiveShareProfile(ep,message.control);
        }else if(kind==='view-height'){
          this.receiveViewHeight(ep,message.control.height);
        }else if(kind==='screen-view-v1'||kind==='screen-demand-v1'){
          if(this.screenSubscriptions.receiveControl(ep,message.control))this.refreshScreenSubscriptions();
        } else this.onControl(ep.id,message.control);
        return;
      }
      if (typeof message?.text !== 'string' || !message.text.trim() || message.text.length>4000) return;
      const from=this.isHost ? ep.id : message.from;
      if (!this.peers.some(p=>p.id===from)) return;
      const now=Date.now(); ep.chatTimes=(ep.chatTimes || []).filter(t=>now-t<2000);
      if(ep.chatTimes.length>=16)return;
      ep.chatTimes.push(now);
      this.deliverChat(from,message.text,this.isHost).catch(e=>this.onError(e.message));
    };
  }
  sendPlay(packet){
    return this.endpoints.get(packet.peer)?.play?.send(packet)??false;
  }
  playRecovery(rows){
    if(this.closed||!Array.isArray(rows))return;
    for(const row of rows){
      if(!row||row.direct||!row.channel)continue;
      this.endpoints.get(row.peer)?.play?.recovery?.(row.channel,row.resumable===true);
    }
  }
  playLost({peer,channel}){
    // The main process can revoke a direct control route while media stays
    // connected. Only close that exact pair, never a later rebind.
    const wire=this.endpoints.get(peer)?.play;
    if(channel&&wire?.channel===channel){
      // Revoke input first, even on a control-only endpoint or if its
      // media receivers have already been disposed.
      wire.close('access');
      if(this.watchBuffer?.interactive===peer)this.gameView(null);
    }
  }
  playIssues(){
    const issues=[];
    for(const ep of this.endpoints.values()){
      if(ep.play?.issue&&!ep.play.disposed&&ep.play.current())issues.push({peer:ep.id,issue:ep.play.issue});
    }
    return issues;
  }
  reconnectPlay(peer){this.endpoints.get(peer)?.play?.reconnect();}
  sendControl(peerId,packet) {
    const ep=this.endpoints.get(peerId),channel=ep?.channel;
    if(ep?.directRouteRevoked)return false;
    if(ep&&this.directCheckPolicy()===null&&(ep.directPreferred||ep.directUpgrade?.job?.tried)){this.closeRevokedDirect(ep);return false;}
    if(this.closed || channel?.readyState!=='open' || channel.bufferedAmount>65536)return false;
    try { channel.send(JSON.stringify({control:packet})); return true; } catch { return false; }
  }
  publishShareProfile() {
    if(this.isHost)return;
    const ep=this.endpoints.get(this.session.hostId);
    if(ep?.pc.connectionState!=='connected')return;
    const profile={content:this.content,bitrate:this.bitrate,fps:this.fps};
    if(!this.sendControl(ep.id,{kind:'share-profile',...profile}))this.emitSignal(ep.id,{type:'share-profile',...profile});
  }
  receiveShareProfile(ep,p) {
    if(!this.isHost || !['detail','motion'].includes(p.content) || !Number.isInteger(p.bitrate) ||
        p.bitrate<1000000 || p.bitrate>32000000 || !Number.isInteger(p.fps) || p.fps<15 || p.fps>60)return;
    const old=ep.shareProfile;
    if(old?.content===p.content && old.bitrate===p.bitrate && old.fps===p.fps)return;
    ep.shareProfile={content:p.content,bitrate:p.bitrate,fps:p.fps};
    const track=this.getTrack(ep.remoteSlot,'screen');if(track)track.contentHint=p.content;
    for(const target of this.endpoints.values())if(target!==ep)this.applyEncoding(target);
  }
  requestedHeight(ep) {
    // A guest's single upload also supplies the other viewers behind the host.
    const limits=[this.viewHeight];
    if(this.isHost) for(const other of this.endpoints.values()) if(other!==ep)limits.push(other.viewHeight || 0);
    return limits.includes(0) ? 0 : Math.max(...limits);
  }
  publishViewHeights() {
    for (const ep of this.endpoints.values()) {
      if (ep.pc.connectionState!=='connected') continue;
      const height=this.requestedHeight(ep);
      if(ep.advertisedHeight===height)continue;
      ep.advertisedHeight=height;
      if(!this.sendControl(ep.id,{kind:'view-height',height})) this.emitSignal(ep.id,{type:'view-height',height});
    }
  }
  setViewHeight(height) {
    if(![0,720,1080,1440].includes(height))return;
    this.viewHeight=height;
    this.publishViewHeights();
  }
  receiveViewHeight(ep,height) {
    if(![0,720,1080,1440].includes(height) || ep.viewHeight===height)return;
    ep.viewHeight=height;
    this.applyEncoding(ep);
    if(this.isHost)this.publishViewHeights();
  }
  scaleFor(ep,slot,track,networkHeight=0) {
    const height=(slot!==this.selfSlot && this.inputHeights.get(slot)) || nativeGame(track)?.height || track.getSettings?.().height || 0;
    const limit=Math.min(ep.viewHeight || Infinity,networkHeight || Infinity);
    return height ? Math.max(1,height/limit) : 1;
  }
  textRoutes() {
    return [...this.endpoints.values()].map(ep=>ep.channel?.readyState==='open' ? 'direct' : this.backupReady?.(ep.id) ? 'backup' : '');
  }
  async writeChat(ep,message){
    if(ep.channel?.readyState==='open' && ep.channel.bufferedAmount<65536){
      try{ep.channel.send(JSON.stringify(message));return;}catch{}
    }
    if(this.backupReady?.(ep.id))return this.backupWrite(ep.id,message);
    throw Error(tr('Канал чата недоступен.'));
  }
  async deliverChat(from,text,broadcast) {
    const author=this.peers.find(p=>p.id===from);
    if(!author || typeof text!=='string' || !text.trim() || text.length>4000)return;
    if(broadcast){
      const outputs=[...this.endpoints.values()];
      const results=await Promise.allSettled(outputs.map(ep=>this.writeChat(ep,{from,text})));
      if(!results.some(r=>r.status==='fulfilled') && from===this.session.selfId)throw Error(tr('Сообщение не отправлено.'));
      if(results.some(r=>r.status==='rejected'))this.onError(tr('Сообщение отправлено не всем участникам.'));
    }
    if(!this.closed)this.onChat({type:'chat',from,name:author.name,text,time:Date.now()});
  }
  async sendChat(text) {
    if(!text.trim() || text.length>4000)throw new Error(tr('Сообщение должно содержать от 1 до 4000 символов.'));
    if(!this.textRoutes().some(Boolean))throw Error(tr('Чат ещё подключается.'));
    if(this.isHost)return this.deliverChat(this.session.selfId,text,true);
    return this.writeChat(this.endpoints.get(this.session.hostId),{text});
  }

  emitSignal(peerId, data) {
    if (this.closed) return;
    if (data.type==='offer' || data.type==='answer') {
      const endpoint=this.endpoints.get(peerId);
      data={...data,viewHeight:this.requestedHeight(endpoint),...this.screenSubscriptions.negotiation(endpoint,data.type)};
    }
    Promise.resolve(this.sendSignal({ peerId, data })).catch(e => { if (!this.closed) this.onError(`${tr("Сигнализация: ")}${e.message}`); });
  }

  async offer(ep, restart = false, current=()=>!this.closed&&this.endpoints.get(ep.id)===ep, upgrade=null) {
    await ep.encodingQueue;
    if (!current() || ep.pc.signalingState === 'closed') return;
    this.restoreCameraStreams(ep);
    const description=stereoDescription(await ep.pc.createOffer({ iceRestart: restart }));
    if(!current())return;
    // Once setLocalDescription has begun, finish sending its offer to avoid
    // stranding the peer in have-local-offer if recovery resolves during it.
    await ep.pc.setLocalDescription(description);
    if(this.closed||this.endpoints.get(ep.id)!==ep||ep.pc.signalingState==='closed')return;
    // Revocation while native ICE gathering was in progress cannot publish
    // a newly authorized direct route. A fresh ordinary relay offer follows.
    if(upgrade&&!ep.directUpgrade.live(upgrade))return;
    ep.round=(ep.round || 0)+1;
    ep.offerRelay=!!ep.linkRelayActive;
    const sdp=this.routeDescription(ep,ep.pc.localDescription.sdp,ep.offerRelay,!!upgrade);
    this.emitSignal(ep.id, { type: 'offer', sdp, round:ep.round,...(ep.offerRelay?{mediaRelay:true}:{}),...(upgrade?{directUpgrade:upgrade.nonce}:{}) });
    if(restart)this.routeEvent(ep,'restart-offer',ep.routeReason);
  }

  configureDirectUpgrade(ep){
    const policy=this.directCheckPolicy();
    if(policy===null||!ep.linkRelayActive||!ep.linkRelay?.servers.length)throw Error('Direct route policy changed');
    // Preserve the live bridge's exact temporary TURN credentials; no
    // provider query or credentials copied from an unrelated connection.
    ep.pc.setConfiguration({...ep.pc.getConfiguration(),iceServers:[...directCheckServers(policy),...ep.linkRelay.servers],iceTransportPolicy:'all'});
    ep.tcpFallback=false;
  }

  routeDescription(ep,sdp,bridge,mixed=false){
    const allowed=mediaRelayDescription(sdp,bridge);
    if(!bridge||!ep.directUpgrade)return allowed;
    return (mixed||ep.directPreferred)&&this.directCheckPolicy()!==null?directMediaDescription(allowed):bridgeOnlyDescription(allowed);
  }

  beginDirectUpgrade(ep,job){
    ep.queue=ep.queue.then(async()=>{
      if(!ep.directUpgrade.begin(job))return;
      this.configureDirectUpgrade(ep);
      await this.offer(ep,true,()=>ep.directUpgrade.live(job),job);
    }).catch(()=>ep.directUpgrade.cancel());
    return ep.queue;
  }

  directUpgradeResult(ep,result,job){
    if(this.closed||this.endpoints.get(ep.id)!==ep)return;
    this.routeEvent(ep,'direct-upgrade-'+result);
    // A withdrawn direct policy represents profile/room scope loss or strict
    // mode (which also revokes the native LINK bridge). Never fall back to
    // unrestricted ICE because this callback happened during negotiation.
    if(this.directCheckPolicy()===null&&job.tried){this.closeRevokedDirect(ep,true);return;}
    if(result==='start'||!job.tried)return;
    if(result==='restored'){
      // The relay is still admitted as a standby. Keep the existing PC,
      // SCTP lanes, senders and receivers. Do not trigger another ICE restart.
      ep.directPreferred=true;
      this.applyEncoding(ep);
      if(ep.videoNegotiationPending)this.scheduleVideoNegotiation(ep);
      return;
    }
    ep.directPreferred=false;
    if(!job.keepRelay)ep.returningFromDirect=true;
    // Failed trial while a nominated reserve still carries media: retain it
    // without forcing a second transition. If actual connectivity is not
    // established, ordinary bounded relay recovery supplies a fresh offer.
    try{
      if(ep.linkRelayActive&&ep.linkRelay?.servers.length)ep.pc.setConfiguration({...ep.pc.getConfiguration(),iceServers:ep.linkRelay.servers,iceTransportPolicy:'relay'});
    }catch{ /* Ordinary recovery below retries configuration. */ }
    if(ep.pc.signalingState!=='stable'||this.routeHealth(ep)!=='connected'||!ep.bridgeSelected||!job.keepRelay)this.routeChanged(ep,'probe');
    else if(ep.videoNegotiationPending)this.scheduleVideoNegotiation(ep);
  }

  cancelDirectForRecovery(ep){
    if(ep.directUpgrade?.job?.tried)this.routeEvent(ep,'direct-upgrade-kept');
    ep.directUpgrade?.cancel({result:null});
    if(ep.directPreferred){ep.returningFromDirect=true;ep.directPreferred=false;void this.applyEncoding(ep);}
  }

  closeRevokedDirect(ep,trial=false){
    if(this.closed||this.endpoints.get(ep.id)!==ep||ep.directRouteRevoked||!trial&&!ep.directPreferred&&!ep.directUpgrade?.job?.tried)return;
    if(this.directCheckPolicy()!==null)return;
    ep.directRouteRevoked=true;ep.directPreferred=false;
    ep.directUpgrade?.close();ep.directCheck?.close();ep.linkRelay?.close();
    ep.routeEvidence?.reset();ep.recoveryExpected=null;
    ep.trackEvents?.abort();this.files?.detach?.(ep.id);
    clearTimeout(ep.disconnectedTimer);clearTimeout(ep.routeWatchTimer);clearTimeout(ep.probeTimer);clearTimeout(ep.connectionTimer);clearTimeout(ep.videoSourceRetry);clearTimeout(ep.screenControlRetry);
    ep.disconnectedTimer=ep.routeWatchTimer=ep.probeTimer=ep.connectionTimer=null;
    ep.pc.ontrack=ep.pc.ondatachannel=ep.pc.onicecandidate=ep.pc.onicecandidateerror=ep.pc.onconnectionstatechange=ep.pc.oniceconnectionstatechange=null;
    ep.pc.close();this.routeEvent(ep,'direct-upgrade-revoked');this.onState({peerId:ep.id,state:'unreachable'});
    this.onError(tr('Прямое медиасоединение закрыто: изменились настройки приватности'));
  }

  routeEvent(ep,phase,reason){
    // No SDP, public/local addresses, candidate IDs, packet contents or peer IDs.
    if(this.closed||this.endpoints.get(ep.id)!==ep)return;
    try { this.onRouteEvent({phase,...(Number.isInteger(ep.remoteSlot)?{slot:ep.remoteSlot}:{}),...(reason?{reason}:{})}); } catch {}
  }

  routeHealth(ep){
    const {connectionState,iceConnectionState}=ep.pc;
    if(connectionState==='failed'||iceConnectionState==='failed')return 'failed';
    if(connectionState==='disconnected'||iceConnectionState==='disconnected')return 'disconnected';
    // Chromium can retain a connected DTLS transport while a new ICE
    // generation is still checking. The old transport state alone is not a
    // recovered route.
    if(connectionState==='connected'&&['connected','completed'].includes(iceConnectionState))return 'connected';
    return 'checking';
  }

  noteRouteOutage(ep){
    if(ep.outageAt===undefined){
      ep.outageAt=Date.now();ep.recoveryProof=null;
      ep.recoveryExpected=ep.routeEvidence?.expected(ep.outageAt,mid=>this.stillReceivesLane(ep,mid));
    }
    ep.routeMediaPending=true;
  }

  stillReceivesLane(ep,key,knownLanes=null){
    const [mid,kind]=key.split(':'),lane=knownLanes?knownLanes.get(mid):this.endpointMidIdentity(ep,mid);
    if(!lane||kind!==(videoRole(lane.role)?'video':'audio')||
      (this.isHost?(lane.slot!==ep.remoteSlot||!this.allowed(lane.slot,lane.role)):lane.slot===this.selfSlot))return false;
    const peer=this.peers.find(p=>p.slot===lane.slot);
    if(!peer)return false;
    if(lane.role==='voice')return peer.micMuted!==true;
    if(peer.sharing===false)return false;
    const source=this.videoSource(lane.slot);
    if(lane.role==='camera')return source==='camera';
    if(lane.role==='system'&&source==='camera')return false;
    if(this.screenSubscriptions.enabled&&ep.screenSubscriptions){
      if(lane.role==='screen'&&source==='camera'&&!this.visualNeedsSelection(lane.slot))return false;
      if(this.isHost)return this.screenSubscriptions.sourceWanted(ep);
      return this.screenSubscriptions.local?.slot===lane.slot;
    }
    return true;
  }

  routeProof(ep,since){
    const now=Date.now();ep.lastRouteProof=now;
    if((ep.recovery||ep.outageAt!==undefined)&&Number.isFinite(since)){
      // The proof interval must itself begin after the detected outage and
      // any new attempt, not simply be reported after them.
      const cutoff=Math.max(ep.outageAt??0,ep.recovery?(ep.lastRestart||0):0);
      if(since>=cutoff)ep.recoveryProof={since,at:now};
      this.confirmRouteRecovered(ep);
    }
  }

  confirmRouteRecovered(ep){
    if(!ep.recovery&&ep.outageAt===undefined)return false;
    const cutoff=Math.max(ep.outageAt??0,ep.recovery?(ep.lastRestart||0):0),proof=ep.recoveryProof;
    if(ep.pc.signalingState!=='stable'||this.routeHealth(ep)!=='connected'||!proof||
        proof.since<cutoff||Date.now()-proof.at>2*ROUTE_WATCH_INTERVAL)return false;
    // Transport may recover before media packets or a decoder keyframe. A
    // previously active, still authorized lane requires fresh actual receive
    // evidence from the current selected pair and negotiated ICE generation.
    const expected=new Set([...(ep.recoveryExpected||[])].filter(mid=>this.stillReceivesLane(ep,mid)));
    if((expected.size||ep.returningFromDirect)&&ep.routeEvidence?.last?.snapshot.generation!==mediaIceGeneration(ep.pc))return false;
    if(ep.routeEvidence&&!ep.routeEvidence.confirms(expected,cutoff,Date.now(),!!ep.returningFromDirect)){
      // Allow one bounded decode/packet settling window after transport is
      // usable. A succeeding pong cannot renew this grace indefinitely.
      if(!ep.returningFromDirect||ep.routeEvidence.last?.relay){
        if(ep.mediaWaitCutoff!==cutoff){ep.mediaWaitCutoff=cutoff;ep.mediaWaitUntil=Date.now()+8000;this.routeEvent(ep,'media-recovery-wait');}
        const partial=Date.now()>=ep.mediaWaitUntil&&ep.routeEvidence.progresses(expected,cutoff,Date.now(),!!ep.returningFromDirect);
        if(partial){
          // A static screen or quiet lane is not an ICE failure when another
          // authorized lane is demonstrably alive. Keep the route rather
          // than disturb that media repeatedly; full restoration is still
          // unconfirmed until the missing lanes progress or are stopped.
          if(!ep.mediaPartial)this.routeEvent(ep,'media-recovery-partial');
          ep.mediaPartial=true;clearTimeout(ep.disconnectedTimer);ep.disconnectedTimer=null;ep.restartDueAt=null;
        }else{
          const wasPartial=ep.mediaPartial;ep.mediaPartial=false;
          if((!ep.recovery||wasPartial)&&!ep.disconnectedTimer)this.scheduleRestart(ep,Math.max(0,ep.mediaWaitUntil-Date.now()));
        }
      }
      return false;
    }
    this.recovered(ep);return true;
  }

  iceStateChanged(ep){
    if(this.closed||this.endpoints.get(ep.id)!==ep)return;
    if(this.directCheckPolicy()===null&&(ep.directPreferred||ep.directUpgrade?.job?.tried)){this.closeRevokedDirect(ep);return;}
    const state=this.routeHealth(ep),before=ep.lastRouteState;
    if(before===state)return; // Chromium emits both connection-state and ICE-state events.
    ep.lastRouteState=state;
    if(state!=='connected')ep.directCheck?.cancel();
    if(state==='connected'){
      ep.connectedOnce=true;this.routeEvent(ep,'ice-connected');
      if((ep.recovery||ep.outageAt!==undefined)&&!this.confirmRouteRecovered(ep))this.verifyRoute(ep);
    }else if(state==='failed'||state==='disconnected'){
      // Another actual outage after a partially working route must take a
      // fresh snapshot of lanes currently received, not the former episode.
      if(ep.mediaPartial){ep.outageAt=undefined;ep.mediaPartial=false;ep.mediaWaitCutoff=ep.mediaWaitUntil=undefined;}
      this.cancelDirectForRecovery(ep);
      this.noteRouteOutage(ep);
      ep.recoveryProof=null;
      this.routeEvent(ep,state==='failed'?'ice-failed':'ice-disconnected');
      if(state==='failed'){
        ep.iceFailures=(ep.iceFailures||0)+1;
        // A newly confirmed ICE failure supersedes a slower disconnected retry.
        // Do not accelerate every subsequent failed negotiation in the same outage.
        if(ep.lastUrgentAt===undefined||Date.now()-ep.lastUrgentAt>=8000)ep.urgentRecovery=true;
      }
      this.scheduleRestart(ep,state==='failed'?300:2500);
    }
  }

  recovered(ep) {
    clearTimeout(ep.disconnectedTimer);
    ep.disconnectedTimer=null;ep.restartDueAt=null;
    if(ep.recovery||ep.outageAt!==undefined){
      ep.recoveryEpoch=(ep.recoveryEpoch||0)+1;
      this.routeEvent(ep,'restored',ep.routeReason);
    }
    ep.restartCount=0;ep.nextAttempt=0;
    ep.recovery=false;
    ep.recoveryReason=null;
    ep.freshOffer=false;ep.linkRelayRequested=false;
    ep.routeReason=null;ep.outageAt=undefined;ep.urgentRecovery=false;ep.lastUrgentAt=undefined;
    ep.recoveryProof=null;
    ep.recoveryExpected=null;ep.returningFromDirect=false;ep.mediaWaitCutoff=ep.mediaWaitUntil=undefined;ep.mediaPartial=false;
  }

  scheduleRestart(ep,delay) {
    if(this.closed || this.endpoints.get(ep.id)!==ep)return;
    const due=Date.now()+Math.max(0,delay);
    if(ep.disconnectedTimer && ep.restartDueAt<=due)return;
    clearTimeout(ep.disconnectedTimer);ep.restartDueAt=due;
    ep.disconnectedTimer=setTimeout(()=>{
      ep.disconnectedTimer=null;ep.restartDueAt=null;
      if(this.closed||this.endpoints.get(ep.id)!==ep)return;
      if(!ep.recovery && this.routeHealth(ep)==='connected'){
        if(ep.outageAt!==undefined&&!this.confirmRouteRecovered(ep)){
          if(ep.mediaPartial)return;
          if(Number.isFinite(ep.mediaWaitUntil)&&Date.now()>=ep.mediaWaitUntil){this.maybeRestart(ep);return;}
          this.verifyRoute(ep);
        }
        return;
      }
      this.maybeRestart(ep);
    },Math.max(0,delay));
  }

  async updateIce(ep,current=()=>!this.closed && this.endpoints.get(ep.id)===ep&&!ep.directRouteRevoked) {
    if(!current())return;
    if(ep.linkRelayActive && ep.linkRelay?.servers.length){
      if(ep.directPreferred&&this.directCheckPolicy()!==null){this.configureDirectUpgrade(ep);return;}
      ep.directPreferred=false;
      ep.pc.setConfiguration({...ep.pc.getConfiguration(),iceServers:ep.linkRelay.servers,iceTransportPolicy:'relay'});
      ep.tcpFallback=false;
      return;
    }
    if(!this.refreshIce || !ep.useIceServers)return;
    // One provider query shared by all peers during a network transition.
    if(!this.iceQuery || Date.now()-this.iceQuery.time>10000){
      this.iceQuery={time:Date.now(),services:Promise.resolve().then(this.refreshIce).catch(()=>[])};
    }
    const servers=await this.iceQuery.services;
    if(!current())return;
    const tcp=streamRelays(servers);
    // Pin a recovery attempt to advertised TCP/TLS relay transports. Retry the complete
    // permitted set on the following window if that path also fails.
    const recovering=ep.recovery && ep.pc.connectionState!=='connected';
    const fallback=recovering && tcp.length>0 && Math.floor((Date.now()-ep.recoveryStarted)/35000)%2===0;
    const keepWorking=ep.tcpFallback && ep.pc.connectionState==='connected' && !ep.freshOffer && tcp.length>0;
    ep.tcpFallback=Boolean(fallback || keepWorking);
    ep.pc.setConfiguration({...ep.pc.getConfiguration(),iceServers:ep.tcpFallback?tcp:servers,
      iceTransportPolicy:this.session.relayOnly || ep.tcpFallback?'relay':'all'});
  }

  checkRoute(ep){
    if(this.closed || this.endpoints.get(ep.id)!==ep||ep.directRouteRevoked)return;
    if(this.directCheckPolicy()===null&&(ep.directPreferred||ep.directUpgrade?.job?.tried)){this.closeRevokedDirect(ep);return;}
    const now=Date.now();
    if(ep.routeWatchTimer){
      if(now<ep.routeWatchLimit&&now<ep.routeWatchUntil){
        // Extend the window for related notifications, never indefinitely.
        ep.routeWatchUntil=Math.min(ep.routeWatchLimit,Math.max(ep.routeWatchUntil,now+ROUTE_WATCH_WINDOW));
        return;
      }
      // A timer callback may have been delayed by suspend or renderer load.
      // A genuinely new hint after the old observation expired gets a fresh
      // bounded watch, rather than being swallowed by that expired timer.
      clearTimeout(ep.routeWatchTimer);ep.routeWatchTimer=null;this.routeEvent(ep,'observe-end');
    }
    ep.routeWatchRounds=ROUTE_WATCH_LIMIT/ROUTE_WATCH_INTERVAL;
    ep.routeWatchUntil=now+ROUTE_WATCH_WINDOW;ep.routeWatchLimit=now+ROUTE_WATCH_LIMIT;
    ep.routeMediaPending=true;
    this.routeEvent(ep,'network-hint');
    const tick=()=>{
      if(this.closed||this.endpoints.get(ep.id)!==ep)return;
      if(ep.routeWatchRounds--<=0||Date.now()>=ep.routeWatchUntil){ep.routeWatchTimer=null;this.routeEvent(ep,'observe-end');return;}
      ep.routeWatchTimer=setTimeout(tick,ROUTE_WATCH_INTERVAL);
      this.verifyRoute(ep);
      ep.directCheck?.trigger();
    };
    tick();
  }

  verifyRoute(ep){
    const health=this.routeHealth(ep);
    // A connected DTLS transport can continue carrying real packets while ICE
    // checks another candidate. Verify that path without declaring recovery or
    // immediately creating another offer solely for the checking state.
    const checkingLive=health==='checking'&&ep.pc.connectionState==='connected';
    if(health==='checking'&&ep.directUpgrade?.job?.tried)return;
    if(health!=='connected'&&!checkingLive){
      // Repeated observation ticks never reset a recovery cycle's retry budget.
      if(!ep.recovery && !ep.restartWork)this.routeChanged(ep,'network');
      return;
    }
    if(health==='connected')ep.connectedOnce=true;
    if(ep.probeTimer)return;
    ep.probeNonce=(ep.probeNonce || 0)+1;
    if(!this.sendControl(ep.id,{kind:'route-ping',nonce:ep.probeNonce})){
      // SCTP may be intentionally busy (e.g. active file transfer), absent in
      // an older call, or still connecting. This alone is not a media failure.
      this.routeEvent(ep,'probe-busy');return;
    }
    const started=Date.now();
    ep.probeStarted=started;
    this.routeEvent(ep,'probe-sent');
    ep.probeTimer=setTimeout(()=>{
      ep.probeTimer=null;
      ep.probeStarted=undefined;
      if(this.closed || this.endpoints.get(ep.id)!==ep)return;
      this.routeEvent(ep,'probe-missed');
      // A loaded reliable data channel may delay a pong while WebRTC media or
      // fresh consent responses continue. Trust measured incoming progress.
      const current=this.routeHealth(ep);
      if((current==='connected'||current==='checking'&&ep.pc.connectionState==='connected') && (ep.lastRouteProof??-Infinity)>=started)return;
      if(!ep.recovery&&!ep.restartWork)this.routeChanged(ep,'probe');
    },ROUTE_PROBE_TIMEOUT);
  }

  routeChanged(ep,reason='network'){
    if(this.closed||this.endpoints.get(ep.id)!==ep||ep.directRouteRevoked)return;
    if(this.directCheckPolicy()===null&&(ep.directPreferred||ep.directUpgrade?.job?.tried)){this.closeRevokedDirect(ep);return;}
    ep.directCheck?.cancel();
    this.cancelDirectForRecovery(ep);
    clearTimeout(ep.disconnectedTimer);ep.disconnectedTimer=null;
    ep.restartDueAt=null;
    clearTimeout(ep.probeTimer);ep.probeTimer=null;
    ep.probeStarted=undefined;
    // A real first outage/manual retry can discard the previous backoff. A
    // repeated local/remote network notification may not perpetually do so.
    if(!ep.recovery || reason==='retry'){
      ep.freshOffer=true;ep.nextAttempt=0;ep.iceErrors.clear();this.iceQuery=null;
      ep.routeReason=reason;ep.recoveryReason=reason==='retry'?'retry':null;
      if(reason==='retry'){ep.mediaWaitCutoff=ep.mediaWaitUntil=undefined;ep.mediaPartial=false;}
    }
    if(reason==='remote'&&ep.mediaPartial){ep.mediaWaitCutoff=ep.mediaWaitUntil=undefined;ep.mediaPartial=false;ep.freshOffer=true;ep.routeReason='remote';}
    this.noteRouteOutage(ep);
    if(reason==='retry' && ep.linkRelay)ep.linkRelay.nextAttempt=0;
    this.maybeRestart(ep);
  }

  async prepareLinkRelay(ep,reason,current=()=>!this.closed&&this.endpoints.get(ep.id)===ep&&!ep.directRouteRevoked){
    if(!ep.linkRelay || !current())return false;
    // A STUN error alone is not evidence that the nominated media path failed.
    if(!ep.linkRelayActive && ep.pc.connectionState==='connected' && !['failed','disconnected'].includes(ep.pc.iceConnectionState))return false;
    this.routeEvent(ep,'bridge-preparing',reason);
    const servers=await ep.linkRelay.prepare(reason);
    if(!current())return false;
    if(!servers.length){
      this.routeEvent(ep,'bridge-unavailable',reason);
      if(ep.linkRelayActive){
        ep.linkRelayActive=false;ep.freshOffer=true;
      }
      ep.returningFromDirect=false; // Reserve genuinely unavailable: ordinary authorized ICE may recover instead.
      return false;
    }
    if(!ep.linkRelayActive && ep.pc.connectionState==='connected' && !['failed','disconnected'].includes(ep.pc.iceConnectionState))return false;
    if(!ep.linkRelayActive)ep.freshOffer=true;
    ep.linkRelayActive=true;
    this.routeEvent(ep,'bridge-ready',reason);
    return true;
  }

  maybeRestart(ep) {
    if(this.closed || this.endpoints.get(ep.id)!==ep || ep.pc.signalingState==='closed')return;
    if(this.directCheckPolicy()===null&&(ep.directPreferred||ep.directUpgrade?.job?.tried)){this.closeRevokedDirect(ep);return;}
    ep.directCheck?.cancel();
    this.cancelDirectForRecovery(ep);
    if(!ep.recovery){
      ep.recoveryEpoch=(ep.recoveryEpoch||0)+1;
      ep.recoveryStarted=Date.now();this.noteRouteOutage(ep);ep.recovery=true;
      ep.routeReason??=ep.connectedOnce?'outage':'initial';
    }
    // At a timer boundary the decoder grace may have just elapsed. Decide
    // with the latest exact media proof before creating another offer, while
    // keeping explicit user/peer-directed fresh retries available.
    const explicit=ep.freshOffer&&['retry','remote'].includes(ep.routeReason);
    if(!explicit&&this.routeHealth(ep)==='connected'&&ep.pc.signalingState==='stable'&&this.confirmRouteRecovered(ep))return;
    if(ep.mediaPartial&&this.routeHealth(ep)==='connected'&&ep.pc.signalingState==='stable'){
      const cutoff=Math.max(ep.outageAt??0,ep.lastRestart||0),expected=new Set([...(ep.recoveryExpected||[])].filter(mid=>this.stillReceivesLane(ep,mid)));
      if(ep.routeEvidence?.last?.snapshot.generation===mediaIceGeneration(ep.pc)&&ep.routeEvidence.progresses(expected,cutoff,Date.now(),!!ep.returningFromDirect))return;
      ep.mediaPartial=false;
    }
    if(this.routeHealth(ep)==='connected'&&ep.pc.signalingState==='stable'&&Number.isFinite(ep.mediaWaitUntil)&&Date.now()<ep.mediaWaitUntil){
      this.scheduleRestart(ep,ep.mediaWaitUntil-Date.now());return;
    }
    // At most one restart operation (queued or running) per endpoint. Network
    // hints do not append duplicate offers behind a slow ICE provider request.
    if(ep.restartWork)return;
    const earliest=()=>Math.max((ep.lastRestart||0)+MIN_RESTART_INTERVAL,
      ep.lastRestartFinished===undefined?0:ep.lastRestartFinished+MIN_RESTART_INTERVAL,
      ep.urgentRecovery?0:(ep.nextAttempt||0));
    const wait=earliest()-Date.now();
    if(wait>0){this.scheduleRestart(ep,wait);return;}
    if(!this.signalingReady()){this.scheduleRestart(ep,2000);return;}
    const work={epoch:ep.recoveryEpoch};ep.restartWork=work;
    const current=()=>!this.closed&&this.endpoints.get(ep.id)===ep&&!ep.directRouteRevoked&&ep.recovery&&!ep.mediaPartial&&ep.recoveryEpoch===work.epoch;
    clearTimeout(ep.disconnectedTimer);ep.disconnectedTimer=null;ep.restartDueAt=null;
    ep.queue=ep.queue.then(async()=>{
      if(!current())return;
      if(!this.signalingReady()){ep.nextAttempt=Date.now()+2000;return;}
      ep.lastRestart=Date.now();ep.restartCount++;
      ep.mediaWaitCutoff=ep.mediaWaitUntil=undefined;ep.mediaPartial=false;
      if(ep.urgentRecovery){ep.urgentRecovery=false;ep.lastUrgentAt=ep.lastRestart;}
      this.routeEvent(ep,'restart-start',ep.routeReason);
      // Initial ICE gathering needs time; an established call can check a
      // fresh route sooner. Later attempts back off, including network storms.
      const checking=ep.pc.signalingState==='stable' && ep.pc.remoteDescription && this.routeHealth(ep)!=='connected';
      const established=!!ep.connectedOnce;
      const interval=checking?(established&&ep.restartCount===1?ESTABLISHED_FALLBACK_AFTER:Math.min(60000,12000*Math.pow(2,Math.min(ep.restartCount-1,3)))):
        Math.min(15000,3000*Math.pow(2,Math.min(ep.restartCount-1,3)));
      ep.nextAttempt=ep.lastRestart+interval;
      const failed=this.routeHealth(ep)==='failed';
      // A call having existed 25 seconds is not a 25-second outage. Start the
      // timeout from the first detected failure, unless it has never connected.
      const timedOut=established?Date.now()-ep.outageAt>=ESTABLISHED_FALLBACK_AFTER:
        Date.now()-ep.createdAt>=25000 || Date.now()-ep.recoveryStarted>=8000;
      if(ep.linkRelayRequested || ep.linkRelayActive || failed || timedOut || ep.recoveryReason==='retry'){
        const reason=ep.linkRelayRequested?'remote':ep.recoveryReason==='retry'?'retry':failed?'ice-failed':'timeout';
        ep.recoveryReason=reason;
        await this.prepareLinkRelay(ep,reason,current);
        if(!current())return;
        ep.linkRelayRequested=false;
      }
      await this.updateIce(ep,current);
      if(!current())return;
      if(this.isHost){
        if(ep.pc.signalingState==='have-local-offer'){
          // The offer or answer may have been lost while signaling was offline.
          if(ep.freshOffer || ep.restartCount%3===0){
            ep.freshOffer=false;
            await this.offer(ep,true,current);
          }else{
            this.emitSignal(ep.id,{type:'offer',sdp:this.routeDescription(ep,ep.pc.localDescription.sdp,ep.offerRelay),round:ep.round,...(ep.offerRelay?{mediaRelay:true}:{})});
            this.routeEvent(ep,'restart-offer',ep.routeReason);
          }
        } else if(ep.pc.signalingState==='stable'){ep.freshOffer=false;await this.offer(ep,true,current);}
      } else {
        this.emitSignal(ep.id,{type:'restart',routeChanged:!!ep.freshOffer,...(ep.linkRelayActive?{mediaRelay:true}:{})});ep.freshOffer=false;
        this.routeEvent(ep,'restart-request',ep.routeReason);
      }
    }).catch(e=>{if(!this.closed)this.onError(e.message);}).finally(()=>{
      if(ep.restartWork!==work)return;
      ep.restartWork=null;
      if(!this.closed&&this.endpoints.get(ep.id)===ep&&ep.recovery&&!ep.mediaPartial){
        // The provider/offer may have taken longer than its ordinary interval.
        // Throttle actual negotiation completion too, not only queued starts.
        // Retrying while signaling is offline must retain its separate delay.
        if(work.epoch===ep.recoveryEpoch)ep.lastRestartFinished=Date.now();
        this.scheduleRestart(ep,Math.max(0,earliest()-Date.now()));
      }
    });
  }

  async acceptSignal(from, data) {
    await this.rosterQueue;
    if (this.closed || !data || typeof data !== 'object') return;
    const ep = this.endpoints.get(from);
    if (!ep) return;
    ep.queue = ep.queue.then(async () => {
      if (this.closed || ep.pc.signalingState === 'closed') return;
      if(this.directCheckPolicy()===null&&(ep.directPreferred||ep.directUpgrade?.job?.tried)){this.closeRevokedDirect(ep);return;}
      if(data.type==='share-profile'){this.receiveShareProfile(ep,data);return;}
      if (data.type === 'view-height') { this.receiveViewHeight(ep,data.height); return; }
      if (data.type === 'offer' || data.type === 'answer') this.receiveViewHeight(ep,data.viewHeight);
      if (data.type === 'ice' && data.candidate && typeof data.candidate.candidate === 'string') {
        let candidate=data.candidate;const bridge=isMediaRelayCandidate(candidate.candidate);
        if(bridge &&
          !(data.mediaRelay===true && ep.linkRelayActive && (ep.offerRelay || ep.remoteRelayAccepted)))return;
        if(ep.directUpgrade&&!bridge&&ep.linkRelayActive){
          if(this.directCheckPolicy()===null||!ep.directPreferred&&!ep.directUpgrade?.job)return;
          if(ep.directUpgrade?.job&&!ep.directUpgrade.live(ep.directUpgrade.job))return;
          candidate=directMediaCandidate(candidate);if(!candidate)return;
        }
        const key = JSON.stringify(candidate);
        if (ep.candidateSet.has(key)) return;
        if(ep.candidateSet.size>=512)ep.candidateSet.delete(ep.candidateSet.values().next().value);
        ep.candidateSet.add(key);
        if(!this.candidateMatches(ep,candidate) || (bridge && !ep.remoteRelayAccepted)){
          if(ep.candidates.length>=128)ep.candidates.shift();
          ep.candidates.push(candidate);
        }else await ep.pc.addIceCandidate(candidate);
      } else if (data.type === 'offer' && !this.isHost && typeof data.sdp === 'string') {
        const tagged=Object.hasOwn(data,'directUpgrade');
        if(Number.isSafeInteger(data.round) && data.round < (ep.remoteRound || 0))return;
        if(Number.isSafeInteger(data.round) && data.round===ep.remoteRound && ep.pc.localDescription?.type==='answer'){
          if(tagged&&(!ep.directUpgrade?.job||data.directUpgrade!==ep.directUpgrade.job.nonce||!ep.directUpgrade.live(ep.directUpgrade.job)))return;
          this.emitSignal(from,{type:'answer',sdp:this.routeDescription(ep,ep.pc.localDescription.sdp,ep.remoteRelayAccepted,tagged),round:data.round,...(ep.remoteRelayAccepted?{mediaRelay:true}:{}),...(tagged?{directUpgrade:data.directUpgrade}:{})});
          return;
        }
        const oldUfrag=ep.pc.remoteDescription?.sdp.match(/^a=ice-ufrag:(.+)$/m)?.[1]?.trim();
        const nextUfrag=data.sdp.match(/^a=ice-ufrag:(.+)$/m)?.[1]?.trim();
        const restarting=ep.recovery||!!(ep.connectedOnce&&oldUfrag&&nextUfrag&&oldUfrag!==nextUfrag);
        const trial=tagged&&data.mediaRelay===true?ep.directUpgrade?.acceptOffer(data.directUpgrade):null;
        if(tagged&&!trial)return;
        if(!tagged){
          ep.directUpgrade?.cancel({result:null});
          if(restarting||data.mediaRelay!==true)this.cancelDirectForRecovery(ep);
        }
        if(trial)this.configureDirectUpgrade(ep);
        else if(data.mediaRelay===true){
          if(!ep.directPreferred)await this.prepareLinkRelay(ep,'remote');
        }
        else if(ep.linkRelayActive){ep.linkRelayActive=false;ep.linkRelay?.reject();}
        ep.remoteRelayAccepted=data.mediaRelay===true && !!ep.linkRelayActive;
        if(!trial&&(ep.pc.remoteDescription || ep.linkRelayActive))await this.updateIce(ep);
        if(this.closed || this.endpoints.get(ep.id)!==ep||ep.directRouteRevoked)return;
        this.screenSubscriptions.receiveNegotiation(ep,data);
        // ontrack can fire during setRemoteDescription. Set the endpoint's
        // layout first so incoming camera m-lines cannot become screen/audio.
        const mediaLines=data.sdp.match(/^m=(?:audio|video) /gm)?.length||0;
        const base=ep.baseSlots||[this.slots,...(this.session.internet?[MAX_PARTICIPANTS]:[])].find(n=>mediaLines===n*ROLES.length);
        const extended=ep.screenSubscriptions&&base&&mediaLines===base*VISUAL_ROLES.length;
        if(!base||(!extended&&mediaLines!==base*ROLES.length)||ep.cameraLanes&&!extended)throw new Error(tr('Несовместимая версия структуры медиа'));
        ep.baseSlots=base;ep.cameraLanes=!!extended;
        await ep.pc.setRemoteDescription({ type: 'offer', sdp: this.routeDescription(ep,data.sdp,ep.remoteRelayAccepted,!!trial) });
        if(trial&&!ep.directUpgrade.live(trial))return;
        const transceivers = ep.pc.getTransceivers();
        if(transceivers.length!==mediaLines)throw new Error(tr('Несовместимая версия структуры медиа'));
        for (let index = 0; index < transceivers.length; index++) {
          const { slot, role } = this.endpointTrackIdentity(ep,index);
          const t = transceivers[index];
          const mine = slot === this.selfSlot;
          t.direction = mine ? 'sendonly' : 'recvonly';
          if (mine) {
            await t.sender.replaceTrack(this.subscribedTrack(ep,slot,role,this.outgoingTrack(ep,slot,role)));
            t.sender.setStreams(...this.senderStreams(slot, role,ep));
          }
        }
        this.restoreCameraStreams(ep);
        if(trial&&!ep.directUpgrade.live(trial))return;
        await ep.pc.setLocalDescription(stereoDescription(await ep.pc.createAnswer()));
        if(trial&&!ep.directUpgrade.live(trial))return;
        ep.answeredAt=Date.now();
        ep.remoteRound=Number.isSafeInteger(data.round)?data.round:undefined;
        this.emitSignal(from, { type: 'answer', sdp: this.routeDescription(ep,ep.pc.localDescription.sdp,ep.remoteRelayAccepted,!!trial),round:ep.remoteRound,...(ep.remoteRelayAccepted?{mediaRelay:true}:{}),...(trial?{directUpgrade:trial.nonce}:{}) });
        if(restarting)this.routeEvent(ep,'restart-answer',ep.routeReason||'remote');
        await this.flushCandidates(ep);
        await this.applyEncoding(ep);
        await this.refreshScreenSubscriptions();
      } else if (data.type === 'answer' && this.isHost && typeof data.sdp === 'string') {
        if (ep.pc.signalingState !== 'have-local-offer' || (data.round!==undefined && data.round!==ep.round)) return;
        const tagged=Object.hasOwn(data,'directUpgrade');
        if(tagged&&(!ep.directUpgrade?.acceptsAnswer(data.directUpgrade)||data.mediaRelay!==true)||!tagged&&ep.directUpgrade?.job?.tried)return;
        ep.remoteRelayAccepted=data.mediaRelay===true && !!ep.offerRelay && !!ep.linkRelayActive;
        // Resolve capability before the answer can activate the preallocated
        // outgoing screen senders. A legacy answer leaves them untouched.
        const upgraded=this.screenSubscriptions.receiveNegotiation(ep,data);
        if(upgraded)await this.reconcileEndpointScreens(ep);
        await ep.pc.setRemoteDescription({ type: 'answer', sdp: this.routeDescription(ep,data.sdp,ep.remoteRelayAccepted,tagged) });
        if(upgraded){
          ep.cameraLanes=true;
          for(let slot=0;slot<ep.baseSlots;slot++)ep.pc.addTransceiver('video',{
            direction:slot===ep.remoteSlot?'recvonly':'sendonly',
            ...(slot===ep.remoteSlot?{}:{sendEncodings:[{active:false}]}),
            streams:slot===ep.remoteSlot?[]:this.senderStreams(slot,'camera',ep),
          });
          ep.videoNegotiationPending=true;
          this.publishVideoSources();
        }
        if(ep.recovery)this.routeEvent(ep,'restart-answer',ep.routeReason);
        await this.flushCandidates(ep);
        await this.applyEncoding(ep);
        await this.refreshScreenSubscriptions();
        if(ep.offerRelay && data.mediaRelay!==true){
          // An old/unsupported counterpart keeps ordinary ICE. Do not trap the call on a local-only adapter.
          ep.linkRelayActive=false;ep.linkRelay?.reject();
          await this.updateIce(ep);await this.offer(ep,true);
          return;
        }
        if (ep.videoNegotiationPending&&!ep.directUpgrade?.job?.tried) {
          ep.videoNegotiationPending = false;
          await this.offer(ep);
        }
      } else if (data.type === 'restart' && this.isHost) {
        if(data.mediaRelay===true)ep.linkRelayRequested=true;
        if(data.routeChanged===true)this.routeChanged(ep,'remote');
        else{
          if(!ep.recovery)ep.routeReason='remote';
          this.maybeRestart(ep);
        }
      }
    }).catch(e => { if (ep.directUpgrade?.job?.tried)ep.directUpgrade.cancel();else if (!this.closed) this.onError(`${tr("Медиа: ")}${e.message}`); });
    return ep.queue;
  }

  candidateMatches(ep,candidate) {
    const sdp=ep.pc.remoteDescription?.sdp;
    if(!sdp)return false;
    const ufrag=candidate.usernameFragment || candidate.candidate?.match(/ ufrag (\S+)/)?.[1];
    return !ufrag || sdp.split(/\r?\n/).includes('a=ice-ufrag:'+ufrag);
  }

  async flushCandidates(ep) {
    for (const candidate of ep.candidates.splice(0)) {
      const bridge=isMediaRelayCandidate(candidate.candidate);
      if(bridge && !(ep.linkRelayActive && ep.remoteRelayAccepted))continue;
      if(ep.directUpgrade&&!bridge&&ep.linkRelayActive&&(this.directCheckPolicy()===null||!ep.directPreferred&&!ep.directUpgrade?.job?.tried))continue;
      if(this.candidateMatches(ep,candidate))await ep.pc.addIceCandidate(candidate);
    }
  }

  async setLocalTrack(role, track) {
    if (!VISUAL_ROLES.includes(role) || this.selfSlot < 0 || this.closed) return;
    const slot = this.selfSlot;
    if(track&&!this.isHost&&!this.allowed(slot,role))return;
    if (track) this.tracks.set(`${slot}:${role}`, track);
    else this.tracks.delete(`${slot}:${role}`);
    if (this.isHost) await this.forwardTrack(slot, role, track);
    else {
      const ep = this.endpoints.get(this.session.hostId);
      if(ep?.screenSubscriptions&&role!=='voice')return this.reconcileEndpointScreens(ep);
      const wireRole=role==='camera'?'screen':role;
      const sender = ep?.pc.getTransceivers()[trackIndex(slot, wireRole)]?.sender;
      if (sender) {
        await sender.replaceTrack(this.outgoingTrack(ep,slot,wireRole));
        sender.setStreams(...this.senderStreams(slot,wireRole,ep));
      }
      if (ep) await this.applyEncoding(ep);
    }
  }

  // Both sources are disjoint on a compatible connection. Clear all previous
  // visual and system senders before publishing the new identity. A failed
  // replacement never makes old screen RTP into an unwatched camera.
  setLocalVisual(video,system,source='screen',current=()=>true){
    const generation=this.visualGeneration=(this.visualGeneration||0)+1;
    const valid=()=>!this.closed&&generation===this.visualGeneration&&current();
    const change=(this.visualQueue||Promise.resolve()).catch(()=>{}).then(async()=>{
      if(!valid())return false;
      await this.setLocalTrack('system',null);
      await this.setLocalTrack('screen',null);
      await this.setLocalTrack('camera',null);
      if(!valid())return false;
      this.setVideoSource(source);
      if(video)await this.setLocalTrack(source==='camera'?'camera':'screen',video);
      if(!valid())return false;
      if(system&&source==='screen')await this.setLocalTrack('system',system);
      return valid();
    });
    this.visualQueue=change;
    return change;
  }

  async forwardTrack(slot, role, track) {
    if (!this.isHost) return;
    const outcomes = await Promise.allSettled([...this.endpoints.values()].map(async ep => {
      if (ep.remoteSlot === slot || ep.pc.signalingState === 'closed') return;
      if(ep.screenSubscriptions&&role!=='voice')return this.reconcileEndpointScreens(ep);
      const wireRole=role==='camera'?'screen':role;
      const sender = ep.pc.getTransceivers()[trackIndex(slot,wireRole)]?.sender;
      if (sender) {
        await sender.replaceTrack(this.outgoingTrack(ep,slot,wireRole));
        sender.setStreams(...this.senderStreams(slot,wireRole,ep));
      }
      await this.applyEncoding(ep);
    }));
    const failure = outcomes.find(o => o.status === 'rejected');
    if (failure) throw failure.reason;
  }

  async setQuality({ bitrate, fps, content }) {
    this.bitrate = Math.max(1_000_000, Math.min(32_000_000, Number(bitrate) || 8_000_000));
    this.content=content==='detail'?'detail':'motion';
    this.fps = Math.max(15, Math.min(60, Number(fps) || 30));
    this.publishShareProfile();
    await Promise.all([...this.endpoints.values()].map(ep => this.applyEncoding(ep)));
  }

  applyEncoding(ep) {
    ep.encodingQueue = ep.encodingQueue.then(() => this.applyEncodingNow(ep)).catch(error => {
      if (!this.closed) this.onError(`${tr("Настройка кодирования: ")}${error.message}`);
    });
    return ep.encodingQueue;
  }

  async applyEncodingNow(ep) {
    if (this.closed || !ep.pc.remoteDescription || ep.pc.signalingState !== 'stable') return;
    const transceivers = ep.pc.getTransceivers();
    const codecWork=[];
    const current=()=>!this.closed&&this.endpoints.get(ep.id)===ep&&ep.pc.signalingState==='stable';
    const activeTrack=(track,forwarded,role,peer)=>Boolean(track && track.readyState!=='ended' &&
      (!forwarded || (!track.muted && (role==='voice' ? peer?.micMuted!==true : peer?.sharing!==false))));
    // The LINK media lane has a bounded 4 MiB/s datagram budget. Leave headroom
    // for audio, RTCP and framing, shared by every screen sent to this endpoint.
    // Keep the ordinary route's quality and the existing congestion controller.
    const relayLimited=ep.linkRelayActive&&!ep.directPreferred;
    const screens=relayLimited?transceivers.filter(({sender},index)=>{
      const {role,slot}=this.endpointTrackIdentity(ep,index);
      return videoRole(role) && this.screenSubscriptions.permits(ep,slot,role) && activeTrack(sender.track,slot!==this.selfSlot,role,this.peers.find(p=>p.slot===slot));
    }).length:0;
    const relayVideoCeiling=relayLimited?28000000/Math.max(1,screens):Infinity;
    for (let i = 0; i < transceivers.length; i++) {
      const { sender, currentDirection, direction, mid } = transceivers[i];
      if(!sender.track && !['sendonly','sendrecv'].includes(currentDirection ?? direction))continue;
      const {role,slot} = this.endpointTrackIdentity(ep,i);
      const forwarded=slot!==this.selfSlot;
      const peer=forwarded ? this.peers.find(p=>p.slot===slot) : null;
      const track=sender.track;
      // Local placeholder transceivers reserve audio/video bandwidth as soon as
      // DTLS connects. A forwarded receiver can also exist before it has media.
      const active=this.screenSubscriptions.permits(ep,slot,role)&&activeTrack(track,forwarded,role,peer);
      // Only a locally selected screen, never a camera or a forwarded source.
      // Apply ordinary bitrate, FPS, audio and permissions first; this optional
      // one-time encoder choice cannot prevent their normal configuration.
      if(this.screenCodec&&!forwarded&&role==='screen'){
        const screen=active&&this.videoSource(slot)==='screen'&&this.actualTrack(slot,'screen')===track?track:null;
        const settings=nativeGame(screen)?.peak||screen?.getSettings?.()||{};
        codecWork.push({sender,track:screen,profile:{width:settings.width,height:settings.height,fps:this.fps,bitrate:this.bitrate}});
      }
      const origin=forwarded ? this.endpoints.get(peer?.id)?.shareProfile : this;
      const game=!forwarded&&role==='screen'&&isFastGameTrack(track);
      const limits=ep.quality?.limits(origin?.content || 'motion',mid??undefined,game) || {height:0,fps:60,bitrate:Infinity};
      const capture=game&&nativeGame(track);
      const gpuScale=capture&&await capture.adapt(this.endpoints.size,active?limits.height:0,active?ep.viewHeight:0);
      if(capture&&(!current()||track!==sender.track))return;
      const params = sender.getParameters();
      if (!params.encodings?.length)continue;
      const ceiling=origin?.bitrate ?? 32000000;
      const wanted=active ? {
        active,
        // Keep the existing system audio ceiling and priority. The separate
        // capture/timing fixes do not reserve an emergency cap against video.
        maxBitrate:videoRole(role)?Math.min(ceiling,limits.bitrate,relayVideoCeiling):role==='system'?192000:64000,
        priority:role==='voice'?'high':videoRole(role) && (limits.height||Number.isFinite(limits.bitrate))?'low':'medium',
      } : {active};
      let changed=false;
      if(active && videoRole(role)){
        wanted.maxFramerate=Math.min(origin?.fps ?? 60,limits.fps);
        wanted.scaleResolutionDownBy=gpuScale?1:this.scaleFor(ep,slot,sender.track,limits.height);
        // Chromium can stay at 180p after its startup estimate. Keep the
        // screen at source resolution on a healthy path and favour motion
        // once the link or encoder is under sustained pressure.
        // Never stack WebRTC spatial adaptation on top of a game scale.
        // On this sender the resolution ladder belongs to LINK alone.
        const favourMotion = !game && origin?.content!=='detail' && (this.videoSource(slot)==='camera' || limits.height>0 || Number.isFinite(limits.bitrate));
        const preference = !origin ? 'balanced' : favourMotion ? 'maintain-framerate' : 'maintain-resolution';
        if(params.degradationPreference!==preference){params.degradationPreference=preference;changed=true;}
      }
      for(const encoding of params.encodings){
        for(const [key,value] of Object.entries(wanted)){
          if(encoding[key]!==value){encoding[key]=value;changed=true;}
        }
      }
      if(!changed)continue;
      try { await sender.setParameters(params); } catch (error) {
        // A disappearing sender during leave is benign. Actual parameter failures are surfaced.
        if (!this.closed && (sender.track || !active) && ep.pc.connectionState !== 'closed') this.onError(`${tr("Ограничение битрейта не применено: ")}${error.message}`);
      }
    }
    this.restoreCameraStreams(ep);
    for(const {sender,track,profile} of codecWork){
      if(!current())return;
      await this.screenCodec.update(sender,track,profile,current);
    }
  }

  restoreFileChannel(ep){
    if(!this.isHost || !this.files || ep.pc.connectionState!=='connected' || ep.pc.sctp?.state!=='connected')return;
    if(this.files.channels.has(ep.id)){
      if(this.files.bulk.has(ep.id))ep.fileRetries=0;
      return;
    }
    const now=Date.now();
    if((ep.fileRetries||0)>=3 || now<(ep.fileRetryAt||0))return;
    ep.fileRetries=(ep.fileRetries||0)+1;ep.fileRetryAt=now+6000;
    try{this.files.attach(ep.id,ep.pc.createDataChannel('link-files-v1'));}
    catch{ /* The next observation retries if SCTP is still connected. */ }
  }

  async collectStats() {
    if (this.closed) return;
    for (const ep of this.endpoints.values()) {
      if(ep.directRouteRevoked)continue;
      if(this.directCheckPolicy()===null&&(ep.directPreferred||ep.directUpgrade?.job?.tried)){this.closeRevokedDirect(ep);continue;}
      this.restoreFileChannel(ep);
      const beforeGeneration=mediaIceGeneration(ep.pc);
      const report = await ep.pc.getStats();
      const afterGeneration=mediaIceGeneration(ep.pc),generation=beforeGeneration===afterGeneration?afterGeneration:null;
      if (this.closed || this.endpoints.get(ep.id) !== ep) continue;
      let sent = 0, received = 0, framesDecoded=0, routePair=null, rtt = null, candidateType = '', timestamp = 0;
      const {samples:rawVideo,next}=videoSamples(report,ep.videoHistory);
      ep.videoHistory=next;
      const senders=ep.pc.getTransceivers();
      // Reuse encoding information for the controller and the presentation.
      // Old rows for stopped/disabled senders may still exist in getStats.
      const liveSenders=new Map(),unreadableSenders=new Set();
      for(const {mid,sender} of senders){
        if(sender.track?.readyState==='live'){
          try{liveSenders.set(mid,sender.getParameters().encodings?.[0]);}
          catch{liveSenders.set(mid,undefined);unreadableSenders.add(mid);}
        }
      }
      const visibleSenders=new Set([...liveSenders].filter(([mid,encoding])=>!unreadableSenders.has(mid)&&encoding?.active!==false).map(([mid])=>mid));
      const rawVideos=activeVideoRows(rawVideo,'in');
      const presentedRows=[...rawVideos,...activeVideoRows(rawVideo,'out',visibleSenders)];
      const video=presentedRows.flatMap(v=>{
        const identity=this.endpointMidIdentity(ep,v.mid);
        if(!identity)return [];
        if(!ep.screenSubscriptions)return [v];
        const isolatedCamera=this.videoSource(identity.slot)==='camera'&&!this.visualNeedsSelection(identity.slot);
        if(identity.role==='camera')return isolatedCamera?[{...v,mid:String(trackIndex(identity.slot,'screen'))}]:[];
        return isolatedCamera?[]:[v];
      });
      const videos=video.filter(v=>v.direction==='in');
      if(this.isHost) for(const sample of rawVideos){
        const identity=this.endpointMidIdentity(ep,sample.mid);
        const role=identity&&ep.screenSubscriptions&&this.videoSource(identity.slot)==='camera'?'camera':'screen';
        const freshFrame=sample.pipeline?.decodedFps>0||identity&&!this.inputHeights.has(identity.slot)&&sample.frames>0;
        if(identity?.role===role && identity.slot===ep.remoteSlot && freshFrame && sample.height>0 && this.inputHeights.get(identity.slot)!==sample.height){
          this.inputHeights.set(identity.slot,sample.height);
          // Forwarders scale the video that actually arrived. An outgoing
          // congestion ceiling applies even to viewers who selected Original.
          for(const other of this.endpoints.values()){
            if(other!==ep && (other.viewHeight || other.quality?.limits(ep.shareProfile?.content).height))
              this.applyEncoding(other);
          }
        }
      }
      let protocol=null,relayProtocol=null,pairId=null,linkRelaySelected=false,bilateralRelay=false;
      let localCandidates = 0, available = 0;
      const localTypes=new Set(),remoteTypes=new Set();
      report.forEach(s => {
        if (s.type === 'local-candidate'){localCandidates++;localTypes.add(s.candidateType);}
        if (s.type === 'remote-candidate')remoteTypes.add(s.candidateType);
        if (s.type === 'outbound-rtp') { sent += s.bytesSent || 0; timestamp = Math.max(timestamp, s.timestamp); }
        if (s.type === 'inbound-rtp') {
          received += s.bytesReceived || 0;
          if(s.kind==='video')framesDecoded+=s.framesDecoded||0;
          timestamp = Math.max(timestamp, s.timestamp);
        }
        if (s.type === 'transport' && s.selectedCandidatePairId) {
          const pair = report.get(s.selectedCandidatePairId);
          if (pair){pairId=s.selectedCandidatePairId;routePair=pair;}
          rtt = pair?.currentRoundTripTime ?? null;
          const types=[pair?.remoteCandidateId,pair?.localCandidateId].map(id=>report.get(id)?.candidateType);
          candidateType=types.includes('relay')?'relay':types[0] || '';
          const local=report.get(pair?.localCandidateId);
          linkRelaySelected=!!ep.linkRelayActive && !!ep.linkRelay?.selected(local);
          const remote=report.get(pair?.remoteCandidateId);
          bilateralRelay=linkRelaySelected&&remote?.candidateType==='relay'&&
            (!remote.address||/^198\.18\.0\.[12]$/.test(remote.address))&&
            (!Number.isInteger(remote.port)||remote.port>=40000&&remote.port<=40003);
          protocol=['udp','tcp'].includes(local?.protocol)?local.protocol:null;
          relayProtocol=['udp','tcp','tls'].includes(local?.relayProtocol)?local.relayProtocol:null;
          available=pair?.availableOutgoingBitrate || 0;
        }
      });
      const routeLanes=new Map(senders.flatMap((t,index)=>t.mid==null?[]:[[String(t.mid),this.endpointTrackIdentity(ep,index)]]));
      const mediaSnapshot=generation?directUpgradeSnapshot(report,(mid,kind)=>this.stillReceivesLane(ep,mid+':'+kind,routeLanes),generation,!!ep.directUpgrade):null;
      const stable=this.routeHealth(ep)==='connected'&&ep.pc.signalingState==='stable';
      this.recordRouteProgress(ep,{pairId,received,framesDecoded,pair:routePair,linkRelaySelected,bilateralRelay,generation,mediaSnapshot});
      if(ep.directUpgrade&&(linkRelaySelected||ep.directUpgrade.job))ep.directUpgrade.observe(mediaSnapshot,stable,linkRelaySelected);
      else if(ep.directUpgrade){ep.directUpgrade.last=ep.directUpgrade.recent=null;}
      if(ep.directRouteRevoked)continue;
      if(this.directCheckPolicy()===null&&(ep.directPreferred||ep.directUpgrade?.job?.tried)){this.closeRevokedDirect(ep);continue;}
      this.confirmRouteRecovered(ep);
      const audio=audioContinuity(report,ep.audioHistory || new Map(),new Map(senders.filter(t=>!this.watchBuffer.applied.get(t.receiver)).map(t=>[t.mid,t.receiver])));
      ep.audioHistory=audio.next;
      const audioTracks={voice:0,system:0};
      const activeAudio=new Map();
      const voicePressure=Date.now()<(ep.remoteVoicePressureUntil||0);
      const systemPressure=Date.now()<(ep.remoteSystemPressureUntil||0);
      if(ep.quality && ep.pc.connectionState==='connected'){
        const screens=new Map();
        for(const [index,{mid,sender}] of senders.entries()){
          if(!sender.track||sender.track.readyState!=='live'||!liveSenders.has(mid))continue;
          const encoding=liveSenders.get(mid);
          const identity=this.endpointTrackIdentity(ep,index),role=identity?.role;
          if(sender.track.kind==='audio'&&encoding?.active!==false&&Object.hasOwn(audioTracks,role)){
            audioTracks[role]++;
            activeAudio.set(mid,{role,slot:identity.slot,cap:encoding?.maxBitrate});
          }
          if(sender.track.kind!=='video')continue;
          if(encoding?.active!==false)screens.set(mid,encoding?.maxFramerate);
        }
        const activeRows=activeOutboundVideo(rawVideo,screens).filter(v=>!unreadableSenders.has(v.mid));
        const outbound=activeRows.filter(v=>v.mbps>0 || v.sourceFps>0);
        // A transiently incomplete capability probe may require one bounded
        // repeat after the ordinary encoder configuration becomes stable.
        // Only the actually selected, local screen (not a camera/forwarded
        // source) may request it; the controller remains unchanged.
        const codecAdvice=!!this.screenCodec&&senders.some(({sender,mid},index)=>{
          const identity=this.endpointTrackIdentity(ep,index);
          return screens.has(mid)&&!unreadableSenders.has(mid)&&identity?.slot===this.selfSlot&&identity.role==='screen'&&
            this.videoSource(this.selfSlot)==='screen'&&this.actualTrack(this.selfSlot,'screen')===sender.track&&
            this.screenCodec.needsAdvice(sender,undefined,nativeGame(sender.track)?.peak||sender.track?.getSettings?.(),this.fps,this.bitrate);
        });
        if(this.watchBuffer.interactive===ep.id&&this.watchBuffer.selected===ep.id&&this.videoSource(ep.remoteSlot)==='screen'){
          const screen=rawVideos.find(v=>{
            const lane=this.endpointMidIdentity(ep,v.mid);
            return lane?.slot===ep.remoteSlot&&lane.role==='screen';
          });
          const packet=gameReport(this.gameTurn(ep,'guest'),screen);
          if(packet)this.sendControl(ep.id,packet);
        }
        let gameTrack=null;
        if(ep.play){
          const evidence=ep.gameReport;
          ep.gameReport=null;
          const lane=senders.find(({sender,mid},index)=>{
            const identity=this.endpointTrackIdentity(ep,index);
            return identity?.slot===this.selfSlot&&identity.role==='screen'&&this.videoSource(this.selfSlot)==='screen'&&isFastGameTrack(sender.track)&&
              this.actualTrack(this.selfSlot,'screen')===sender.track;
          });
          if(lane&&screens.has(lane.mid)&&this.gameTurn(ep,'host'))gameTrack=lane.sender.track;
          if(lane&&this.screenCodec){
            const {sender,mid}=lane,track=sender.track;
            const current=()=>!this.closed&&this.endpoints.get(ep.id)===ep&&sender.track===track&&ep.pc.signalingState==='stable';
            const video=activeRows.find(v=>v.mid===mid);
            ep.encodingQueue=ep.encodingQueue.then(()=>{
              // A turn or channel can change while waiting for setParameters.
              const turn=this.gameTurn(ep,'host');
              const report=evidence&&evidence.channel===ep.play.channel&&performance.now()-evidence.at<=3000&&
                acceptsReport(evidence.packet,turn)?evidence.packet:null;
              return this.screenCodec?.reviewGame(sender,{
                turn,report,
                // Software trials would read back shared GPU frames, or affect
                // several viewers on a room guest's single uplink.
                eligible:!!turn&&!nativeGame(track)&&this.peers.length===2&&this.endpoints.size===1&&screens.size===1&&
                  screens.has(mid)&&this.fps===60&&(globalThis.navigator?.hardwareConcurrency??0)>=8&&stable&&!unreadableSenders.has(mid),
                video,pairId,rttMs:rtt===null?null:rtt*1000
              },current);
            }).catch(()=>{});
            await ep.encodingQueue;
          }
        }
        const codecFallbacks=this.screenCodec?senders.filter(({sender,mid})=>screens.has(mid)&&!unreadableSenders.has(mid)&&this.screenCodec.needsFallback(sender,activeRows.find(v=>v.mid===mid))):[];
        if(codecFallbacks.length){
          const current=()=>!this.closed&&this.endpoints.get(ep.id)===ep&&ep.pc.signalingState==='stable';
          ep.encodingQueue=ep.encodingQueue.then(async()=>{
            for(const {sender} of codecFallbacks)if(current())await this.screenCodec.fallback(sender,current);
          }).catch(()=>{});
          await ep.encodingQueue;
        }
        const active=screens.size;
        const systemRough=systemPlayoutPressure(audio.samples);
        // The legacy rough flag is a video control input. Do not mix in
        // audio-only symptoms; older versions ignore the separated flags.
        const general=videos.some(v=>v.mbps>0&&(v.fractionLost>=0.15||v.fractionLost>0.05&&v.fps<12));
        const rough=general;
        ep.voicePressureSamples=voicePlayoutPressure(audio.samples)?Math.min(2,(ep.voicePressureSamples||0)+1):0;
        ep.systemPressureSamples=systemRough?Math.min(2,(ep.systemPressureSamples||0)+1):0;
        const voice=ep.voicePressureSamples>=2;
        const system=ep.systemPressureSamples>=2;
        if((rough||voice||system||ep.reportedRough||ep.reportedVoicePressure||ep.reportedSystemPressure) && this.sendControl(ep.id,{kind:'playout-pressure',rough,general,voice,system})){
          ep.reportedRough=rough;ep.reportedVoicePressure=voice;ep.reportedSystemPressure=system;
        }
        if(gameTrack&&(gameTrack!==this.actualTrack(this.selfSlot,'screen')||!this.gameTurn(ep,'host')))gameTrack=null;
        const changed=ep.quality.sample({pairId,available,gameTrack,rttMs:rtt===null?null:rtt*1000,active,activeMids:[...screens.keys()],
          video:outbound,receiverPressure:Date.now()<(ep.remotePressureUntil||0),audioTracks});
        if(changed||codecAdvice)await this.applyEncoding(ep);
      }
      const adaptive=ep.quality?.limits(this.content,undefined,isFastGameTrack(this.actualTrack(this.selfSlot,'screen')));
      const audioTx=outboundAudioSamples(report,ep.audioTxHistory||new Map(),activeAudio);
      ep.audioTxHistory=audioTx.next;
      const previous = this.statHistory.get(ep.id);
      const seconds = previous ? (timestamp - previous.timestamp) / 1000 : 0;
      this.statHistory.set(ep.id, { sent, received, timestamp });
      const inbound=inboundCounters(report,mid=>this.endpointMidIdentity(ep,mid));
      this.watchBuffer.alignOutput(ep,report,inbound);
      this.onStats({ peerId: ep.id, state: ep.pc.connectionState, rttMs: rtt === null ? null : Math.round(rtt * 1000),
        outgoingMbps: seconds > 0 ? Math.max(0, (sent - previous.sent) * 8 / seconds / 1e6) : 0,
        incomingMbps: seconds > 0 ? Math.max(0, (received - previous.received) * 8 / seconds / 1e6) : 0,
        candidateType, protocol, relayProtocol, available, video, videos, bitrateLimit:this.bitrate, fpsLimit:this.fps, localCandidates, inbound, sampledAt: new Date().toISOString(),
        audio:audio.samples,audioTx:audioTx.samples,audioReserveBps:mediaAudioReserve(audioTracks),voicePressure,systemPressure,
        adaptiveHeight:adaptive?.height,adaptiveFps:adaptive?.fps,adaptiveRate:Number.isFinite(adaptive?.bitrate)?adaptive.bitrate:null,
        tcpFallback:!!ep.tcpFallback,linkRelayState:linkRelaySelected?'active':ep.directPreferred?'standby':ep.linkRelay?.state||'unsupported',
        linkRelayAttempts:ep.linkRelay?.attempts||0,recoveryReason:ep.recoveryReason||null,iceFailures:ep.iceFailures||0,iceTimeouts:ep.iceTimeouts||0,
        routeAge:Date.now()-ep.createdAt,iceErrors:[...(ep.iceErrors || [])],localTypes:[...localTypes],remoteTypes:[...remoteTypes],chatState:ep.channel?.readyState || '—',
        sdpState:ep.pc.signalingState,remoteSdp:Boolean(ep.pc.remoteDescription),attempts:ep.restartCount,
        servers:(ep.pc.getConfiguration().iceServers || []).flatMap(s=>[].concat(s.urls)).map(u=>u.split(':')[0]),
        iceState: ep.pc.iceConnectionState, gatheringState: ep.pc.iceGatheringState });
    }
  }

  recordRouteProgress(ep,{pairId,received,framesDecoded,pair,linkRelaySelected,bilateralRelay,generation,mediaSnapshot}){
    // Keep only counters and an opaque selected-pair key in memory; no address
    // or RTCStatsReport escapes this method. Outbound bytes alone do not prove
    // a working path because they may be queued locally.
    const now=Date.now(),old=ep.routeSample;
    const bytes=Number.isFinite(pair?.bytesReceived)?pair.bytesReceived:0;
    const responses=Number.isFinite(pair?.responsesReceived)?pair.responsesReceived:0;
    const observed=mediaSnapshot!==undefined;
    const exactProgress=observed?ep.routeEvidence?.observe(mediaSnapshot,this.routeHealth(ep)==='connected'&&ep.pc.signalingState==='stable',bilateralRelay,now):null;
    if(observed&&ep.mediaPartial){
      const cutoff=Math.max(ep.outageAt??0,ep.recovery?(ep.lastRestart||0):0),expected=new Set([...(ep.recoveryExpected||[])].filter(mid=>this.stillReceivesLane(ep,mid)));
      if(expected.size&&!ep.routeEvidence?.progresses(expected,cutoff,now,!!ep.returningFromDirect)){
        ep.mediaPartial=false;this.scheduleRestart(ep,0);
      }
    }
    const mediaProgress=observed?!!exactProgress:!!old&&(received>old.received||framesDecoded>old.framesDecoded);
    // Transport proof remains compatible with idle/legacy statistics where
    // a selected RTP snapshot is unavailable. It never satisfies an active
    // expected lane: that requires the strict RouteRecoveryEvidence above.
    const samePair=!!old&&!!pairId&&old.pairId===pairId&&old.generation===generation;
    const transportProgress=samePair&&
      (bytes>old.bytes||responses>old.responses);
    ep.routeSample={pairId,generation,received,framesDecoded,bytes,responses,sampledAt:now};
    if(mediaProgress||transportProgress)this.routeProof(ep,exactProgress?.since??(samePair?old.sampledAt:undefined));
    if(mediaProgress&&ep.routeMediaPending){ep.routeMediaPending=false;this.routeEvent(ep,'media-progress');}
    if(linkRelaySelected&&!ep.bridgeSelected)this.routeEvent(ep,'bridge-selected');
    if(!linkRelaySelected&&ep.bridgeSelected)ep.directCheck?.cancel();
    if(linkRelaySelected&&ep.directPreferred){ep.directPreferred=false;void this.applyEncoding(ep);}
    ep.bridgeSelected=!!linkRelaySelected;
    if(this.routeHealth(ep)==='connected')ep.connectedOnce=true;
  }

  async removeEndpoint(id, slot) {
    const ep = this.endpoints.get(id);
    if (ep) {
      ep.directCheck?.close();
      ep.directUpgrade?.close();
      ep.linkRelay?.close();
      ep.routeEvidence?.reset();ep.recoveryExpected=null;
      ep.play?.dispose();
      ep.trackEvents?.abort();
      clearTimeout(ep.probeTimer);clearTimeout(ep.disconnectedTimer);clearTimeout(ep.routeWatchTimer);
      clearTimeout(ep.connectionTimer);
      clearTimeout(ep.videoSourceRetry);
      clearTimeout(ep.screenControlRetry);
      this.files?.detach?.(id);ep.pc.ondatachannel=null;
      ep.pc.ontrack = null;
      ep.pc.onicecandidate = ep.pc.onicecandidateerror = null;
      ep.pc.onconnectionstatechange = ep.pc.oniceconnectionstatechange = null;
      ep.pc.close();
      this.endpoints.delete(id); this.inputHeights.delete(slot); this.publishViewHeights();
      if(!this.closed&&this.endpoints.size===1&&nativeGame(this.actualTrack(this.selfSlot,'screen')))
        this.applyEncoding(this.endpoints.values().next().value);
      this.statHistory.delete(id);
    }
    this.speakers.delete(id);
    if (this.isHost && Number.isInteger(slot)) {
      for (const role of VISUAL_ROLES) {
        this.rawTracks.delete(`${slot}:${role}`);this.tracks.delete(`${slot}:${role}`);
        this.onTrack({ slot, role, track: null });
        await this.forwardTrack(slot, role, null);
      }
    }
    await this.refreshScreenSubscriptions();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.statsTimer);
    this.screenCodec?.close();
    this.watchBuffer.close();
    for (const ep of this.endpoints.values()) {
      ep.directCheck?.close();
      ep.directUpgrade?.close();
      ep.linkRelay?.close();
      ep.routeEvidence?.reset();ep.recoveryExpected=null;
      ep.play?.dispose();
      ep.trackEvents?.abort();
      clearTimeout(ep.probeTimer);clearTimeout(ep.disconnectedTimer);clearTimeout(ep.routeWatchTimer);
      clearTimeout(ep.connectionTimer);
      clearTimeout(ep.videoSourceRetry);
      clearTimeout(ep.screenControlRetry);
      ep.pc.ontrack = ep.pc.onicecandidate = ep.pc.onicecandidateerror = ep.pc.onconnectionstatechange = ep.pc.oniceconnectionstatechange = null;
      ep.pc.close();
    }
    this.endpoints.clear();
    this.screenGroups.clear();
    this.voiceGroups.clear();
    this.videoSources.clear();
    this.rawTracks.clear();this.tracks.clear();this.files?.close();
    this.statHistory.clear();
  }
}
