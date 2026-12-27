import {DirectPlayPairs} from './play-direct.mjs';
import {playView} from './play-view.mjs';
import {playPanel} from './play-panel.mjs';
import {bindPlayAdapter} from './play-adapter.mjs';
import {showFileCheck} from './attachment-draft.mjs';
import {chatComposer} from './chat-composer.mjs';
import {createChatView} from './chat-view.mjs';
import {updateControls} from './update-controls.mjs';
import {RoomFiles} from './room-files.mjs';
import {requestNotices} from './request-notices.mjs';
import {createWorkspace} from './workspace.mjs';
import {tr} from './locale.mjs';
import {bindProfileAppearance,paintAvatar} from './profile-appearance.mjs';
import {bindProfileWelcome} from './profile-welcome.mjs';
import {bindHelpCenter} from './help-center.mjs';
import {bindSettingsNavigation} from './settings-navigation.mjs';
import {roomTabs} from './room-tabs.mjs';
import {bindStorageControls} from './storage-controls.mjs';
import {bindDiagnosticRecorder} from './diagnostic-recorder.mjs';
import {gamePathText} from './game-path.mjs';
import {diagnosticMediaSample} from './diagnostic-media.mjs';
import {roomPortraits} from './room-portraits.mjs';
import {participantMix} from './participant-mix.mjs';
import {bindDesktopHelp} from './desktop-help.mjs';
import {bindHelpBoard} from './help-board.mjs';
import {participantSoundMenu} from './participant-sound-menu.mjs';
import {attachVideo, bindPlayerControls, localPreviewMode, visualSinkAllowed} from './player-controls.mjs';
import {rememberHostWatch,reconcileHostWatch,rememberDelegatedWatch,reconcileDelegatedWatch,rememberDirectWatch,reconcileDirectWatch,
  rememberGuestShare,guestShareStatus} from './watch-resume.mjs';
import {localCaptureFormat, outgoingScreens, videoFormat, playbackProbe} from './stream-inspector.mjs';
import {captureGame,nativeGame,stopVisual,windowFrameReady} from './game-capture.mjs';
import {bitrateChoice, streamProfile, gameCadence} from './stream-profile.mjs';
import { RoomMedia, ROLES } from './peer.mjs';
import {RoomMicrophoneChoice} from './room-microphone.mjs';
import { AudioMixer, Microphone, volumeLimit } from './audio.mjs';
import { ScreenAudioRecovery } from './screen-audio-recovery.mjs';
import {bindAudioOutputControls} from './audio-output-controls.mjs';

import { directPanel } from './direct-panel.mjs';
import { internetPanel } from './internet-panel.mjs';
import { removeDisplayAudio, openProtectedAudio } from './capture.mjs';
import {cameraCapture,cameraError} from './camera-capture.mjs';
import {callPictureInPicture} from './camera-call-layout.mjs';
import { roomReport, routeProblem, installationMessage } from './diagnostics.mjs';
import {NetworkJournal} from './network-journal.mjs';

const $ = id => document.getElementById(id);
import {language,localizeStatic} from './locale.mjs';
const api = window.craftlink;
let internet, direct, workspace, projectUpdates;
const defaults = { preferFiles:false,identityMode:"auto",playerPinned:false,dnd:false,systemNotices:true,hideNoticeNames:false,streamerPrivacy:false,jabberBlocked:{},directoryFilter:'all',directorySort:'available',jabberFavorites:{},jabberRecent:{}, accountIntroSeen:false, registrationService:'', viewHeight:0, accountProvider:'', publicStun:true, cueEnabled:true, cueVolume:35, proxyOnly:false, name: '', profileNames:{}, address: '', port: 45831, micDevice: '', outputDevice: '', roomOutputVolume:100, micGain: 100, streamGain: 100,
  cueMessages:true,cueJoined:true,cueEnded:true,echoCancellation: true, noiseSuppression: true, autoGainControl: true, quality: '1080p30', content: 'motion', gameSpeed:true, bitrate: 0,localScreenPreview:'auto' };
defaults.chatFileLimit=0;
let settings = { ...defaults };
try {
  const saved = JSON.parse(localStorage.getItem('craftlink.settings.v1') || '{}');
  for (const key of Object.keys(defaults)) if (typeof saved[key] === typeof defaults[key]) settings[key] = saved[key];
  for(const key of ['cueMessages','cueJoined','cueEnded'])if(typeof saved[key]!=='boolean')settings[key]=settings.cueEnabled;
} catch { /* Storage is optional, never required for a call. */ }
for(const k of ['jabberFavorites','jabberRecent'])if(!settings[k]||Array.isArray(settings[k]))settings[k]={};
if (!settings.profileNames || Array.isArray(settings.profileNames)) settings.profileNames={};
if (!['720p30','720p60','1080p30','1080p60','1440p30','1440p60'].includes(settings.quality)) settings.quality = defaults.quality;
if (![0,720,1080,1440].includes(settings.viewHeight)) settings.viewHeight=0;
settings.bitrate = bitrateChoice(settings.bitrate);
settings.localScreenPreview=localPreviewMode(settings.localScreenPreview);
settings.micGain = Math.min(volumeLimit('voice'), Math.max(0, settings.micGain));
settings.roomOutputVolume = Math.max(0,Math.min(100,settings.roomOutputVolume));

settings.streamGain = Math.min(200, Math.max(0, settings.streamGain));

const state = {
  environment: null, session: null, media: null, peers: [], mode: 'host', starting: false,
  ready: false, queuedEvents: [], micMuted: true, deafened: false, sharing: false, shareTitle: '', captureKind:'screen', videoPair:'', windowHidden:false,windowFocused:document.hasFocus(),
  sourceListRequest:0, sourceChoice:null, captureAbort:null, protectedSound:null, withSound:false, audioLost:false, screenStream: null, pendingScreenStream: null, sourceType: 'screen', sources: [], selectedPeerId: null, screenViewerId:null,pendingHostWatch:null,
  connectionStates: new Map(), stats: new Map(), captureBusy: false, captureWaiting:false, micBusy: false,
  roomEpoch: 0, captureEpoch: 0, pendingGuestShare:null,errorTimes: new Map(),routeTimeline:null,routeRevision:0,
};
let eventQueue = Promise.resolve();
function enqueueEvent(event) {
  const epoch = state.roomEpoch;
  eventQueue = eventQueue.then(() => {
    if (epoch === state.roomEpoch) return handleEvent(event);
  }).catch(errorToast);
  return eventQueue;
}
const mixer = new AudioMixer({ onError: errorToast });
const streamSound=new ScreenAudioRecovery({mixer,changed:renderSoundRecovery});
mixer.setRoomVolume(settings.roomOutputVolume);
const micProfile = () => direct?.active() ? 'link/' + direct.raw().me.id :
  internet?.account.id && internet.account.status !== 'signed-out' ? 'jabber/' + internet.account.id : null;
const roomMic = new RoomMicrophoneChoice(localStorage, micProfile);
let micRequest = null;
let captureOwner = null;
let pairUpdate=false;
const gamePairs=new DirectPlayPairs({
  height:track=>nativeGame(track)?.height||track?.getSettings?.().height,
  config:()=>{
    const s=state.session;
    if(!s?.direct||s.role!=='guest'||s.groupVoice||!state.media||state.controlLost)return null;
    return {iceServers:s.usePeerIce?s.iceServers||[]:[],iceTransportPolicy:s.relayOnly?'relay':'all'};
  },
  command:event=>api.play(event),
  changed:()=>{
    if(pairUpdate)return;
    pairUpdate=true;
    queueMicrotask(()=>{
      pairUpdate=false;
      if(!state.session)return;
      const media=state.media,track=state.screenStream?.getVideoTracks()[0];
      const resized=nativeGame(track)?.shared(gamePairs.sending(track));
      if(resized&&media)void resized.then(()=>{
        if(media===state.media&&track===state.screenStream?.getVideoTracks()[0])
          for(const ep of media.endpoints.values())void media.applyEncoding(ep);
      }).catch(()=>{});
      renderStage();together.refresh();
    });
  }
});
const tabs=roomTabs({$,chat:()=>together.chat(),play:()=>together.show(),stream:openStudio});
const gameView=playView({$,state,t:(ru,en)=>document.documentElement.lang==='en'?en:ru});
const together=playPanel({$,tabs,state,api,toast,sidebar:open=>setSidebar(open??chatPreference),
  directTrack:(peer,channel)=>firstFrameShown&&framePeer===peer&&gamePairs.ready(peer)&&
  (!channel||gamePairs.receivingOn(peer,channel))?gamePairs.track(peer):null,choose:()=>openSources(state.windowHelp?'assist':'game').catch(errorToast),
  view:selectStage,visible:roomViewing,invite:()=>workspace.invite(),delegationChanged,preserveDirectWatch,
  gameView:(peer,acceptedOffer)=>{state.media?.gameView(peer,acceptedOffer);if(state.session)renderStage();}});
function endPlaySource(park=false){
  const token=state.playToken;
  state.pendingGuestShare=null;
  state.playToken=null;state.windowHelp=false;
  gamePairs.source(null);
  if(token)void api.play({op:park?'park':'end',token}).catch(()=>{});
}
function watchScope(){
  return {session:state.session,owner:direct.raw()?.me?.id,epoch:state.roomEpoch};
}
function preserveDirectWatch(direct){
  if(state.pendingHostWatch||!state.screenViewerId||!state.media||!direct)return;
  const peer=state.peers.find(p=>p.id===state.screenViewerId);
  state.pendingHostWatch=rememberDirectWatch({...watchScope(),direct,peer,selected:state.screenViewerId,
    source:state.media.confirmedGuestSource(peer),visible:roomViewing()});
  if(state.pendingHostWatch){
    if(state.selectedPeerId===state.screenViewerId)state.selectedPeerId=null;
    state.screenViewerId=null;
  }
}
function preserveDelegatedWatch(delegation){
  if(state.pendingHostWatch||!state.screenViewerId||!state.media||!delegation||delegation.host)return;
  const peer=state.peers.find(p=>p.id===state.screenViewerId);
  state.pendingHostWatch=rememberDelegatedWatch({...watchScope(),delegation,peer,selected:state.screenViewerId,
    source:state.media.confirmedGuestSource(peer),visible:roomViewing()});
  if(state.pendingHostWatch){
    if(state.selectedPeerId===state.screenViewerId)state.selectedPeerId=null;
    state.screenViewerId=null;
  }
}
function guestShareContext(){
  return {...watchScope(),delegation:together.delegation(),sharing:state.sharing,kind:state.captureKind,
    token:state.playToken,track:state.screenStream?.getVideoTracks()[0]};
}
function delegationChanged(previous,next){
  if(previous&&next?.id===previous.id&&next.peer!==previous.peer)preserveDelegatedWatch(previous);
  if(state.pendingHostWatch?.saved.delegation)renderStage();
  const pending=state.pendingGuestShare;
  if(!pending)return;
  if(!next?.host||next.id!==pending.saved.delegation){void stopCapture().catch(errorToast);return;}
  if(next.waiting)pending.waited=true;
  else resumeGuestShare();
}
function resumeGuestShare(){
  const pending=state.pendingGuestShare,media=state.media;
  if(!pending||pending.busy||!pending.prepared||state.controlLost||!media)return;
  const status=()=>guestShareStatus(pending.saved,guestShareContext());
  const initial=status();
  if(initial==='stop'){void stopCapture().catch(errorToast);return;}
  // Signaling, game authority and room permissions arrive independently.
  // Never wait for the control channel on the room signaling queue.
  if(!pending.waited||initial!=='ready'||!media.rightsKnown)return;
  if(!media.allowed(media.selfSlot,'screen')){void stopCapture().catch(errorToast);return;}
  pending.busy=true;
  const current=()=>state.pendingGuestShare===pending&&media===state.media&&!state.controlLost;
  const approved=()=>current()&&status()==='ready'&&media.allowed(media.selfSlot,'screen');
  const track=pending.saved.track,sound=state.protectedSound?.track;
  void media.setLocalVisual(track,sound?.readyState==='live'?sound:null,'screen',approved).then(async attached=>{
    if(!current())return;
    if(status()==='wait'){
      // Another control interruption crossed replaceTrack. Remove anything
      // partially attached, but leave the selected local window alone.
      await media.setLocalVisual(null,null,'screen',current);
      if(current()){pending.busy=false;resumeGuestShare();}
      return;
    }
    if(!attached||!approved())return stopCapture();
    state.pendingGuestShare=null;
    gamePairs.source(track,activeShareQuality());
    await sendPresence();
  }).catch(error=>{
    if(current())void stopCapture().catch(errorToast);
    errorToast(error);
  });
}
async function libraryTogether(){
  workspace.navigate('room');
  if(state.session?.direct&&!state.session.groupVoice)return together.show();
  if(state.session||state.starting||!direct.active()){
    toast(tr('Создайте свою комнату с профилем LINK, чтобы пригласить друзей в игру.'));return;
  }
  if(!await confirmAction(tr('Играть вместе'),tr('Создать комнату LINK? Игра останется на вашем ПК. Вы сами выберете окно для показа и кому дать ход.'),tr('Создать комнату')))return;
  state.playAfterRoom=true;
  try{await api.direct({op:'host'});}catch(e){state.playAfterRoom=false;errorToast(e);}
}
const cameraPreview=cameraCapture({api,current:()=>!!state.session && !!state.media?.allowed(state.media.selfSlot,'screen') &&
  !state.controlLost && $('sourceDialog').open && state.sourceType==='camera',changed:renderCameraPreview});
const callPip=callPictureInPicture({stage:$('streamStage'),swap:id=>selectStage(id)});

function drawMicPreference() {
  const value = roomMic.read(), signedIn = !!micProfile();
  $('joinWithMic').disabled = !signedIn;
  $('joinWithMic').checked = !!value;
  $('joinWithMicHint').textContent = tr(!signedIn ? 'Войдите в профиль, чтобы запоминать микрофон на этом ПК.' :
    value === 'on' ? 'Следующий вход — с микрофоном. В комнате с управлением голосом включите его сами, когда вам дадут слово.' :
    value === 'muted' ? 'Следующий вход — с выключенным микрофоном. Включите его в звонке, чтобы запомнить этот выбор.' :
    'При включении вы войдёте в следующую комнату с микрофоном. Затем LINK запомнит ваш выбор в звонке.');
}
function saveMicPreference(value) {
  try {
    roomMic.write(value);
    // Chromium batches localStorage commits. A local mute must also survive a crashed process.
    api.flushLocalPreferences?.().catch(errorToast);
  } catch { errorToast(tr('Не удалось сохранить настройку микрофона на этом ПК.')); }
  drawMicPreference();
}
function startSavedMic() {
  if (state.ready && !state.controlLost && state.media && roomMic.take(state.media))
    enableMicrophone(false, true).catch(errorToast);
}
let ownVoiceLevel=0;
const mic = new Microphone({
  onLevel: (level, measurement) => {
    ownVoiceLevel=level;
    if (micCheck?.tap && micCheck.recorder?.state === 'recording') updateTestLevel(micCheck, measurement);
    $('micLevel').style.width = `${Math.round(level * 100)}%`;
    $('micLevel').parentElement?.setAttribute('aria-valuenow', String(Math.round(level * 100) / 100));
  },
  onEnded: () => {
    if (micCheck?.tap) stopMicCheck(tr('Микрофон отключился. Выберите другое устройство.'));
    state.micMuted = true;
    mic.setMuted(true);
    renderControls();
    sendPresence();
    errorToast(tr('Микрофон отключился. Выберите устройство и включите его снова.'));
  },
});
const mix=participantMix({state,mixer,snapshot:()=>direct?.active()?direct.raw():null,save:opts=>api.direct(opts),changed:refreshPeerMix,onError:errorToast});
const helpBoard=bindHelpBoard({$,state,api,toast});
const desktopHelp=bindDesktopHelp({$,state,api,together,stopCapture,openSources,errorToast});
const soundMenu=participantSoundMenu({helpBoard,desktopHelp,state,mixer,mix,createRow:createMixerRow,createOwnRow:createOwnMixerRow,onError:errorToast,toggleMic:()=>$('micBtn').click(),
  micDisabled:()=>$('micBtn').disabled,canViewPerson:()=>direct?.active(),openPerson:peer=>{
    const session=state.session,data=direct.raw();
    const person=(session?.direct||session?.groupVoice)&&data.mixRoom&&data.mixRoom===session.mixRoom?data.roomContacts?.[peer.id]:undefined;
    const introduced=session?.direct&&data.mixRoom===session.mixRoom?data.roomPeople?.[peer.id]:null;
    const card=introduced&&(!person||introduced.id===person)?introduced:{id:person||undefined,name:peer.name};
    direct.participant(card,()=>state.session===session&&state.peers.some(p=>p.id===peer.id));
  }});
const portraits=roomPortraits({grid:$('voiceGrid'),speakers:$('streamSpeakers'),state,direct:()=>direct,mixer,mix,soundMenu,
  watch:selectStage,
  ownLevel:()=>{
  const input=mic.stream?.getAudioTracks()[0];
  return input?.readyState==='live' && !input.muted && input.enabled && mic.outputTrack?.readyState==='live' && mic.outputTrack.enabled && mic.context?.state==='running'?ownVoiceLevel:0;
}});
const stagePlayback=playbackProbe();

function stagePresentation(measure=false){
  const participant=state.peers.find(p=>p.id===state.selectedPeerId&&p.sharing),player=$('remoteVideo');
  const track=screenTrack(participant);
  const visible=!!participant&&firstFrameShown&&frameTrack===track&&framePeer===participant.id&&roomViewing()&&!player.hidden&&(!document.fullscreenElement||document.fullscreenElement.contains(player));
  return stagePlayback[measure?'sample':'snapshot'](player,track,participant?.slot,visible);
}

// Separate game video has a different PC from the room's voice and system
// audio. While switching tracks, a missing measurement must stay missing.
function gameReception(){
  const peer=state.selectedPeerId;
  if(!peer||state.session?.role!=='guest'||peer===state.session.hostId)return undefined;
  const direct=framePeer===peer&&$('remoteVideo').dataset.playDirect==='true';
  if(!gamePairs.ready(peer))return direct?null:undefined;
  return direct&&frameTrack===gamePairs.track(peer)?gamePairs.stats(peer):null;
}

function showMicProcessing(input) {
  const actual = input?.getSettings();
  const labels = {echoCancellation: tr('Подавление эха'), noiseSuppression: tr('Подавление шума'), autoGainControl: tr('Автоматическое усиление')};
  const mismatches = Object.keys(labels).filter(key => actual && typeof actual[key] === 'boolean' && actual[key] !== settings[key]);
  const notice = $('micProcessingNotice');
  notice.hidden = !mismatches.length;
  notice.textContent = mismatches.length ? tr('Устройство применило другие настройки обработки') + ' · ' + mismatches.map(key => labels[key]).join(', ') : '';
}
function voiceRoomReport() {
  const input = mic.stream?.getAudioTracks()[0];
  const direct=gameReception();
  let stats=state.stats;
  if(direct!==undefined){
    const host=stats.get(state.session.hostId),slot=state.peers.find(p=>p.id===state.selectedPeerId)?.slot;
    if(host&&Number.isInteger(slot)){
      // Old SSRCs can survive forwarding being turned off. Keep the room's
      // lifetime counters, but omit the retired video and A/V sync estimate.
      stats=new Map(stats);
      stats.set(state.session.hostId,{...host,
        video:host.video?.filter(v=>v.direction!=='in'||Number(v.mid)!==slot*3+1),
        inbound:host.inbound?.map(row=>row.slot===slot?{...row,estimatedScreenSkewMs:null}:row)||[]});
    }
  }
  const report=roomReport({...state,stats,playback:stagePresentation(),routeTimeline:state.routeTimeline?.snapshot(), micInput: input?.readyState === 'live' ? input.getSettings() : null, micGain: settings.micGain,
    outputLatency: mixer.context?.state === 'running' ? mixer.context.outputLatency : null});
  const send=gamePairs.transmission(),v=send===undefined?direct:send;
  if(v===undefined)return report;
  const en=language==='en';
  const note=en?'Game video uses a separate connection. The route and RTT above are for the call.':
    'Видео игры идёт по отдельному соединению. Маршрут и RTT выше относятся к звонку.';
  const format=v?.width?videoFormat(v.width,v.height,v.fps):tr('Ожидание кадров…');
  const rate=Number.isFinite(v?.mbps)?v.mbps.toFixed(2)+tr(' Мбит/с'):null;
  const timing=(label,n)=>Number.isFinite(n)?label+' '+n.toFixed(1)+tr(' мс'):null;
  const fields=send===undefined?
    [en?'Receive':'Приём',timing(en?'Buffer':'Буфер',v?.bufferMs),timing(en?'Decode':'Декодирование',v?.workMs)]:
    [en?'Send to players · lowest resolution':'Отправка игрокам · минимум по разрешению',
      timing(en?'Encode':'Кодирование',v?.workMs),timing(en?'Send queue':'Очередь отправки',v?.pipeline?.sendQueueMs)];
  const path=gamePathText(v?.gamePath,en);
  return report+'\n\n'+note+'\n'+[tr('Играть вместе'),v?.codec,format,rate,...fields].filter(Boolean).join(' · ')+
    (path?'\n'+path:'');
}

let refreshIdentity;
function saveSettings() {
  try { localStorage.setItem('craftlink.settings.v1', JSON.stringify(settings)); } catch {}
}
const streamerPrivacyActive=()=>settings.streamerPrivacy===true&&(state.sharing===true||state.captureBusy===true);
let toastTimer,passiveVisible=false,privacyWasActive=false,dismissRequests=()=>{};
function toast(message, isError = false, onOpen,actionLabel='Открыть приглашение',passive=false) {
  if(passive&&streamerPrivacyActive())return;
  passiveVisible=passive;
  $('toast').textContent = String(message);
  if(onOpen){
    const button=node('button','button button-secondary',tr(actionLabel));
    button.onclick=()=>{$('toast').hidden=true;onOpen();};
    $('toast').append(' ',button);
  }
  $('toast').classList.toggle('error', isError);
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, isError || onOpen ? 9000 : 4200);
}
function passiveToast(message,onOpen,actionLabel){
  toast(message,false,onOpen,actionLabel,true);
}
function syncPrivacy(){
  const active=streamerPrivacyActive();
  if(active&&!privacyWasActive){
    dismissRequests();
    if(passiveVisible){
      clearTimeout(toastTimer);$('toast').hidden=true;$('toast').replaceChildren();passiveVisible=false;
    }
    internet?.hush();
  }
  privacyWasActive=active;
  return active;
}
function errorMessage(error) {
  const message = typeof error === 'string' ? error : error?.message || tr('Неизвестная ошибка');
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}
function errorToast(error) {
  const clean = errorMessage(error);
  const now = Date.now();
  if (now - (state.errorTimes.get(clean) || 0) < 5000) return;
  state.errorTimes.set(clean, now);
  if (state.errorTimes.size > 100) state.errorTimes.delete(state.errorTimes.keys().next().value);
  toast(clean, true);
}
function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
function showDialog(id) { const d = $(id); if (!d.open) d.showModal(); }
function closeDialog(id) { $(id).close(); }
function confirmAction(title, message, confirmLabel = tr('Продолжить'), destructive=false, option, signal) {
  return new Promise(resolve => {
    if(signal?.aborted){resolve(false);return;}
    const dialog = node('dialog', 'modal');
    const heading = node('h2', '', title);
    heading.id = 'confirmActionTitle';
    dialog.setAttribute('aria-labelledby', heading.id);
    const text = node('p', 'modal-description', message);
    text.id = 'confirmActionDetail';
    dialog.setAttribute('aria-describedby',text.id);
    const actions = node('div', 'modal-actions');
    const cancel = node('button', 'button button-secondary', tr('Отмена'));
    const confirm = node('button', destructive ? 'button button-danger' : 'button button-primary', confirmLabel);
    cancel.id = 'confirmNoBtn'; confirm.id = 'confirmYesBtn';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort',cancelReview);
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(result);
    };
    const cancelReview = () => finish(false);
    signal?.addEventListener('abort',cancelReview,{once:true});
    cancel.addEventListener('click', () => finish(false));
    confirm.addEventListener('click', () => finish(true));
    dialog.addEventListener('cancel', () => finish(false));
    dialog.addEventListener('close', () => finish(false));
    actions.append(cancel, confirm); dialog.append(heading, text);
    if(option)dialog.append(option);
    dialog.append(actions);
    document.body.append(dialog); dialog.showModal(); cancel.focus();
  });
}
function action(id, callback) {
  $(id).addEventListener('click', () => { Promise.resolve().then(callback).catch(errorToast); });
}
function quality(preset=settings.quality,content=settings.content) {
  return streamProfile(preset,content,settings.bitrate);
}
function captureConstraints({width,height,fps}) {
  return {width:{ideal:width,max:width},height:{ideal:height,max:height},frameRate:{ideal:fps,max:fps}};
}
function self() { return state.peers.find(p => p.id === state.session?.selfId); }

function openRoomDialog(mode, invite) {
  if (state.session || state.starting) return;
  const opening = !$('roomDialog').open;
  state.mode = mode;
  $('hostFields').hidden = mode !== 'host';
  $('joinFields').hidden = mode !== 'guest';
  $('createModeBtn').classList.toggle('active', mode === 'host');
  $('joinModeBtn').classList.toggle('active', mode === 'guest');
  $('roomSubmitBtn').textContent = mode === 'host' ? tr('Создать комнату') : tr('Присоединиться');
  $('roomError').hidden = true;
  if (opening) {
    $('nameInput').value = direct?.name() || internet?.name() || settings.name;
    $('addressInput').value = settings.address;
    $('portInput').value = String(settings.port);
  }
  $('nameInput').readOnly = internet?.account.status === 'online';
  if(invite)$('inviteInput').value=invite;
  showDialog('roomDialog');
  if(invite && $('nameInput').value)return connectRoom();
  ($('nameInput').value ? mode === 'host' ? $('addressInput') : $('inviteInput') : $('nameInput')).focus();
}

const composer=chatComposer({$,room:()=>state.media?.files,onError:errorToast,micDevice:()=>settings.micDevice});
const roomChat=createChatView({
  log:$('chatMessages'),scroll:$('chatMessages').parentElement,empty:$('emptyChat'),
  form:$('chatForm'),input:$('chatInput'),send:$('sendChatBtn'),maxLength:4000,dayDividers:true,onError:errorToast,
  quoteText:true,searchOptions:{local:true,conversation:$('roomSidebar'),before:$('chatStatus'),
    scope:()=>state.session&&!$('roomSidebar').hidden&&!$('roomChat').hidden&&!$('roomPage').hidden?{id:state.roomEpoch,name:tr('Чат комнаты')}:null},
  tools:{$,prefix:'chat',record:kind=>composer.record(kind),
    draft:{area:$('roomSidebar'),
      scope:()=>state.media?.files?.scope && !$('roomPage').hidden && !$('roomSidebar').hidden&&!$('roomChat').hidden ?
        {type:'room',scope:state.media.files.scope,key:state.media.files.scope}:null,
      async publish(target,file,caption,draftId){
        const shelf=state.media.files;
        const meta=await api.offerSelectedFile({...target,extendedFiles:shelf.canOfferExtended()},file,caption,draftId);
        if(shelf!==state.media?.files)return false;
        shelf.publish(meta);return true;
      }
    }
  },
  onSend:text=>{
    if(!state.session||state.controlLost)return false;
    return state.session.internet?state.media.sendChat(text):api.sendChat({text});
  }
});
let chatPreference=null, compactRoom=false;
function peerIceScope(info,epoch=state.roomEpoch){
  const owner=direct.raw()?.me?.id;
  return {owner,current:()=>epoch===state.roomEpoch && owner===direct.raw()?.me?.id &&
    !direct.raw()?.paused && (!state.session || state.session===info)};
}
async function prepareMedia(info){
    const timeline=state.routeTimeline;
    const iceScope=peerIceScope(info);
    const [scope,graphics]=await Promise.all([
      api.files({op:'open',label:info.peers.find(p=>p.slot===0)?.name||'LINK'}),
      Promise.resolve().then(()=>api.graphicsStatus?.()).catch(()=>null)
    ]);
    const shelf=new RoomFiles(info,opts=>api.files({...opts,scope}),()=>{if(state.media?.files===shelf){for(const p of state.peers)shelf.names.set(p.id,p.name);shelf.render($('shelfItems'));shelf.render($('chatMessages'),roomChat);}},errorToast);
    shelf.preferFiles=settings.preferFiles;shelf.scope=scope;shelf.view=(id,v)=>composer.view(shelf,id,v);
    if(api.waitRoomFile){
      shelf.fileLimit=()=>settings.chatFileLimit;
      shelf.waitBudget=bytes=>api.waitRoomFile(bytes);
    }
    const media=state.media = new RoomMedia({
      screenSubscriptions:true,
      playTurn:(peer,channel)=>state.media===media&&state.session===info?together.playing(peer,channel):null,
      playEvent:api.play?event=>state.media===media&&state.session===info&&together.wire(event):null,
      playChanged:()=>{if(state.media===media&&state.session===info)together.refresh();},
      codecOptimization:graphics?.applied!==false,
      screenOutputDelay:id=>mixer.screenOutputDelay(id),
      onRouteEvent:event=>{if(state.routeTimeline===timeline&&state.session===info)timeline?.add(event);},
      videoSourceChanged:event=>{
        if(state.media!==media||state.session!==info)return;
        renderStage(event);renderParticipants();
      },
      files:shelf,rightsChanged:()=>{
        if(state.media!==media)return;
        if(!media.allowed(media.selfSlot,'screen'))cameraPreview.stop();
        if(!media.isHost&&media.moderated){
          roomMic.pending=null;
          if((!media.allowedVoice || micRequest?.remembered) && (micRequest || mic.outputTrack)){
            revokeRoomMic();
          }
          if(state.sharing||state.captureBusy){state.captureEpoch++;stopCapture().catch(errorToast);}
        }
        resumeGuestShare();startSavedMic();renderControls();renderParticipants();
      },
      refreshIce:info.internet?()=>internet.networkServices():info.direct||info.groupVoice?()=>internet.peerServices(true,iceScope):null,signalingReady:()=>!info.internet || internet.account.status==='online',
      directCheckPolicy:()=>internet.directCheckPolicy(iceScope),
      requestLinkRelay:info.direct && !info.groupVoice && !info.relayOnly?async({peerId,reason})=>{
        if(!iceScope.current() || settings.proxyOnly)return [];
        const servers=await api.direct({op:'media-relay-ice',owner:iceScope.owner,peerId,reason});
        return iceScope.current() && !settings.proxyOnly?servers:[];
      }:null,
      session: info, sendSignal: data => info.internet ? internet.room.signal(data) : api.sendSignal(data), onChat:appendChat, onTrack: receivedTrack,
      onPlayView:(id,packet)=>{if(media===state.media)gameView.receive(id,packet);},
      onControl:(peerId,packet)=>internet?.room.fromChannel(peerId,packet),
      onState: event => { state.connectionStates.set(event.peerId, event.state); renderConnection(); renderParticipants(); },
      onError: errorToast,
      onStats: stats => {
        if(state.media!==media)return;
        streamSound.observe(media,stats);
        if(state.playToken){gamePairs.refreshSize();void gamePairs.measureSenders();}state.stats.set(stats.peerId, stats); renderStatistics(); if(state.session?.internet || state.session?.direct)renderConnection(); },
    });
    if(media.isHost&&!info.groupVoice&&$('nextCommentary').checked)media.moderated=true;
    $('nextCommentary').checked=false;shelf.render($('shelfItems'));
    if(info.internet){
      media.chatChanged=renderAvailability;
      media.backupReady=id=>internet.account.status==='online' && internet.room.text?.ready(id);
      media.backupWrite=(id,msg)=>internet.room.text.write(id,msg);
      internet.room.onText=(id,msg)=>{if(state.media===media)media.deliverChat(media.isHost?id:msg.from,msg.text,media.isHost).catch(errorToast);};
    }
    media.setViewHeight(settings.viewHeight);
    await media.updatePeers(info.peers);
    if(state.media===media)await media.setQuality(activeShareQuality());
}

async function openGroupVoice(group,channel) {
  if(state.starting)return;
  const prior=state.session;
  if(prior?.groupVoice?.group===group && prior.groupVoice.channel===channel){workspace.navigate('room');return;}
  if(prior){
    const detail=prior.role==='host'&&!prior.groupVoice?'Ваша текущая комната закроется для участников.':'Вы покинете текущий звонок.';
    if(!await confirmAction(tr('Перейти в другую комнату?'),tr(detail),tr('Перейти'))||state.session!==prior)return;
    const key=await api.direct({op:'group-voice-switch',group,channel});
    await disconnectRoom(false,true);
    await connectRoom({groupVoice:{group,channel,key}});return;
  }
  await connectRoom({groupVoice:{group,channel}});
}

async function connectRoom(friend) {
  if (state.starting || state.session) return;
  const name = $('nameInput').value.trim();
  if (!friend && !name) { $('nameInput').focus(); throw new Error(tr('Введите своё имя.')); }
  if (!friend && state.mode === 'host' && !$('addressInput').value.trim()) { $('addressInput').focus(); throw new Error(tr('Укажите доступный IP-адрес создателя комнаты.')); }
  if (!friend && state.mode === 'guest' && !$('inviteInput').value.trim()) { $('inviteInput').focus(); throw new Error(tr('Вставьте приглашение от создателя комнаты.')); }
  if (!friend && state.mode === 'host' && (!$('portInput').value || !$('portInput').validity.valid)) {
    $('portInput').focus();
    $('roomError').textContent = tr('Введите целый TCP-порт от 1024 до 65535.');
    $('roomError').hidden = false;
    return;
  }
  const submittedInvite = !friend && state.mode === 'guest' ? $('inviteInput').value : '';
  state.starting = true;
  roomMic.begin();
  state.ready = false;
  state.queuedEvents.length = 0;
  const epoch=++state.roomEpoch;
  $('roomSubmitBtn').disabled = true;
  for (const id of ['closeRoomDialog','createModeBtn','joinModeBtn','nameInput','addressInput','portInput','inviteInput']) $(id).disabled = true;
  $('roomError').hidden = true;
  $('roomSubmitBtn').textContent = tr('Подключение…');
  try {
    await mixer.start();
    const info = friend?.direct || (friend?.groupVoice ? await api.direct({op:'group-voice-join',...friend.groupVoice}) :
      friend?.switched ? await api.direct({op:'join-switched',key:friend.switched}) :
      friend?.directJoin ? await api.direct({op:'join',id:friend.directJoin}) : null) || (friend?.online ? await internet.prepare() : state.mode === 'host'
      ? await api.hostRoom({ name, address: $('addressInput').value.trim(), port: Number($('portInput').value) })
      : await api.joinRoom({ name, invite: $('inviteInput').value.trim() }));
    if(epoch!==state.roomEpoch)return;
    if(info.direct||info.groupVoice){
      const iceScope=peerIceScope(info,epoch);
      info.iceServers=await internet.peerServices(info.usePeerIce,iceScope);
      if(!iceScope.current())return;
    }
    if(epoch!==state.roomEpoch)return;
    state.session = info;
    state.routeTimeline=new NetworkJournal();state.routeTimeline.add({phase:'room-start'});
    state.routeRevision=direct.raw()?.routeEventRevision||0;
    if (!friend && internet?.account.status !== 'online') settings.name = name;
    if (!friend && info.role === 'host') { settings.address = $('addressInput').value.trim(); settings.port = Number($('portInput').value); }
    saveSettings();
    state.peers = info.peers;
    if(info.direct)await direct.sync();
    mix.sync();
    state.micMuted = true;
    state.deafened = false;
    mixer.setDeafened(false);
    if (settings.outputDevice) {
      try { await mixer.setOutput(settings.outputDevice); }
      catch {
        await mixer.setOutput('');
        settings.outputDevice = '';
        saveSettings();
        errorToast(tr('Выбранный аудиовыход недоступен. Используется устройство по умолчанию.'));
      }
    }
    roomChat.reset();
    setSidebar(null);
    await prepareMedia(info);
    state.ready = true;
    $('inviteInput').value = '';
    closeDialog('roomDialog');
    renderAll();
    for (const event of state.queuedEvents.splice(0)) enqueueEvent(event);
    await eventQueue;
    if(state.playAfterRoom&&state.session===info&&info.direct&&info.role==='host'){
      state.playAfterRoom=false;together.show();
    }
    startSavedMic();
    if (!friend && state.session?.role === 'host') {
      $('inviteOutput').value = info.invite;
      showDialog('inviteDialog');
    } else if (state.session && !friend?.online) toast(tr('Вы в комнате.'));
  } catch (error) {
    await disconnectRoom(false);
    if (friend) throw error;
    $('inviteInput').value = submittedInvite;
    $('roomError').textContent = errorMessage(error);
    $('roomError').hidden = false;
    if (!$('roomDialog').open) showDialog('roomDialog');
  } finally {
    state.starting = false; internet?.render();
    $('roomSubmitBtn').disabled = false;
    for (const id of ['closeRoomDialog','createModeBtn','joinModeBtn','nameInput','addressInput','portInput','inviteInput']) $(id).disabled = false;
    $('roomSubmitBtn').textContent = state.mode === 'host' ? tr('Создать комнату') : tr('Присоединиться');
  }
}

async function handleEvent(event) {
  if (!state.ready) { if (state.starting) state.queuedEvents.push(event); return; }
  if (!state.session) return;
  if (event.type === 'tray-stop-sharing') { if(state.sharing) await stopCapture(true); return; }
  if (event.type === 'tray-leave') { if(!document.getElementById('confirmActionTitle')) $('leaveBtn').click(); return; }
  if (event.type === 'roster') {
    const before = state.peers;
    if(state.screenViewerId&&!event.peers.some(p=>p.id===state.screenViewerId)){
      if(state.session.role==='host')preserveDelegatedWatch(together.delegation());
      else preserveDirectWatch(together.directWatch());
    }
    state.peers = event.peers;
    if(state.session.direct && state.session.role==='host'){
      const session=state.session,epoch=state.roomEpoch;
      session.usePeerIce=event.peers.some(peer=>peer.usePeerIce===true);
      session.iceServers=await internet.peerServices(session.usePeerIce,peerIceScope(session,epoch));
      if(epoch!==state.roomEpoch || state.session!==session)return;
    }
    mix.sync();
    if(state.session.internet && state.session.role==='host' && event.peers.length>before.length){ internet.play('joined');closeDialog('internetDialog');internet.hub.joined(); }
    for (const participant of before) {
      if (!state.peers.some(p => p.id === participant.id)) {
        mixer.removeParticipant(participant.id);
        state.connectionStates.delete(participant.id);
        state.stats.delete(participant.id);
        passiveToast(`${participant.name}${tr(" вышел из комнаты")}`);
      }
    }
    await state.media.updatePeers(state.peers);
    await syncRemoteAudio();
    renderAll();
  } else if(event.type==='network-reconnecting'){
    const session=state.session;
    if(!state.controlLost){
      state.routeTimeline?.add({phase:'control-lost',reason:event.timedOut===true?'timeout':'outage'});
      const peer=state.peers.find(p=>p.id===state.screenViewerId);
      // Another interruption while waiting for the roster must neither
      // renew the deadline nor carry a prior connection's source proof.
      const saved=rememberHostWatch({session:state.session,owner:direct.raw()?.me?.id,epoch:state.roomEpoch,
        peer,selected:state.screenViewerId,source:peer&&state.media?.videoSource(peer.slot),visible:roomViewing()})??state.pendingHostWatch?.saved;
      state.pendingHostWatch=saved&&!saved.direct?{saved,rejoinedSession:null}:null;
      state.controlLost=true;
      if(state.playToken){
        const context=guestShareContext();
        const prior=state.pendingGuestShare?.saved??rememberGuestShare(context);
        if(guestShareStatus(prior,context)!=='stop'){
          state.pendingGuestShare={saved:prior,waited:context.delegation.waiting===true};
        }else void stopCapture().catch(errorToast);
      }else endPlaySource();
      gamePairs.close();
      if(session.direct&&session.role==='guest'&&!session.groupVoice&&!session.internet)together.interrupt();
      else together.reset();
      roomMic.reconnect(!state.micMuted);
      if(micCheck?.tap)stopMicCheck();
      releaseRoomMic().catch(errorToast);
    }
    state.lastCallRecovery={lost:Date.now(),timedOut:event.timedOut===true};
    cameraPreview.stop();
    if(state.captureKind==='camera'&&(state.sharing||state.captureBusy))await stopCapture();
    if(state.session!==session)return;
    streamSound.select(null);soundNotice();
    state.media?.close();state.media=null;state.stats.clear();state.connectionStates.clear();
    for (const participant of state.peers) {
      mixer.detach(participant.id,'voice');
      mixer.detach(participant.id,'system');
    }
    renderStage();renderControls();renderConnection();
  } else if(event.type==='network-rejoined' && state.controlLost){
    if(state.lastCallRecovery)state.lastCallRecovery.restored=Date.now();
    const info=event.info;
    const elected=info.groupVoice && info.mixRoom!==state.session.mixRoom;
    for(const p of state.peers){
      if(elected||!info.peers.some(next=>next.id===p.id))mixer.removeParticipant(p.id);
    }
    if(state.session?.direct){
      const previous=state.session;
      // The pinned guest transport normally supplies only a room roster.
      // Never overwrite an explicit identity change with the old identity.
      for(const field of ['direct','mixRoom','hostPerson','hostDevice','conversation','usePeerIce'])
        if(info[field]===undefined)info[field]=previous[field];
    }
    const previousSession=state.session,epoch=state.roomEpoch;
    if(info.direct||info.groupVoice)info.iceServers=await internet.peerServices(info.usePeerIce,peerIceScope(previousSession,epoch));
    if(epoch!==state.roomEpoch || state.session!==previousSession)return;
    state.routeTimeline?.add({phase:'control-restored'});
    state.controlLost=false;state.session=info;state.peers=info.peers;
    if(state.pendingHostWatch)state.pendingHostWatch.rejoinedSession=info;
    soundMenu.prune(new Set());
    await prepareMedia(info);
    const media=state.media;
    if(state.session!==info || !media)return;
    if(state.pendingGuestShare){
      state.pendingGuestShare.prepared=true;
      resumeGuestShare();
    }else for(const [role,track] of [['screen',state.screenStream?.getVideoTracks()[0]],['system',state.protectedSound?.track]]){
      if(track?.readyState==='live')await media.setLocalTrack(role,track);
    }
    if(state.session===info){await sendPresence();startSavedMic();renderAll();}
  } else if(event.type==='network-route-changed'){
    if(event.reason==='wakeup')state.routeTimeline?.add({phase:'system-resume'});
    if(event.reason==='route-table')state.routeTimeline?.add({phase:'route-table'});
    if((event.reason!=='wakeup'&&event.reason!=='route-table')||event.added||event.removed||event.changed)
      state.routeTimeline?.add({phase:'interfaces',added:event.added,removed:event.removed,changed:event.changed});
    if(state.session.internet)internet.account.probe();
    gamePairs.checkRoute();
    for(const ep of state.media?.endpoints.values() || [])state.media.checkRoute(ep);
  } else if (event.type === 'internet-restart') {
    const ep=state.media?.endpoints.get(event.peerId);
    if(ep)state.media.checkRoute(ep);
  } else if (event.type === 'signal') {
    await state.media.acceptSignal(event.from, event.data);
  } else if (event.type === 'chat') {
    appendChat(event);
  } else if (event.type === 'closed') {
    await disconnectRoom(false);
    toast(event.reason || tr('Комната закрыта создателем.'), !event.notice);
  } else if (event.type === 'error') errorToast(event.message);
}

async function disconnectRoom(notify = true, nativeAlreadyClosed = false) {
  state.playAfterRoom=false;endPlaySource();gamePairs.close();together.reset();
  composer.clearFor('room');
  if(micCheck)stopMicCheck();
  internet?.hub.reset();
  if (state.session?.internet || internet?.room.room) { internet.hush(); internet.room.leave(); if(notify)internet.play('ended'); }
  state.ready = false;
  roomMic.pending = null;
  state.controlLost=false;
  state.pendingHostWatch=null;
  state.roomEpoch++;
  state.captureEpoch++;
  cameraPreview.stop();
  releaseCaptureSound();
  state.captureBusy = false;state.captureWaiting=false;
  stopVisual(state.pendingScreenStream);
  state.pendingScreenStream = null;
  state.sources = [];
  $('sourcesGrid').replaceChildren();
  state.media?.close();
  gameView.reset();state.media = null;
  roomChat.validateTools();
  stopVisual(state.screenStream);
  state.screenStream = null; api.libraryStream?.(false).catch(()=>{});
  state.sharing = false;
  state.shareTitle = '';
  state.micMuted = true;
  state.deafened = false;
  if(state.session)state.routeTimeline?.add({phase:'room-end'});
  state.session = null;
  state.peers = [];
  portraits.sync();
  state.selectedPeerId = null;state.screenViewerId=null;
  closeStudio();
  state.connectionStates.clear();
  state.stats.clear();
  state.queuedEvents.length = 0;
  showMicProcessing(null);
  streamSound.select(null);soundNotice();
  await Promise.all([releaseRoomMic(), mixer.close(), nativeAlreadyClosed ? undefined : api.leaveRoom().catch(() => {})]);
  $('inviteOutput').value = '';
  $('inviteInput').value = '';
  $('chatInput').value = '';
  roomChat.reset();
  setSidebar(null);
  for (const id of ['inviteDialog', 'sourceDialog']) if ($(id).open) closeDialog(id);
  renderAll();
  if (notify) toast(tr('Вы вышли. Захват экрана и микрофона остановлен.'));
}

async function sendPresence() {
  if (!state.session) return;
  const sharing=state.sharing&&!state.pendingGuestShare;
  const presence = { micMuted: state.micMuted, sharing, shareTitle: sharing?state.shareTitle:'' };
  const me = self();
  if (me) Object.assign(me, presence);
  renderParticipants();
  renderStage();
  try { if(state.session.internet) internet.room.presence(presence); else await api.setPresence(presence); } catch (e) { if (state.session) errorToast(e); }
}

function micBusy(value) {
  state.micBusy = value;
  for (const id of ['testMic','micDevice','echoCancellation','noiseSuppression','autoGainControl']) $(id).disabled = value;
  if (value) $('micBtn').disabled = true;
}
function releaseRoomMic() {
  micRequest = null;
  captureOwner = null;
  micBusy(false);
  state.micMuted = true;
  mic.setMuted(true);
  showMicProcessing(null);
  return mic.close();
}
function revokeRoomMic() {
  if(micCheck?.tap)stopMicCheck();
  releaseRoomMic().then(renderControls).catch(errorToast);
  state.media?.setLocalTrack('voice',null).catch(errorToast);
  sendPresence().catch(errorToast);
}
async function enableMicrophone(reconfigure = false, remembered = false) {
  const media = state.media;
  if (!state.ready || !media || state.controlLost || state.micBusy || !media.allowed(media.selfSlot,'voice')) return;
  roomMic.pending = null;
  const request = micRequest = {remembered, owner:micProfile()};
  captureOwner=request.owner;
  const current = () => micRequest === request && state.media === media && state.ready && !state.controlLost;
  micBusy(true);
  try {
    if (micCheck) stopMicCheck();
    if (!mic.outputTrack || mic.stream?.getAudioTracks()[0]?.readyState !== 'live' || reconfigure) {
      const created = await mic.open(settings);
      try {
        if (!current()) return;
        await media.setLocalTrack('voice', created.track);
      }
      finally { await created.releasePrevious(); }
      if (!current()) return;
      await populateDevices();
      if (!current()) return;
      showMicProcessing(mic.stream?.getAudioTracks()[0]);
    }
    if(!media.allowed(media.selfSlot,'voice') || remembered && (micProfile() !== request.owner || media.moderated && !media.isHost)) {
      await releaseRoomMic();
      await media.setLocalTrack('voice',null);
      renderControls();return;
    }
    if (!reconfigure) state.micMuted = remembered ? false : !state.micMuted;
    mic.setMuted(state.micMuted);
    if (!reconfigure && !remembered && roomMic.read()) saveMicPreference(state.micMuted ? 'muted' : 'on');
    await sendPresence();
  } catch (error) {
    if (!current()) return;
    // Fail closed: neither an old nor a partially replaced mic may keep sending.
    state.micMuted = true;
    mic.setMuted(true);
    await mic.close();
    if (!current()) return;
    showMicProcessing(null);
    await media.setLocalTrack('voice', null).catch(() => {});
    if (!current()) return;
    await sendPresence();
    throw error;
  } finally {
    if (micRequest === request) {
      micRequest = null;micBusy(false);renderControls();
    }
  }
}

async function receivedTrack({ slot, role, track }) {
  const participant = state.peers.find(p => p.slot === slot);
  if (!participant || participant.id === state.session?.selfId) return;
  if (role === 'screen'||role==='camera') {
    if (track) track.addEventListener('unmute', renderStage, { once: true });
    renderStage();
  } else {
    mixer.setSetting(participant.id, role, { active: role === 'voice' ? !participant.micMuted : audibleShare(participant) });
    mix.sync();
    await mixer.attach(participant.id, role, track).catch(errorToast);
    if(role==='system')renderSoundRecovery();
  }
}

async function syncRemoteAudio() {
  const epoch = state.roomEpoch;
  const media = state.media;
  for (const p of state.peers) {
    if (p.id === state.session?.selfId) continue;
    for (const role of ['voice', 'system']) {
      if (epoch !== state.roomEpoch || media !== state.media || !state.peers.some(current => current.id === p.id && current.slot === p.slot)) return;
      mixer.setSetting(p.id, role, { active: role === 'voice' ? !p.micMuted : audibleShare(p) });
      await mixer.attach(p.id, role, media?.getTrack(p.slot, role)).catch(errorToast);
    }
  }
}

function drawMixerRow(row,participant,role) {
  const setting=mixer.getSetting(participant.id,role);
  const slider=row.querySelector('input'),mute=row.querySelector('button');
  slider.value=String(setting.volume);
  slider.setAttribute('aria-valuetext',setting.volume+'%');
  row.querySelector('output').textContent=setting.volume+'%';
  mute.textContent=setting.muted?tr('Вкл.'):tr('Выкл.');
  mute.setAttribute('aria-pressed',String(setting.muted));
  mute.setAttribute('aria-label',(setting.muted?tr('Включить'):tr('Отключить'))+' '+(role==='voice'?tr('голос'):tr('звук стрима'))+' · '+participant.name);
  mute.title=mute.getAttribute('aria-label');
  mute.classList.toggle('is-muted',setting.muted);row.classList.toggle('is-muted',setting.muted);
}
function refreshPeerMix(id) {
  const peer=state.peers.find(p=>p.id===id);
  if(!peer)return;
  for(const row of document.querySelectorAll('.mixer-row[data-mix-peer]')){
    if(row.dataset.mixPeer===id)drawMixerRow(row,peer,row.dataset.role);
  }
  portraits.refreshSound(peer);
  renderPlayerVolume();
}
function createMixerRow(participant,role) {
  const row=node('div','mixer-row');
  row.dataset.mixPeer=participant.id;row.dataset.role=role;
  const label=node('label','mixer-label',role==='voice'?tr('Голос'):tr('Стрим'));
  const slider=node('input','mixer-slider');
  slider.type='range';slider.min='0';slider.max=String(volumeLimit(role));slider.step='1';
  slider.id='menu-mix'+'-'+participant.slot+'-'+role;
  slider.dataset.role=role;label.htmlFor=slider.id;
  slider.setAttribute('aria-label',participant.name+': '+(role==='voice'?tr('громкость голоса'):tr('громкость трансляции')));
  const value=node('output','mixer-value');value.htmlFor=slider.id;
  const mute=node('button','mixer-mute');
  mute.type='button';mute.dataset.mute=role;
  slider.addEventListener('input',()=>mix.set(participant.id,role,{volume:Number(slider.value)},false));
  slider.addEventListener('change',()=>mix.set(participant.id,role,{volume:Number(slider.value)},true));
  mute.addEventListener('click',()=>mix.set(participant.id,role,{muted:!mixer.getSetting(participant.id,role).muted},true));
  row.append(label,slider,value,mute);drawMixerRow(row,participant,role);
  return row;
}

function createOwnMixerRow(role){
  const key=role==='voice'?'micGain':'streamGain',label=tr(role==='voice'?'Голос':'Стрим');
  const row=node('div','mixer-row own-row'),input=node('input','mixer-slider');
  input.type='range';input.min='0';input.max=String(volumeLimit(role));input.value=settings[key];input.id='own-'+role;
  const title=node('label','mixer-label',label);title.htmlFor=input.id;
  input.setAttribute('aria-label',tr('Для друзей · ')+label);
  input.setAttribute('aria-valuetext',input.value+'%');
  const output=node('output','mixer-value',input.value+'%');output.id=input.id+'Value';output.htmlFor=input.id;
  input.addEventListener('input',()=>setSendLevel(role,input.value));
  row.append(title,input,output);return row;
}

function renderParticipants(){
  $('participantsCount').textContent=state.peers.length+' / '+(state.session?.internet?3:8);
  portraits.sync();
  portraits.screens(activeShares(),state.selectedPeerId);
}

function activeShares(){
  return state.peers.filter(p=>p.sharing&&(!state.media?.isHost||state.media.allowed(p.slot,'screen')));
}

function screenTrack(participant) {
  if (!participant) return null;
  const direct=gamePairs.track(participant.id);
  if(direct&&gamePairs.ready(participant.id))return direct;
  return participant.id === state.session?.selfId
    ? state.screenStream?.getVideoTracks()[0] || null
    : state.media?.getTrack(participant.slot, 'screen') || null;
}

let soundNoticeTimer;
function soundNotice(message){
  const notice=$('playerSoundNotice');
  clearTimeout(soundNoticeTimer);
  notice.hidden=!message;
  notice.textContent=message||'';
  if(message)soundNoticeTimer=setTimeout(()=>soundNotice(),4200);
}
function renderSoundRecovery(){
  const button=$('recoverStreamSound'),media=state.media;
  const peer=media&&state.session&&state.peers.find(p=>p.id===state.selectedPeerId&&audibleShare(p));
  const track=peer&&media.getTrack(peer.slot,'system');
  const visible=!!track&&track.readyState==='live'&&media.watchBuffer?.interactive!==peer.id&&
    !media.screenSubscriptions?.audioOnly&&media.watchBuffer?.selected===peer.id;
  const before=streamSound.selection;
  streamSound.select(visible?{media,peerId:peer.id,slot:peer.slot,track}:null);
  button.hidden=!visible||track.muted;
  if(before!==streamSound.selection||button.hidden)soundNotice();
  if(button.hidden)return;
  const busy=streamSound.busy;
  const label=tr(busy?'Восстанавливаем звук…':'Восстановить звук');
  // Keep the keyboard position while playback is rebuilt. The handler
  // checks streamSound.busy before it can start a second recovery.
  button.setAttribute('aria-disabled',String(busy));
  button.setAttribute('aria-busy',String(busy));
  button.setAttribute('aria-label',label);
  button.querySelector('span').textContent=label;
  button.title=busy?label:tr('Восстановить звук только у меня. Показ и разговор продолжатся.');
}
async function recoverStreamSound(){
  renderSoundRecovery();
  const selection=streamSound.selection;
  if(!selection||streamSound.busy)return;
  const setting=mixer.getSetting(selection.peerId,'system');
  if(setting.muted||!setting.volume||mixer.deafened||!mixer.roomVolume){
    soundNotice(tr('Звук выключен у вас. Проверьте громкость трансляции и комнаты.'));
    return;
  }
  soundNotice();
  const ok=await streamSound.restart();
  if(streamSound.selection!==selection||!streamSound.current(selection))return;
  soundNotice(ok?tr('Воспроизведение звука перезапущено.'):
    tr('Звук пока недоступен. Проверьте, включил ли ведущий звук трансляции.'));
}
function renderPlayerVolume() {
  renderSoundRecovery();
  const participant=state.peers.find(p=>p.sharing && p.id===state.selectedPeerId);
  $('playerVolumeBox').hidden=!participant || state.media?.videoSource(participant.slot)==='camera';
  $('broadcastStatus').hidden=!participant || !state.sharing || participant.id!==state.session?.selfId;
  if(!participant)return;
  const own=participant.id===state.session?.selfId;
  const setting=own?{volume:settings.streamGain,muted:false}:mixer.getSetting(participant.id,'system');
  const mute=$('playerMute');
  mute.hidden=own;
  mute.title=tr(setting.muted?'Включить звук стрима у себя':'Отключить звук стрима у себя');
  mute.setAttribute('aria-label',mute.title);
  mute.setAttribute('aria-pressed',String(setting.muted));
  $('playerVolumeLabel').textContent=own?tr('Звук для друзей'):tr('Громкость стрима');
  $('playerVolumeBox').title=$('playerVolumeLabel').textContent;
  $('playerVolume').value=String(setting.volume);
  $('playerVolume').setAttribute('aria-valuetext',setting.volume+'%');
  $('playerVolume').style.setProperty('--filled',100*setting.volume/volumeLimit('system')+'%');
  $('playerVolume').disabled=own?!state.withSound:setting.muted;
  $('playerVolumeValue').textContent=setting.muted?tr('Выкл.'):setting.volume+'%';
}

function needsView(p){
  return p?.id!==state.session?.selfId && (state.media?.visualNeedsSelection(p?.slot)??true);
}
function roomViewing(){
  return !!state.session&&!state.controlLost&&!$('roomPage').hidden&&!document.hidden&&!state.windowHidden;
}
function showVisualSink(participant,viewing=roomViewing()){
  return !!participant&&visualSinkAllowed({visible:viewing,own:participant.id===state.session?.selfId,
    source:state.captureKind,mode:settings.localScreenPreview,focused:state.windowFocused});
}
function previewWindowFocus(focused){
  if(state.windowFocused===focused)return;
  state.windowFocused=focused;
  if(state.session&&state.sharing&&state.captureKind==='screen'&&settings.localScreenPreview==='auto')renderStage();
}
function selectStage(id){
  const p=state.peers.find(p=>p.id===id&&p.sharing);
  if(!p||!roomViewing())return;
  state.pendingHostWatch=null;
  if(compactRoom&&id!==state.session?.selfId)closeStudio();
  state.screenViewerId=needsView(p)?id:null;
  state.selectedPeerId=id;renderStage();
  if(state.screenViewerId)$('closeScreenView').focus({preventScroll:true});
  together.viewSelected(id);
}
function closeScreenView(focus=true){
  if(state.screenViewerId||focus&&state.pendingHostWatch)together.leaveView(focus);
  if(focus||!state.session||$('roomPage').hidden)state.pendingHostWatch=null;
  const selected=state.screenViewerId;
  state.screenViewerId=null;
  if(state.selectedPeerId===selected)state.selectedPeerId=null;
  if(state.session)renderStage();
  if(focus&&selected&&roomViewing())for(const tile of $('voiceGrid').querySelectorAll('.voice-tile')){
    if(tile.dataset.peerId===selected){tile.querySelector('.tile-watch:not([hidden])')?.focus({preventScroll:true});break;}
  }
}
function audibleShare(p) {
  return p.sharing && state.media?.videoSource(p.slot)!=='camera' &&
    roomViewing()&&p.id===state.screenViewerId;
}
function renderStage(event) {
  if(state.pendingHostWatch&&Date.now()>state.pendingHostWatch.saved.expires)state.pendingHostWatch=null;
  const shares = activeShares();
  const viewing=roomViewing();
  if(state.pendingHostWatch&&state.media&&!state.controlLost){
    const direct=state.pendingHostWatch.saved.direct?together.directWatch():null;
    const delegated=!!state.pendingHostWatch.saved.delegation;
    const delegation=delegated?together.delegation():null;
    const peer=state.peers.find(p=>direct?p.id===direct.peer:delegated?p.id===delegation?.peer:p.slot===0);
    const context={...watchScope(),peer,visible:viewing,selected:state.screenViewerId};
    const next=state.pendingHostWatch.saved.direct?
      reconcileDirectWatch(state.pendingHostWatch,{...context,direct,source:state.media.confirmedGuestSource(peer),
        linked:gamePairs.receivingOn(direct?.peer,direct?.channel)}):delegated?
      reconcileDelegatedWatch(state.pendingHostWatch,{...context,delegation,source:state.media.confirmedGuestSource(peer)}):
      reconcileHostWatch(state.pendingHostWatch,{...context,sources:event?.confirmedSources,source:state.media.videoSource(0)});
    state.pendingHostWatch=next?.restored?null:next;
    if(next?.restored&&needsView(peer))state.screenViewerId=state.selectedPeerId=next.restored;
  }
  if(!viewing||!shares.some(p=>p.id===state.screenViewerId&&needsView(p)))state.screenViewerId=null;
  const visibleShares=state.controlLost?[]:shares.filter(p=>!needsView(p)||p.id===state.screenViewerId);
  const pair=state.peers.length===2&&visibleShares.length===2?visibleShares.map(p=>p.id).sort().join('/') : '';
  if(pair&&state.videoPair!==pair&&!state.screenViewerId)state.selectedPeerId=visibleShares.find(p=>p.id!==state.session?.selfId)?.id||null;
  state.videoPair=pair;
  if (!visibleShares.some(p => p.id === state.selectedPeerId)) state.selectedPeerId = visibleShares.find(p => p.id !== state.session?.selfId)?.id || visibleShares[0]?.id || null;
  const selected = visibleShares.find(p => p.id === state.selectedPeerId);
  if(state.screenViewerId&&selected?.id!==state.screenViewerId&&!(state.peers.length===2&&visibleShares.length===2))state.screenViewerId=null;
  gamePairs.watch(viewing&&!state.controlLost?state.screenViewerId:null,settings.viewHeight);
  state.media?.setScreenViewer(state.screenViewerId,gamePairs.ready(state.screenViewerId)).catch(errorToast);
  $('closeScreenView').hidden=!state.screenViewerId;
  for (const p of state.peers) if (p.id !== state.session?.selfId && mixer.getSetting(p.id,'system').active !== audibleShare(p)) {
    mixer.setSetting(p.id,'system',{active:audibleShare(p)});
  }
  const remote = selected && selected.id !== state.session?.selfId ? selected.id : null;
  const buffer = state.media?.watch(remote);
  if (!remote || !buffer?.available || buffer.forwarding || buffer.interactive) mixer.releaseScreenMeter();
  $('watchBufferBox').hidden = !remote || !buffer?.available || !!buffer.interactive;
  $('playerQualityBox').hidden=!remote||remote!==state.screenViewerId||!!buffer?.interactive;
  $('playerQuality').value=String(settings.viewHeight);
  $('watchBuffer').disabled = !!buffer?.forwarding;
  $('watchBuffer').value = String(buffer?.forwarding ? 0 : buffer?.requested || 0);
  const hint = buffer?.forwarding ? tr('При пересылке третьему участнику создатель смотрит в режиме «Авто».') : tr('Буфер только для экрана и его звука на вашем ПК. Голос остаётся в реальном времени.');
  $('watchBufferBox').title = hint;
  $('watchBufferNote').textContent = hint;
  $('watchBufferNote').hidden = !(buffer?.forwarding && buffer.requested);
  // A local preview is a video sink, not the capture itself. Do not copy or
  // display frames while the room/window cannot be seen. The original sender
  // still owns and sends the exact same MediaStreamTrack.
  const present=showVisualSink(selected,viewing);
  const track = present?screenTrack(selected):null;
  const secondary=state.peers.length===2 && visibleShares.length===2?visibleShares.find(p=>p.id!==selected?.id):null;
  const showSecondary=showVisualSink(secondary,viewing);
  callPip.render(showSecondary?secondary:null,showSecondary?screenTrack(secondary):null,{own:secondary?.id===state.session?.selfId,mirror:secondary?.id===state.session?.selfId&&state.captureKind==='camera'});
  $('stageEmpty').hidden = Boolean(selected||state.session);
  const grid=$('voiceGrid'),filmstrip=$('roomFilmstrip'),stage=$('streamStage');
  const gridParent=selected?filmstrip:stage;
  if(grid.parentElement!==gridParent)gridParent.append(grid);
  grid.hidden=!state.session;filmstrip.hidden=!selected;
  stage.classList.toggle('voice-stage',!!state.session && !selected);
  $('stageTitle').closest('.stage-heading').hidden=!selected;
  $('lobbyTitle').textContent = state.session ? tr('Вы в комнате') : tr('Начать звонок');
  $('remoteVideo').hidden = !present;
  $('localPreviewPaused').hidden=!(viewing&&selected?.id===state.session?.selfId&&state.captureKind==='screen'&&!present);
  const player=$('remoteVideo');
  if(track&&track===gamePairs.track(selected.id))player.dataset.playDirect='true';
  else delete player.dataset.playDirect;
  player.classList.toggle('camera-mirror',selected?.id===state.session?.selfId&&state.captureKind==='camera');
  attachVideo(player,track);
  if(frameTrack!==track || framePeer!==selected?.id){
    if(frameTicket)player.cancelVideoFrameCallback?.(frameTicket);
    if(frameReadyListener)player.removeEventListener('loadeddata',frameReadyListener);
    frameReadyListener=null;const generation=++frameGeneration;
    gameView.reset();stagePlayback.reset();portraits.clearPreview();
    firstFrameShown=false;frameTicket=0;frameTrack=track;framePeer=selected?.id;
    const shown=(_time,metadata)=>{
      if(generation!==frameGeneration||frameTrack!==track||framePeer!==selected?.id)return;
      if(frameReadyListener)player.removeEventListener('loadeddata',frameReadyListener);
      frameReadyListener=null;
      frameTicket=0;firstFrameShown=true;renderAvailability();
      if(player.dataset.playDirect==='true'){together.refresh();together.stageChanged();}
      portraits.preview(selected.id,player,metadata);
    };
    if(track){
      try{if(typeof player.requestVideoFrameCallback==='function')frameTicket=player.requestVideoFrameCallback(shown);}catch{}
      if(!frameTicket){
        if(player.readyState>=2&&player.videoWidth>0)queueMicrotask(()=>shown());
        else{frameReadyListener=()=>shown();player.addEventListener('loadeddata',frameReadyListener,{once:true});}
      }
    }
  }
  const cameraSelected=selected&&state.media?.videoSource(selected.slot)==='camera';
  const screenName=selected ? selected.id===state.session?.selfId ? tr(cameraSelected?'Ваша камера':'Ваш экран') : tr(cameraSelected?'Камера · ':'Экран · ')+selected.name : '';
  $('stageTitle').textContent=screenName;
  desktopHelp.showShortcuts();
  $('stageTitle').title=[screenName,selected?.shareTitle].filter(Boolean).join(' — ');
  $('stageBadge').hidden=!!state.session&&!selected;
  $('stageBadge').textContent=tr(cameraSelected?'Камера':'В эфире');
  $('stageBadge').title=selected&&needsView(selected)&&state.media?.legacyVisualSource(selected.slot)?
    tr('Старый клиент может продолжать отправку потока после закрытия просмотра.'): '';
  $('stageBadge').classList.toggle('camera-badge',!!cameraSelected);
  $('stageName').title = $('stageName').textContent = selected ? `${selected.name}${selected.id === state.session?.selfId ? tr(' · локальный предпросмотр') : ''}` : tr('Трансляция ещё не началась');
  $('stageSubtitle').textContent = state.session
    ? tr('Включите микрофон для разговора или нажмите «Показать экран».')
    : tr('Создайте комнату и пригласите друзей или введите код приглашения.');
  $('fullscreenBtn').disabled = !track;
  if(!selected && document.fullscreenElement===$('streamStage')) document.exitFullscreen().catch(()=>{});
  together.stageChanged();
  $('studioBtn').hidden=!state.session;
  portraits.screens(shares,selected?.id);
  renderAvailability();
  renderPlayerVolume();
  $('playerBar').hidden = !selected && !state.sharing;
  renderStatistics();
}

function renderStudio() {
  if($('studioDock').hidden)return;
  const live=$('studioLive'), track=state.screenStream?.getVideoTracks()[0];
  live.hidden=!state.sharing||!track;
  if(live.hidden)return;
  const capture=track.getSettings();
  $('studioCapture').textContent=localCaptureFormat(capture,state.media?.selfSlot,state.stats,state.shareStarted)||tr('Определяем…');
  $('studioSource').textContent=state.shareTitle;
  $('studioSound').textContent=state.withSound?(settings.streamGain===0?tr('Громкость 0%'):state.captureSoundMode==='game'?tr('Только звук игры'):state.captureSoundMode==='application'?tr('Звук приложения'):tr('Звук компьютера')):state.audioLost?tr('Недоступен'):tr('Выключен');
  const send=outgoingScreens(state.peers,state.session,state.stats,state.shareStarted);
  const target=$('studioSend'), key=JSON.stringify(send);
  if(target.dataset.stats===key)return;
  target.dataset.stats=key;
  if(!send.length){target.textContent=tr(state.peers.length>1?'Пока никто не смотрит трансляцию.':'Пока вы одни. Видно, что именно захватывается.');return;}
  const rows=send.map(row=>{
    const group=node('div','send-row');
    group.append(node('span','',tr('Отправка · ')+row.name),node('strong','',row.value));
    if(row.encoder||typeof row.powerEfficient==='boolean'){
      const codec=node('small','',tr('Кодировщик · ')+(row.encoder||tr('нет данных')));
      if(typeof row.powerEfficient==='boolean')codec.title=tr('Энергоэффективный кодировщик WebRTC')+' · '+tr(row.powerEfficient?'да':'не отмечен');
      group.append(codec);
    }
    if(row.pipeline)group.append(node('small','',row.pipeline));
    return group;
  });
  target.replaceChildren(...rows);
}
function stageFormat(value,presentation,received) {
  const signal=$('playSignal');
  signal.hidden=!received?.height||!Number.isFinite(received.fps);
  if(!signal.hidden){
    const text=received.height+'p · '+Math.round(received.fps)+' FPS';
    if(signal.lastElementChild.textContent!==text)signal.lastElementChild.textContent=text;
    signal.classList.toggle('slow',received.fps<30);
    signal.title=value;
  }
  $('stageStats').textContent=value;
  $('playerFormat').textContent=received?.width?videoFormat(received.width,received.height,received.fps):value;
  $('studioReceived').hidden=!received?.height;
  if(received?.height)$('studioReceived').textContent=value;
  const detail=presentation?value+' · '+tr('Отображение проигрывателем (оценка)')+' · '+videoFormat(0,0,presentation.fps):value;
  $('stageStats').title=detail;$('playerFormat').title=detail;
}
function renderStatistics() {
  const presentation=stagePresentation(true);
  renderStudio();
  if ($('networkDialog').open && !$('helpNetwork').hidden && $('technicalReport').open && state.environment) $('mediaDiagnostics').textContent = voiceRoomReport();
  if (!state.session) { stageFormat('—'); $('diagnosticsText').textContent = ''; return; }
  const stats = [...state.stats.values()];
  const outgoing = stats.reduce((n, s) => n + s.outgoingMbps, 0);
  const incoming = stats.reduce((n, s) => n + s.incomingMbps, 0);
  const rtts = stats.map(s => s.rttMs).filter(n => n !== null);
  const direct=gameReception();
  const callLabel=direct===undefined&&gamePairs.transmission()===undefined?'':language==='en'?'Call · ':'Звонок · ';
  $('diagnosticsText').textContent = stats.length ? `${callLabel}↑ ${outgoing.toFixed(1)} · ↓ ${incoming.toFixed(1)}${tr(" Мбит/с")}${rtts.length ? ` · ${Math.max(...rtts)}${tr(" мс")}` : ''}` : '';
  const participant = state.peers.find(p => p.id === state.selectedPeerId);
  if (!participant) { stageFormat('—'); return; }
  if (participant.id === state.session.selfId) {
    const s = screenTrack(participant)?.getSettings() || {};
    stageFormat(s.width ? localCaptureFormat(s,participant.slot,state.stats,state.shareStarted)+tr(' · захват') : tr('Подготовка…'),presentation);
  } else {
    const endpoint=state.stats.get(state.session.role==='host'?participant.id:state.session.hostId);
    const video=direct===undefined?endpoint?.state==='connected' && endpoint.videos.find(v=>String(v.mid)===String(participant.slot*3+1)):direct;
    const label=direct===undefined?tr(' · приём'):language==='en'?' · game':' · игра';
    stageFormat(video?.width?videoFormat(video.width,video.height,video.fps)+label:tr('Ожидание кадров…'),presentation,video);
  }
}

function renderConnection() {
  const connected = state.session !== null;
  const states = [...state.connectionStates.values()];
  const hasFailure = states.some(s => ['failed', 'unreachable'].includes(s));
  const needed=state.session?.role==='host'?state.peers.length-1:1;
  const allConnected=state.peers.length>1 && states.length===needed && states.every(s=>s==='connected');
  const mediaWait=allConnected&&[...state.media?.endpoints.values()||[]].some(ep=>Number.isFinite(ep.mediaWaitUntil));
  const mediaPartial=mediaWait&&[...state.media?.endpoints.values()||[]].some(ep=>ep.mediaPartial);
  renderAvailability();
  $('statusText').textContent = !connected ? tr('Не в комнате') : state.controlLost ? tr('Восстанавливаем связь…') : mediaWait ? tr(mediaPartial?'Часть медиа восстановлена':'Ждём медиаданные') : (state.session.internet || state.session.direct) && (hasFailure || states.includes('disconnected') || (!allConnected && state.session.internet && internet.account.status==='reconnecting')) ? tr('Восстанавливаем связь…') : hasFailure ? tr('Проверьте UDP') : allConnected ? tr('На связи') : state.peers.length === 1 ? tr('Ждём друзей') : tr('Соединение…');
  $('statusBadge').title = $('statusText').textContent;
  $('statusBadge').classList.toggle('connected', allConnected&&!mediaWait);
  $('statusBadge').classList.toggle('warning', hasFailure||mediaWait);
  $('roomLabel').textContent = !connected ? tr('Комната') : state.session.groupVoice ? state.session.groupChannelName||tr('Голосовой канал') : state.session.role === 'host' ? tr('Ваша комната') : `${tr("Комната · ")}${state.peers.find(p => p.slot === 0)?.name || tr('друг')}`;
  $('connectionHint').textContent = !connected ? tr('Для прямого соединения выберите «Создать комнату → Создать комнату по IP».')
    : mediaWait ? tr(mediaPartial?'Связь есть, часть медиапотоков ещё не подтверждена':'Канал связи отвечает, ждём голос и кадры')
    : state.session.internet && allConnected && internet.account.status==='reconnecting' ? tr('Звонок продолжается. Восстанавливаем доступ к списку друзей.')
    : state.session.internet ? (hasFailure ? tr('Медиасвязь прервана. Проверяем доступный маршрут.') : tr('Звонок друзьям · ')+([...state.stats.values()].some(s=>s.candidateType==='relay')?tr('через ретранслятор'):allConnected?tr('прямое соединение'):tr('установка связи')))
    : state.session.groupVoice ? (hasFailure ? tr('Медиасвязь прервана. Проверяем доступный маршрут.') : state.session.groupChannelName)
    : hasFailure ? tr('Чат подключён, медиа — нет. Откройте справку и проверьте UDP-порты создателя.')
      : state.peers.length > 3 ? tr('4–8 участников: экспериментальный режим. Снизьте качество и количество одновременных стримов.')
        : state.session.role === 'host' ? tr('Вы — сервер. Не закрывайте приложение во время встречи. Приглашение действует только для этой комнаты.')
          : tr('Медиа передаётся через компьютер создателя комнаты.');
}

function renderAvailability(){
  const session=state.session, internetRoom=Boolean(session?.internet), networkHelp=internetRoom||!!session?.usePeerIce;
  const routes=state.media?.textRoutes() || [], online=routes.filter(Boolean).length;
  const ready=!!session && !state.controlLost && state.peers.length > 1 && (!internetRoom || online>0);
  roomChat.setEnabled(ready,!!state.media?.files);
  $('chatEmoji').hidden=!ready;$('chatAttach').hidden=!session||!state.media?.files;
  $('chatStatus').textContent=!ready?(state.peers.length===1?tr('Ждём участника'):tr('Подключение…')):
    online && online<routes.length?tr('Доступен не всем'):routes.includes('backup')?tr('Через сервис · зашифровано'):tr('На связи');
  $('chatStatus').classList.toggle('waiting',!ready && state.peers.length>1);
  const active=state.peers.filter(p=>p.id!==session?.selfId);
  const selected=state.peers.find(p=>p.id===state.selectedPeerId && p.sharing);
  const needed=selected && selected.id!==session?.selfId?[session.role==='host'?selected.id:session.hostId]:
    session?.role==='host'?active.map(p=>p.id):[session?.hostId];
  const states=needed.map(id=>state.connectionStates.get(id));
  const samples=needed.map(id=>state.stats.get(id)).filter(Boolean);
  const {stalled,hostOnly,offerStun,noRelay}=routeProblem(networkHelp?samples:[],settings);
  const good=states.some(s=>s==='connected'),failed=states.some(s=>['unreachable','disconnected','failed'].includes(s));
  const mine=selected && selected.id===session?.selfId;
  const waitingFrames=selected && !mine && (!screenTrack(selected) || !firstFrameShown);
  const visible=!!session && !!active.length && ((!mine && (!good || waitingFrames)) || (mine && !good && (failed || stalled)));
  const el=$('mediaNotice');el.hidden=!visible;el.classList.toggle('over-preview',!!mine);
  $('stageStun').hidden=!offerStun;
  if(visible){
    $('mediaTitle').textContent=hostOnly?tr('Прямой маршрут не найден'):stalled?tr('Голос и экран пока недоступны'):failed?tr('Медиасвязь прервана'):good?tr('Ждём первый кадр'):tr('Подключаем голос и экран');
    $('mediaHint').textContent=samples.some(sample=>sample.linkRelayState==='preparing' || sample.linkRelayState==='ready')?tr('Прямой маршрут недоступен. Подключаем резервный канал LINK…'):offerStun?tr('Cloudflare может определить ваш внешний IP. Голос и видео через STUN не проходят.'):
      stalled?(ready?tr('Чат работает. '):'')+(mine?tr('Друг пока не получает ваш экран. '):'')+(noRelay?tr('Прямой медиамаршрут пока не установлен. TURN не настроен, кандидатов ретранслятора нет.'):hostOnly?tr('У обоих участников найдены только локальные адреса.'):tr('Продолжаем искать маршрут между участниками.')):
      failed?(ready?tr('Чат доступен. Можно переписываться, пока восстанавливается связь.'):tr('Проверяем маршрут между участниками.')):
      good?tr('Изображение появится после получения видео.'):tr('Участники уже в комнате. Устанавливаем соединение.');
    el.classList.toggle('waiting',!failed && !stalled);$('routeHelp').hidden=!networkHelp || offerStun || (!failed && !stalled);
  }
  if((internetRoom||session?.direct) && mine){
    const ownSlot=state.peers.find(p=>p.id===session.selfId)?.slot;
    const transmitting=[...state.stats.values()].some(sample=>sample.state==='connected' && sample.video?.some(v=>v.direction==='out' && Number(v.mid)===ownSlot*3+1 && v.mbps>0));
    $('stageName').title=$('stageName').textContent=transmitting?tr('Локальный предпросмотр · идёт отправка видео'):!active.length?tr('Локальный предпросмотр · ждём участников'):!good?tr('Локальный предпросмотр · ждём медиасвязь'):tr('Локальный предпросмотр · ждём отправку видео');
  }
  if(session && !selected && active.length && good){
    $('lobbyTitle').textContent=tr('На связи');$('stageSubtitle').textContent=tr(state.peers.some(p=>p.sharing&&needsView(p))?'Выберите трансляцию, чтобы начать просмотр.':'Никто пока не показывает экран.');
  }
  $('routeActions').hidden=$('customRelay').hidden=!networkHelp;
  $('vpnHelp').hidden=!networkHelp || !(stalled || failed);
  if(networkHelp){
    const linkFallback=[...state.media?.endpoints.values() || []].some(ep=>ep.linkRelay &&
      (ep.linkRelayActive&&!ep.directPreferred || ep.pc.connectionState!=='connected' || ['failed','disconnected'].includes(ep.pc.iceConnectionState)));
    $('retryMedia').textContent=tr(linkFallback?'Резервное подключение':'Повторить подключение');
    const types=[...state.stats.values()].flatMap(s=>s.servers || []),configured=types.length?types:(session.iceServers || []).map(s=>s.urls.split(':')[0]);
    const turn=configured.some(t=>t==='turn'||t==='turns');
    const external=samples.some(s=>s.localTypes?.includes('srflx'));
    const detail=configured.includes('stun')?(external?tr('Внешний адрес получен. '):tr('STUN настроен. Внешний адрес пока не виден в статистике. ')):'';
    const standby=samples.some(s=>s.linkRelayState==='standby');
    $('routeSummary').textContent=linkFallback?tr('LINK проверяет резервный медиаканал через установленное соединение профилей. Выбранный маршрут показан в отчёте ниже.'):
      standby?tr('Прямой маршрут восстановлен. Резервный канал остаётся доступен.'):
      detail+(turn?tr('TURN настроен. Выбранный маршрут показан в отчёте ниже.'):tr('TURN не получен. Если прямое соединение недоступно, голосу и экрану нужен доступный ретранслятор или общая виртуальная сеть.'));
    $('showLinkExecutable').hidden=state.environment?.platform!=='win32';
    $('useStun').hidden=$('stunHint').hidden=!!settings.proxyOnly || !!settings.publicStun || configured.includes('stun');
  }
}
let firstFrameShown=false, frameTicket=0,frameTrack,framePeer,frameGeneration=0,frameReadyListener;
let trayState;
let audienceSignature='';
function saveAudience(){
  const mode=$('audienceMode').value,ids=[...$('audiencePeople').querySelectorAll('input:checked')].map(x=>x.value);
  return api.direct({op:'audience',mode,ids}).then(()=>direct.sync()).then(()=>{audienceSignature='';drawAudience();}).catch(errorToast);
}
function drawAudience(){
  const raw=direct?.raw(),policy=raw?.audience;if(!policy)return;
  const friends=raw.friends.filter(p=>p.state==='friend'),sig=JSON.stringify([policy,friends.map(p=>[p.id,p.name])]);
  if(audienceSignature===sig)return;audienceSignature=sig;
  $('audienceMode').value=policy.mode;$('audiencePeople').hidden=policy.mode!=='selected';
  $('audiencePeople').replaceChildren(...friends.map(p=>{const label=node('label',''),box=node('input','');box.type='checkbox';box.value=p.id;box.checked=policy.ids.includes(p.id);box.onchange=saveAudience;label.append(box,document.createTextNode(p.name));return label;}));
  const admitted=friends.filter(p=>policy.admitted?.includes(p.id));
  $('returnAccess').hidden=!admitted.length;
  $('returnMembers').replaceChildren(...admitted.map(p=>{
    const row=node('div','file-row'),name=node('strong','',p.name),revoke=node('button','button button-secondary',tr('Отозвать возврат'));
    revoke.type='button';revoke.setAttribute('aria-label',revoke.textContent+' · '+p.name);
    revoke.onclick=async()=>{
      try{await api.direct({op:'revoke-room-return',scope:policy.scope,person:p.id});await direct.sync();}
      catch(error){errorToast(error);}
    };
    row.append(name,revoke);return row;
  }));
}
function syncTrayState(){
  const connected = Boolean(state.session);
  const streamerActive=syncPrivacy();
  const next = [connected,state.sharing,settings.systemNotices,settings.dnd,settings.hideNoticeNames,streamerActive].join('/');
  if (trayState !== next) {
    trayState = next;
    return api?.setTrayState?.({connected,sharing:state.sharing,systemNotices:settings.systemNotices,dnd:settings.dnd,hideNoticeNames:settings.hideNoticeNames,streamerActive}).catch(()=>{trayState=undefined;});
  }
}
function renderControls() {
  helpBoard.refresh();desktopHelp.refresh();
  together.refresh();
  adapterControls?.syncCall();
  const connected = Boolean(state.session);
  void syncTrayState();
  workspace?.schedule();
  if (!connected) chatPreference=null;
  drawChatPanel();
  if(direct&&internet)refreshIdentity?.();
  $('lobbyActions').hidden=connected;
  $('roomMeta').hidden=!connected;
  renderGraphics();
  $('callControls').hidden=!connected; $('localMicMeter').hidden=!connected; $('leaveBtn').hidden=!connected;
  $('broadcastStatus').hidden=!state.sharing || state.selectedPeerId!==state.session?.selfId;
  $('broadcastStatus').dataset.audio=state.withSound?'on':'off';
  $('broadcastStatus').textContent=state.withSound?(settings.streamGain===0?tr('Ваш показ · громкость 0%'):tr('Ваш показ · со звуком')):state.audioLost?tr('Ваш показ · звук недоступен'):tr('Ваш показ · без звука');
  $('createBtn').hidden = connected;
  $('joinBtn').hidden = connected;
  $('copyInviteBtn').hidden = !state.session || !!state.session.groupVoice || (!state.session.internet && state.session.role!=='host');
  $('copyInviteBtn').disabled=Boolean(state.session?.internet && state.peers.length>=3);
  $('roomInviteShortcut').hidden=$('copyInviteBtn').hidden||!state.session?.direct||!connected;
  if($('roomInvitePanel').open)direct?.refreshInvites();
  for (const id of ['deafenBtn', 'shareBtn', 'leaveBtn']) $(id).disabled = !connected;
  const media=state.media;
  $('roomOptionsBtn').hidden=!media?.isHost||!!state.session?.groupVoice;
  if($('roomOptionsBtn').hidden && $('hostAccess').matches(':popover-open'))$('hostAccess').hidePopover();
  $('linkAccess').hidden=!media?.isHost||!state.session?.direct;
  $('roomModerated').checked=!!media?.moderated;
  if(!$('linkAccess').hidden)drawAudience();
  $('micBtn').disabled = !state.ready || !media || state.controlLost || state.micBusy || !media.allowed(media.selfSlot,'voice');
  const me=self();if(me)portraits.refreshSound(me);
  $('shareBtn').disabled = !connected || state.controlLost || state.captureBusy || !!media&&!media.allowed(media.selfSlot,'screen');
  $('cameraBtn').disabled=$('shareBtn').disabled;
  const cameraOn=state.sharing&&state.captureKind==='camera';
  $('cameraBtn').classList.toggle('is-on',cameraOn);$('cameraBtn').setAttribute('aria-pressed',String(cameraOn));
  $('cameraBtn').title=tr(cameraOn?'Выключить камеру':'Включить камеру');$('cameraBtn').setAttribute('aria-label',$('cameraBtn').title);
  $('cameraLabel').textContent=tr(cameraOn?'Камера включена':'Камера');
  $('stopShareBtn').title=tr(cameraOn?'Выключить камеру':'Остановить показ экрана');$('stopShareBtn').setAttribute('aria-label',$('stopShareBtn').title);
  if(state.controlLost){$('chatInput').disabled=true;$('sendChatBtn').disabled=true;}
  $('micBtn').classList.toggle('is-muted', state.micMuted);
  $('micBtn').setAttribute('aria-pressed', String(!state.micMuted));
  $('micLabel').textContent = state.micMuted ? tr('Включить микрофон') : tr('Микрофон включён');
  $('micBtn').setAttribute('aria-label', state.micMuted ? tr('Включить микрофон') : tr('Выключить микрофон'));
  $('deafenBtn').classList.toggle('is-muted', state.deafened);
  $('deafenBtn').setAttribute('aria-pressed', String(state.deafened));
  $('deafenBtn').title = state.deafened ? tr('Включить входящий звук') : tr('Отключить весь входящий звук');
  $('deafenBtn').setAttribute('aria-label', $('deafenBtn').title);
  $('shareLabel').textContent = state.sharing ? tr('Сменить источник') : tr('Показать экран');
  $('stopShareBtn').hidden = !state.sharing;
}

function renderAll() { internet?.render(); direct?.render(); renderControls(); renderConnection(); renderParticipants(); renderStage(); }

function appendChat(message) {
  roomChat.append({author:message.name,text:message.text,time:message.time,own:message.from===state.session?.selfId});
}

async function openSources(type='screen',target=null) {
  if(state.media&&!state.media.allowed(state.media.selfSlot,'screen'))return;
  if (!state.session || state.captureBusy) return;
  state.assistPicking=type==='assist';
  state.assistChoice=state.assistPicking?together.windowRecipient(target):null;
  state.playPicking=state.assistPicking||type==='game';
  $('gameSpeedRow').hidden=$('playWindowHint').hidden=!state.playPicking;
  $('sourceTabs').hidden=state.playPicking;
  $('playWindowHint').textContent=state.assistPicking?
    tr('Выберите одно окно. После начала показа укажите друга и разрешите печать, если она нужна.'):
    tr('Выберите окно игры или приложения');
  $('gameSpeed').checked=!state.assistPicking&&settings.gameSpeed!==false;
  if(state.assistPicking)$('gameSpeedRow').hidden=true;
  state.sourceType=state.playPicking||type==='window'?'window':type==='camera'?'camera':'screen';
  $('sourceTitle').textContent=state.assistPicking?desktopHelp.windowTitle:state.playPicking?tr('Показ игры'):tr('Что показать друзьям?');
  $('screenTabBtn').hidden=$('cameraTabBtn').hidden=state.playPicking;
  $('audioScope').options[0].textContent=state.playPicking&&!state.assistPicking?tr('Только звук игры'):tr('Только это приложение');
  const env = state.environment;
  $('withSystemAudio').disabled = !env?.systemAudioSupported;
  state.sourceChoice=null;
  $('withSystemAudio').checked=Boolean(type!=='window'&&!state.assistPicking&&env?.systemAudioSupported && (!state.sharing || state.withSound));
  $('audioScope').value='application';
  renderChoice();
  showDialog('sourceDialog');
  await refreshSources();
}

async function refreshSources() {
  cameraPreview.stop();$('cameraPreviewError').textContent='';
  const epoch = state.roomEpoch, request=++state.sourceListRequest;
  const stale=()=>epoch!==state.roomEpoch || request!==state.sourceListRequest || !$('sourceDialog').open;
  state.sources=[];
  state.sourceChoice=null;renderChoice();
  if(state.sourceType==='camera'){$('cameraDevice').replaceChildren();renderCameraPreview();}
  desktopHelp.showShortcuts();
  const windows = state.sourceType === 'window';
  for (const [id, active] of [['screenTabBtn', state.sourceType==='screen'], ['windowTabBtn', windows],['cameraTabBtn',state.sourceType==='camera']]) {
    $(id).classList.toggle('active', active);
    $(id).setAttribute('aria-pressed', String(active));
  }
  $('sourcesGrid').setAttribute('aria-busy','true');
  $('sourcesGrid').replaceChildren(node('p', 'field-help', windows ? tr('Ищем открытые окна…') : tr('Ищем экраны…')));
  $('refreshSourcesBtn').disabled = true;
  try {
    let sources = state.sourceType==='camera' ? (await navigator.mediaDevices.enumerateDevices()).filter(device=>device.kind==='videoinput').map((device,index)=>({id:device.deviceId,name:device.label||tr('Камера')+' '+(index+1),type:'camera'})) : await api.sources(state.sourceType);
    if(stale())return;
    // Windows can return an empty list while a game changes presentation
    // mode. Refresh just the list. Never select, start or retry a denial.
    if(windows&&state.playPicking){
      for(const delay of [300,700]){
        if(sources.some(s=>s.type==='window'&&s.verifiedWindow===true))break;
        await new Promise(resolve=>setTimeout(resolve,delay));
        if(stale())return;
        sources=await api.sources('window');
        if(stale())return;
      }
    }
    state.sources = sources;
    if(state.sourceType==='camera'){
      $('cameraDevice').replaceChildren(...sources.map(source=>{const entry=node('option','',source.name);entry.value=source.id;return entry;}));
      renderCameraPreview();
    }else renderSources();
  } catch (error) {
    if(stale())return;
    if(state.sourceType==='camera'){$('cameraPreviewError').textContent=cameraError(error);renderCameraPreview();return;}
    $('sourcesGrid').replaceChildren(node('p', 'error-text', tr('Не удалось получить список. Проверьте разрешение на запись экрана и нажмите «Обновить».')));
    throw error;
  } finally { if(!stale()) { $('refreshSourcesBtn').disabled=false; $('sourcesGrid').setAttribute('aria-busy','false'); } }
}

function renderSources() {
  if(state.sourceChoice?.type!==state.sourceType)state.sourceChoice=null;
  renderChoice();
  const entries = state.sources.filter(s => s.type === state.sourceType);
  $('sourcesGrid').replaceChildren();
  if (!entries.length) {
    $('sourcesGrid').append(node('p', 'field-help', state.sourceType === 'window' ? tr('Окна не найдены. Разверните нужное окно браузера или игры, затем нажмите «Обновить».') : tr('Экраны не найдены. Проверьте разрешения системы.')));
  }
  for (const source of entries) {
    const button = node('button', 'source-card');
    button.type = 'button';
    button.title = source.name;
    if(state.playPicking&&source.verifiedWindow!==true){
      button.disabled=true;
      button.title=state.assistPicking?desktopHelp.checkFailed:tr('Не удалось проверить окно. Обновите список и выберите окно самой игры.');
    }
    if (source.thumbnail) {
      const image = node('img', 'source-thumbnail');
      image.src = source.thumbnail;
      image.alt = '';
      button.append(image);
    } else {
      const placeholder=node('div','source-thumbnail source-placeholder',tr('Нет предпросмотра'));
      placeholder.setAttribute('aria-hidden','true');
      button.append(placeholder);
    }
    button.append(node('span', 'source-name', source.name));
    if(button.disabled)button.append(node('span','window-unavailable',tr('Окно недоступно')));
    button.dataset.sourceId=source.id;
    button.setAttribute('aria-pressed', String(state.sourceChoice?.id===source.id));
    button.addEventListener('click', () => {state.sourceChoice=source;renderChoice();});
    $('sourcesGrid').append(button);
  }
}

function captureSoundMode(){
  if(state.sourceType==='camera'||!$('withSystemAudio').checked||!state.environment?.systemAudioSupported)return 'off';
  return state.sourceType==='window'?$('audioScope').value:'system';
}
function renderSoundChoice(){
  const windows=state.sourceType==='window',available=!!state.environment?.systemAudioSupported;
  const scoped=windows&&$('audioScope').value==='application';
  const unavailable=scoped&&state.sourceChoice?.scopedAudio===false;
  $('audioScopeRow').hidden=!windows||!available;
  $('audioScope').disabled=state.captureBusy;
  const toggle=$('withSystemAudio');
  toggle.disabled=state.captureBusy||!available||unavailable;
  if(unavailable)toggle.checked=false;
  $('captureSoundTitle').textContent=scoped?tr('Звук приложения'):tr('Звук компьютера');
  $('captureSoundHint').textContent=!available?tr('На этой системе доступен показ без звука компьютера. Микрофон работает отдельно.'):
    unavailable?tr('Не удалось проверить окно. Можно показать его без звука или выбрать другое окно.'):
    scoped?tr('Будут слышны все окна и дочерние процессы этого приложения. Микрофон управляется отдельно.'):
    tr('Игры, музыка и другие приложения. Голоса из звонка исключаются.');
}
function renderChoice() {
  const camera=state.sourceType==='camera';
  $('sourcesGrid').hidden=camera;$('cameraPreviewPanel').hidden=!camera;$('withSystemAudio').closest('label').hidden=camera;
  $('startShare').textContent=state.captureBusy?tr('Начинаем показ…'):camera?tr('Включить видео'):state.sharing?tr('Сменить источник'):tr('Начать показ');
  for(const id of ['screenTabBtn','windowTabBtn','cameraTabBtn','gameSpeed'])$(id).disabled=state.captureBusy;
  $('closeSourceDialog').disabled=state.captureBusy&&!state.captureWaiting;
  $('closeSourceDialog').ariaLabel=tr(state.captureWaiting?'Отменить ожидание':'Закрыть');
  renderSoundChoice();
  $('startShare').disabled=state.captureBusy || (camera?!cameraPreview.stream:!state.sourceChoice);
  $('sourceSelection').textContent=state.captureWaiting?tr('Ждём окно игры… Esc — отменить'):camera?tr('Проверьте изображение перед включением видео.'):state.sourceChoice?.name || (state.assistPicking?$('playWindowHint').textContent:tr(state.playPicking?'Выберите окно запущенной игры':'Выберите экран или окно'));
  for(const button of $('sourcesGrid').querySelectorAll('.source-card'))
    button.setAttribute('aria-pressed',String(button.dataset.sourceId===state.sourceChoice?.id));
}
function renderCameraPreview(){
  const stream=cameraPreview.stream,video=$('cameraPreviewVideo');
  if(video.srcObject!==stream){video.srcObject=stream;if(stream)video.play().catch(()=>{});}
  video.hidden=!stream;$('cameraPreviewHint').hidden=!!stream;
  $('cameraPreviewHint').textContent=tr(cameraPreview.busy?'Включаем камеру…':state.sources.length?'Камера выключена. Включите предпросмотр, чтобы проверить изображение.':'Камера не найдена. Подключите её и нажмите «Обновить».');
  $('previewCameraBtn').textContent=tr(cameraPreview.busy?'Включаем камеру…':stream?'Остановить предпросмотр':'Предпросмотр');
  $('previewCameraBtn').disabled=cameraPreview.busy||state.captureBusy||!state.sources.length;
  $('cameraDevice').disabled=cameraPreview.busy||state.captureBusy||!state.sources.length;
  renderChoice();
}
function releaseCaptureSound() {
  state.captureAbort?.abort();state.captureAbort=null;
  state.protectedSound?.close();state.protectedSound=null;
  state.withSound=false;state.audioLost=false;
}
async function startCapture(source) {
  const camera=state.sourceType==='camera';
  if(state.media&&!state.media.allowed(state.media.selfSlot,'screen'))return;
  if ((!source&&!camera) || !state.session || state.captureBusy || (camera&&!cameraPreview.stream)) return;
  if(camera)source={id:$('cameraDevice').value,name:tr('Камера')+' · '+($('cameraDevice').selectedOptions[0]?.textContent||tr('По умолчанию')),type:'camera'};
  const epoch = state.roomEpoch;
  const play=!!state.playPicking,assisting=play&&state.assistPicking,assistChoice=state.assistChoice;
  if(play&&(source.type!=='window'||source.verifiedWindow!==true))return;
  const audioMode=play&&captureSoundMode()==='application'?'game':captureSoundMode(),audioRequested=audioMode!=='off';
  const captureEpoch = ++state.captureEpoch;
  state.captureBusy = true; $('refreshSourcesBtn').disabled=true;
  for (const button of $('sourcesGrid').querySelectorAll('button')) button.disabled = true;
  renderControls();
  renderChoice();
  const controller=new AbortController();
  state.captureAbort=controller;
  let stream, sound, committed=false;
  try {
    const token=camera?null:(await api.selectSource({id:source.id,withAudio:audioRequested,audioMode,play})).token;
    const fastGame=play&&$('gameSpeed').checked;
    const q = camera?quality('720p30','motion'):fastGame?quality(settings.quality.replace(/p30$/,'p60'),'motion'):quality();
    if(fastGame)stream=await captureGame(api,token,q,controller.signal,waiting=>{
      if(state.captureAbort!==controller||state.roomEpoch!==epoch)return;
      state.captureWaiting=waiting;
      renderChoice();
    });
    if(controller.signal.aborted||epoch!==state.roomEpoch||captureEpoch!==state.captureEpoch){stopVisual(stream);return;}
    if(!stream)stream = camera?cameraPreview.take():await navigator.mediaDevices.getDisplayMedia({
      video: captureConstraints(q),
      audio:false, systemAudio:'exclude', selfBrowserSurface:'exclude',
    });
    if(!stream)return;
    if (epoch !== state.roomEpoch || captureEpoch !== state.captureEpoch || !state.media || !state.media.allowed(state.media.selfSlot,'screen')) { stopVisual(stream); return; }
    const video = stream.getVideoTracks()[0];
    if(play){
      const ready=await windowFrameReady(video,controller.signal);
      if(controller.signal.aborted||epoch!==state.roomEpoch||captureEpoch!==state.captureEpoch||
         !state.media||!state.media.allowed(state.media.selfSlot,'screen')){stopVisual(stream);return;}
      if(!ready){
        stopVisual(stream);stream=null;
        throw new DOMException('No game frame','NotReadableError');
      }
    }
    endPlaySource();
    state.pendingScreenStream = stream;
    if (!video || video.readyState !== 'live') throw new Error(tr('Выбранное окно не отдаёт изображение. Попробуйте оконный режим игры или захват экрана.'));
    captureFormats.set(video,captureFormat(q));
    video.contentHint = q.content;
    removeDisplayAudio(stream);
    if(fastGame){
      await gameCadence(video,q);
      if(controller.signal.aborted||captureEpoch!==state.captureEpoch||epoch!==state.roomEpoch){
        stopVisual(stream);return;
      }
    }
    // Tear down the preceding audio before a new source can reach a sender.
    state.protectedSound?.close();state.protectedSound=null;state.withSound=false;
    if(audioRequested) {
      try {
        sound=await openProtectedAudio(api,token,controller.signal,()=>{
          if(state.screenStream!==stream || epoch!==state.roomEpoch)return;
          state.protectedSound=null;state.withSound=false;state.audioLost=true;renderControls();renderPlayerVolume();
          state.media?.setLocalTrack('system',null).catch(errorToast);
          errorToast(tr('Звук компьютера прервался. Показ продолжается без звука.'));
        },settings.streamGain);
      } catch { /* Video remains available when the protected capture cannot be opened. */ }
    }
    const system=sound?.track.readyState==='live' ? sound.track : null;
    if(controller.signal.aborted || captureEpoch!==state.captureEpoch){stopVisual(stream);return;}
    const previous = state.screenStream;
    const media = state.media;
    await media.setLocalVisual(video,system,camera?'camera':'screen',()=>epoch===state.roomEpoch&&captureEpoch===state.captureEpoch&&state.session&&media===state.media);
    if (epoch !== state.roomEpoch || captureEpoch !== state.captureEpoch || !state.session) {
      stopVisual(stream);
      return;
    }
    state.pendingScreenStream = null;
    state.screenStream = stream; api.libraryStream?.(true).catch(()=>{});
    state.protectedSound=sound;sound?.setGain(settings.streamGain);committed=true;state.withSound=system?.readyState==='live';state.audioLost=audioRequested && !state.withSound;
    internet?.hush();
    state.sharing = true;
    state.windowHelp=false;
    state.captureKind=camera?'camera':'screen';
    state.captureSoundMode=audioMode;
    state.fastGame=fastGame;
    if(play&&!assisting&&settings.gameSpeed!==fastGame){settings.gameSpeed=fastGame;saveSettings();}
    if(play){
      const available=await api.play({op:'share',token});
      if(epoch!==state.roomEpoch||captureEpoch!==state.captureEpoch){if(available)void api.play({op:'end',token}).catch(()=>{});return;}
      if(available){state.playToken=token;state.windowHelp=assisting;gamePairs.source(video,q);}
    }
    state.shareTitle = source.name.slice(0, 160);
    state.shareStarted=Date.now();
    state.selectedPeerId=camera&&state.peers.length===2?state.peers.find(p=>p.id!==state.session.selfId&&p.sharing&&!needsView(p))?.id||state.session.selfId:state.session.selfId;
    state.pendingHostWatch=null;
    if(!camera)state.screenViewerId=null;
    video.addEventListener('ended', () => { if (state.screenStream === stream) stopCapture(play===true).catch(errorToast); });
    stopVisual(previous);
    if(video.readyState!=='live'){await stopCapture(play===true);return;}
    await setLiveQuality(q);
    if (captureEpoch !== state.captureEpoch) return;
    if (!$('studioDock').hidden) fillQualitySettings();
    await sendPresence();
    if (captureEpoch !== state.captureEpoch) return;
    closeDialog('sourceDialog');
    renderStage();
    if(play&&state.playToken){
      if(together.hasSeats())toast(tr('Места сохранены. Вернитесь в игру, чтобы продолжить.'));
      else {if(assisting)together.prepareWindow(assistChoice);together.show();}
    }
    if(play&&!state.playToken)toast(assisting?desktopHelp.checkFailed:tr('Не удалось проверить окно. Обновите список и выберите окно самой игры.'));
    if (!state.withSound && audioRequested) {
      toast(audioMode==='application'||audioMode==='game'?tr('Не удалось записать звук приложения. Показ продолжается без звука. Выберите источник заново.'):tr('Windows не открыла защищённый звук. Показ идёт без звука компьютера. Микрофон работает отдельно.'), true);
    } else toast(camera?tr('Камера включена. Микрофон управляется отдельно.'):state.withSound ? tr('Трансляция со звуком началась.') : tr('Трансляция началась. Системный звук выключен.'));
  } catch (error) {
    if (stream) {
      stopVisual(stream);
      if (epoch === state.roomEpoch && captureEpoch === state.captureEpoch) {
        endPlaySource();
        // Replacement may have reached only some senders. Stop both generations.
        stopVisual(state.screenStream);
        releaseCaptureSound();state.screenStream = null; api.libraryStream?.(false).catch(()=>{}); state.sharing = false; state.shareTitle = '';
        await Promise.allSettled([state.media?.setLocalVisual(null,null,'screen')]);
        await sendPresence();
        renderStage();
      }
    }
    if (play&&!stream&&(error.name==='NotReadableError'||error.name==='TrackStartError'||error.message==='Could not start video source'))
      throw new Error(tr('Не удалось получить кадр игры. Попробуйте обычный оконный режим с рамкой, заново выберите окно и нажмите «Начать показ».'));
    if (error.name === 'NotAllowedError') throw new Error(tr('Захват не разрешён или отменён. Выберите источник снова и разрешите запись экрана.'));
    throw error;
  } finally {
    if(!committed)sound?.close();
    if(state.captureAbort===controller)state.captureAbort=null;
    if (state.pendingScreenStream === stream) state.pendingScreenStream = null;
    if (epoch === state.roomEpoch) {
      state.captureBusy = false;state.captureWaiting=false;$('refreshSourcesBtn').disabled=false;renderChoice();
      for (const button of $('sourcesGrid').querySelectorAll('button')) button.disabled = false;
      renderControls();
    }
  }
}

async function stopCapture(park=false) {
  endPlaySource(park===true);state.fastGame=false;
  state.captureEpoch++;
  cameraPreview.stop();
  releaseCaptureSound();
  stopVisual(state.pendingScreenStream);
  state.pendingScreenStream = null;
  const previous = state.screenStream;
  state.screenStream = null; api.libraryStream?.(false).catch(()=>{});
  state.sharing = false;
  state.shareTitle = '';
  const media = state.media;
  stopVisual(previous);
  const results = await Promise.allSettled([media?.setLocalVisual(null,null,'screen')]);
  if (media !== state.media) return;
  await sendPresence();
  renderControls(); renderStage();
  const failure = results.find(r => r.status === 'rejected');
  if (failure) throw failure.reason;
}

async function populateDevices() {
  let devices;
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { return; }
  for (const [id, kind, saved] of [['micDevice', 'audioinput', settings.micDevice], ['outputDevice', 'audiooutput', settings.outputDevice]]) {
    const select = $(id);
    select.replaceChildren();
    const option = node('option', '', tr('По умолчанию')); option.value = ''; select.append(option);
    for (const [index, device] of devices.filter(d => d.kind === kind && d.deviceId && d.deviceId !== 'default').entries()) {
      const entry = node('option', '', device.label || `${kind === 'audioinput' ? tr('Микрофон') : tr('Устройство вывода')} ${index + 1}`);
      entry.value = device.deviceId; select.append(entry);
    }
    if (saved && ![...select.options].some(o => o.value === saved)) {
      const missing = node('option', '', tr('Ранее выбранное устройство недоступно')); missing.value = saved; select.append(missing);
    }
    select.value = saved;
  }
}

let micCheck;
const previewHint = tr('Скажите несколько слов. Через 4 секунды вы услышите запись в выбранных наушниках или колонках.');
function previewStatus(phase, button, hint) {
  $('testMic').dataset.phase = phase;
  $('testMic').textContent = button;
  $('testHint').textContent = hint;
}
const previewSeconds=4;
function showPreviewTime(check,phase) {
  clearInterval(check.clock);
  const started=performance.now();
  $('testProgress').hidden=false;
  const update=()=>{
    if(micCheck!==check)return;
    const recording=phase==='recording';
    const elapsed=Math.min(previewSeconds,recording?(performance.now()-started)/1000:check.player.currentTime || 0);
    const remaining=Math.ceil(previewSeconds-elapsed);
    const text=(recording?tr('Запись'):tr('Прослушивание'))+' · '+remaining+tr(' с');
    if($('testClock').textContent!==text)$('testClock').textContent=text;
    $('testTimeline').value=elapsed;
  };
  update();check.clock=setInterval(update,100);
}
function stopMicCheck(message = previewHint) {
  const check = micCheck;
  micCheck = null;
  if (check) {
    clearTimeout(check.timer);clearInterval(check.clock);
    if (check.recorder?.state === 'recording') check.recorder.stop();
    releaseTestInput(check);
    if (check.player) {
      check.player.onended = check.player.onerror = null;
      check.player.pause();
      check.unroute?.();
      check.player.removeAttribute('src');
      check.player.load();
    }
    if (check.url) URL.revokeObjectURL(check.url);
    mic.setPreviewPlaying(false, check.player ? 0.20 : 0);
  }
  $('testProgress').hidden=true; $('testTimeline').value=0; $('testClock').textContent='';
  $('testLevel').style.width = '0%';
  $('testLevel').parentElement.setAttribute('aria-valuenow', '0');
  previewStatus('idle', tr('Проверить'), message);
}

function releaseTestInput(check) {
  if (check.tap) { check.tap.close(); check.tap = null; }
  return check.input?.close().catch(errorToast);
}

function updateTestLevel(check, measurement) {
  if (!measurement || micCheck !== check) return;
  const {level, rms, peak, reduction} = measurement;
  const value = Math.round(100 * level);
  $('testLevel').style.width = value + '%';
  $('testLevel').parentElement.setAttribute('aria-valuenow', String(value));
  check.levels.push(rms);
  if (peak >= 0.34 || reduction < -4) check.limited++;
}

function micCheckResult(check) {
  if (!check.levels.length) return tr('Запись почти без звука. Проверьте устройство ввода и громкость микрофона.');
  const sorted = check.levels.sort((a,b) => a - b);
  // The loudest quarter of short windows makes pauses between words less influential.
  const rms = sorted[Math.floor(sorted.length * 0.75)];
  if (rms < 0.001) return tr('Запись почти без звука. Проверьте устройство ввода и громкость микрофона.');
  const db = Math.round(20 * Math.log10(rms));
  const advice = check.limited >= 3 ? tr('Громкие звуки ограничены. Можно убавить усиление.') :
    db < -32 ? tr('Тихая запись. Подвиньте микрофон ближе или увеличьте громкость голоса.') : tr('Уровень записи достаточный.');
  return advice + ' (' + db + ' dBFS)';
}

async function playMicCheck(check, blob) {
  if (check !== micCheck) return;
  try {
    await releaseTestInput(check);
    if (check !== micCheck) return;
    if (!blob || !blob.size) {
      stopMicCheck(tr('Запись оказалась пустой. Запустите проверку ещё раз.'));
      return;
    }
    const player = check.player = new Audio();
    player.volume = settings.roomOutputVolume / 100;
    if (state.session) check.unroute = mixer.routeLocal(player);
    if (!check.unroute && settings.outputDevice) await player.setSinkId(settings.outputDevice);
    if (check !== micCheck) return;
    check.url = URL.createObjectURL(blob);
    player.src = check.url;
    player.onerror = () => { if (micCheck === check) stopMicCheck(tr('Не удалось воспроизвести запись. Проверьте устройство вывода.')); };
    player.onended = () => {
      if (micCheck === check) stopMicCheck(micCheckResult(check));
    };
    previewStatus('playing', tr('Остановить'), tr('Слушайте свой голос.') + (state.session ? tr(' На время воспроизведения микрофон в звонке на паузе.') : ''));
    check.timer = setTimeout(() => {
      if (micCheck === check) stopMicCheck(tr('Воспроизведение остановлено. Проверьте выбранное устройство вывода.'));
    }, 8000);
    await player.play();
    if(micCheck===check)showPreviewTime(check,'playing');
  } catch {
    if (micCheck === check) stopMicCheck(tr('Не удалось воспроизвести запись. Проверьте выбранные наушники или колонки.'));
  }
}

async function toggleMicCheck() {
  if (state.micBusy) return;
  if (micCheck) { stopMicCheck(); return; }
  const check = { levels: [], limited: 0 };
  micCheck = check;
  // The test phrase and speaker playback both remain private during an active call.
  mic.setPreviewPlaying(true);
  previewStatus('opening', tr('Отмена'), tr('Открываем выбранный микрофон…'));
  try {
    let track;
    if (mic.outputTrack && mic.stream?.getAudioTracks()[0]?.readyState === 'live') {
      check.tap = mic.previewTap();
      track = check.tap.track;
    } else {
      check.input = new Microphone({
        onLevel: (_, measurement) => updateTestLevel(check, measurement),
        onEnded() { if (micCheck === check) stopMicCheck(tr('Микрофон отключился. Выберите другое устройство.')); }
      });
      const opened = await check.input.open(settings);
      await opened.releasePrevious();
      if (micCheck !== check) return;
      check.input.setMuted(false);
      showMicProcessing(check.input.stream.getAudioTracks()[0]);
      track = opened.track;
    }
    const recorder = check.recorder = new MediaRecorder(new MediaStream([track]), {audioBitsPerSecond: 96000});
    let blob;
    recorder.ondataavailable = event => { if (micCheck === check) blob = event.data; };
    recorder.onerror = () => { if (micCheck === check) stopMicCheck(tr('Не удалось записать звук. Повторите проверку.')); };
    recorder.onstop = () => {clearInterval(check.clock);playMicCheck(check, blob);};
    recorder.start();
    previewStatus('recording', tr('Отмена'), tr('Говорите. Через 4 секунды вы услышите запись.') + (state.session ? tr(' Микрофон в звонке на паузе.') : ''));
    showPreviewTime(check,'recording');
    check.timer = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, previewSeconds*1000);
    populateDevices().catch(() => {});
  } catch {
    if (micCheck === check) stopMicCheck(tr('Не удалось начать запись. Проверьте микрофон и разрешение на его использование.'));
  }
}
function setSendLevel(role, value) {
  const key=role==='voice'?'micGain':'streamGain';
  const volume=Math.min(volumeLimit(role),Math.max(0,Number(value)||0));
  settings[key]=volume;
  $(key).style.setProperty('--filled',100*volume/volumeLimit(role)+'%');
  if(role==='voice'){mic.setGain(volume);micCheck?.input?.setGain(volume);}
  else state.protectedSound?.setGain(volume);
  for(const id of [key,'own-'+role]){
    if($(id)){$(id).value=String(volume);$(id).setAttribute('aria-valuetext',volume+'%');$(id+'Value').textContent=volume+'%';}
  }
  if(role==='system'){renderPlayerVolume();renderControls();}
  saveSettings();
}
let storageControls;
let adapterControls;
let diagnosticRecorder;
function settingsPane(pane) {
  if(pane!=='voice' && micCheck)stopMicCheck();
  for(const button of document.querySelectorAll('.pref-nav button')){
    const selected=button.dataset.pane===pane;
    button.setAttribute('aria-pressed',String(selected));
    $('pref-'+button.dataset.pane).hidden=!selected;
  }
  if(internet && pane==='profile'){
    internet.render();
    $('profileName').value=internet.name();
  }
  document.querySelector('.pref-content').scrollTop=0;
  if(pane==='storage')storageControls?.refresh();
  if(pane==='controllers'){
    adapterControls?.refresh();
    if($('settingsDialog').open)$('adapterCheck').focus({preventScroll:true});
  }else adapterControls?.stopTest();
  if(pane==='diagnostics')diagnosticRecorder?.refresh();
}
let graphicsState,graphicsPending=false,graphicsRequest=0;
function renderGraphics() {
  const g=graphicsState;if(!g)return;
  state.graphics=g;
  const changed=g.automatic!==g.applied, busy=!!state.session||state.starting;
  $('graphicsAuto').value=g.automatic?'gpu':'cpu';
  $('graphicsAuto').disabled=graphicsPending;
  const available=String(g.encode);
  const label=!g.applied?tr('Кодирование на CPU.'):available.startsWith('enabled')?tr('Аппаратный кодировщик доступен.'):
    /^(disabled|unavailable)/.test(available)?tr('Аппаратное кодирование недоступно. Используется CPU.'):tr('Доступность аппаратного кодировщика пока неизвестна.');
  $('graphicsState').textContent=tr('Сейчас: ')+label;
  $('graphicsNext').hidden=!changed;
  $('graphicsNext').textContent=busy?tr('Выбор сохранён. Он вступит в силу после завершения звонка и перезапуска приложения.'):tr('Выбор сохранён. Для применения перезапустите приложение.');
  $('graphicsRestart').hidden=!changed||busy;
  $('gamePlayback').hidden=!g.canSwitch||!api.restartPlayback;
  $('gamePlaybackTitle').textContent=tr(g.early?'Игровой приём видео включён':'Игровой приём видео');
  $('gamePlaybackInfo').textContent=tr('Сокращает ожидание кадра у гостя для всех входящих видео. При потере пакетов возможны рывки и рассинхрон со звуком.')+
    (busy?' '+tr('Сначала завершите звонок.'):'');
  $('preferPlaybackRow').hidden=!api.preferPlayback;
  $('preferPlayback').checked=!!g.preferEarly;
  $('preferPlayback').disabled=graphicsPending;
  $('preferPlaybackTitle').textContent=tr('Включать игровой приём при запуске LINK');
  $('preferPlaybackHint').textContent=tr(g.preferEarly?'При следующем запуске включится игровой приём.':'При следующем запуске включится обычный приём.');
  $('restartPlayback').disabled=busy||graphicsPending;
  $('restartPlayback').textContent=tr(!g.early?'Перезапустить для игры':g.preferEarly?'Выключить игровой приём и перезапустить':'Перезапустить в обычном режиме');
}
async function refreshGraphics(){
  if(graphicsPending)return;
  const version=++graphicsRequest,g=await api.graphicsStatus();
  if(!graphicsPending&&version===graphicsRequest){graphicsState=g;renderGraphics();}
}
function closeStudio(){
  if($('studioDock').hidden)return;
  tabs.select('chatHeading');
  drawChatPanel();
}
function dismissStudio(){
  closeStudio();setSidebar(false);
  $('studioBtn').focus({preventScroll:true});
}
const inRoom=()=>!!state.session&&!$('roomPage').hidden&&!$('roomPage').closest('.cinema');
function openStudio(){
  if(!inRoom())return;
  if(!$('studioDock').hidden){$('studioTab').focus({preventScroll:true});return;}
  together.pauseForSettings();
  together.close();
  if($('settingsDialog').open)closeDialog('settingsDialog');
  settingsPane('stream');fillSettings();
  tabs.select('studioTab');
  drawChatPanel();
  $('studioDock').scrollTop=0;
  $('studioTab').focus({preventScroll:true});
  renderStudio();refreshGraphics().catch(errorToast);
}
function fillSettings() {
  // Match visual and tab order. Only reorder when entering settings, never
  // under the user's pointer as streams come and go.
  const first=$(!state.sharing&&state.screenViewerId?'studioViewing':'studioSending');
  if(first!==$('pref-stream').firstElementChild)$('pref-stream').prepend(first);
  $('qualityFeedback').textContent=tr('Настройки применяются во время показа.');
  for(const key of ['micGain','streamGain','roomOutputVolume']){
    $(key).value=String(settings[key]);
    $(key).style.setProperty('--filled',100*settings[key]/Number($(key).max)+'%');
    $(key).setAttribute('aria-valuetext',settings[key]+'%');
    $(key+'Value').textContent=settings[key]+'%';
  }
  for (const id of ['echoCancellation', 'noiseSuppression', 'autoGainControl']) $(id).checked = settings[id];
  $('viewHeight').value = String(settings.viewHeight);
  $('playerQuality').value = String(settings.viewHeight);
  fillQualitySettings();
}
function activeShareQuality() {
  const camera=state.captureKind==='camera' ? state.screenStream?.getVideoTracks()[0] : null;
  if(state.fastGame&&state.screenStream){
    const game=state.screenStream.getVideoTracks()[0];
    return quality(captureFormats.get(game)||settings.quality,game?.contentHint||'motion');
  }
  return camera ? quality(captureFormats.get(camera) || '720p30',camera.contentHint || 'motion') : quality();
}
function showAutoBitrate(format) {
  const auto=streamProfile(format,'motion',0);
  $('bitrateSelect').options[0].textContent=tr('Авто · до ')+auto.bitrate/1_000_000+tr(' Мбит/с');
}
function fillQualitySettings() {
  const profile=activeShareQuality();
  $('qualitySelect').value=captureFormat(profile);
  $('shareContent').value=profile.content;
  showAutoBitrate($('qualitySelect').value);
  $('bitrateSelect').value = String(settings.bitrate);
  $('localScreenPreview').value=settings.localScreenPreview;
}
async function openSettings(pane='voice') {
  if(pane==='stream'&&inRoom()){openStudio();return;}
  together.pauseForSettings();
  closeStudio();settingsPane(pane);fillSettings();
  showDialog('settingsDialog');
  if(pane==='controllers')$('adapterCheck').focus({preventScroll:true});
  refreshGraphics().catch(errorToast);
  await populateDevices();
}

const captureFormats=new WeakMap();
const captureFormat=q=>q.height+'p'+q.fps;
let qualityTail=Promise.resolve(),qualityRevision=0;
function applyQuality(id) {
  const camera=state.captureKind==='camera' && state.screenStream?.getVideoTracks()[0];
  if(id==='qualitySelect' && !camera&&!state.fastGame)settings.quality=$('qualitySelect').value;
  if(id==='shareContent' && !camera&&!state.fastGame)settings.content=$('shareContent').value;
  if(id==='bitrateSelect')settings.bitrate=Number($('bitrateSelect').value);
  showAutoBitrate($('qualitySelect').value);
  saveSettings();
  return setLiveQuality(quality($('qualitySelect').value,$('shareContent').value));
}
function setLiveQuality(q) {
  const revision=++qualityRevision;
  const media=state.media,stream=state.screenStream,track=stream?.getVideoTracks()[0];
  const current=()=>revision===qualityRevision && media===state.media && stream===state.screenStream;
  const apply=async()=>{
    if(!current())return;
    let captureLimited=false;
    if(track){
      if(track.contentHint!==q.content)track.contentHint=q.content;
    }
    if(track && captureFormats.get(track)!==captureFormat(q)){
      try{
        const native=nativeGame(track);
        if(native){if(!await native.resize(q))throw Error('capture resize');}
        else await track.applyConstraints(captureConstraints(q));
        captureFormats.set(track,captureFormat(q));
        if(current()&&state.fastGame)await gameCadence(track,q);
      }
      catch{captureLimited=true;}
    }
    if(!current())return;
    await media?.setQuality(q);
    if(!current())return;
    if(state.playToken&&gamePairs.video===track)gamePairs.source(track,q);
    $('qualityFeedback').textContent=captureLimited?tr('Источник сохранил прежний формат захвата. Лимиты отправки обновлены.'):track?tr('Параметры показа обновлены.'):tr('Выбор сохранён для следующего показа.');
    renderStatistics();
  };
  const next=qualityTail.then(apply);qualityTail=next.catch(()=>{});return next;
}

function drawChatPanel(){
  const chat=$('roomSidebar'),toggle=$('togglePanelBtn');
  const visible=!!state.session && (!$('studioDock').hidden||(chatPreference??!compactRoom));
  chat.hidden=!visible;toggle.hidden=!state.session;
  const reading=visible&&!$('roomChat').hidden;
  if(!reading)roomChat.closeTools();
  roomChat.validateTools();
  toggle.setAttribute('aria-expanded',String(reading));
  const label=tr(reading?'Закрыть чат комнаты':'Открыть чат комнаты');
  toggle.title=label;toggle.setAttribute('aria-label',label);
}
function setSidebar(visible){
  chatPreference=visible;
  drawChatPanel();
}

function help(network=false){
  const jabber=internet.account.status!=='signed-out' && !!internet.account.id;
  $('helpFriendText').textContent=tr(jabber?'Отправьте другу свой адрес Jabber или введите его адрес. Получатель может ответить в разделе «Заявки».':'Отправьте другу свою карточку LINK. Когда он вставит её и отправит заявку, вы сможете принять её в разделе «Заявки».');
  $('helpCopyCard').textContent=tr(jabber?'Скопировать адрес':'Скопировать мою карточку');
  $('helpAddCard').textContent=tr(jabber?'Ввести адрес друга':'Вставить карточку друга');
  $('helpTopics').hidden=network;$('helpNetwork').hidden=!network;$('technicalReport').open=false;
  const installation=installationMessage(state.environment?.installation);
  $('installationStatus').hidden=!installation;$('installationStatus').textContent=installation;
  $('networkTitle').textContent=network?tr('Диагностика связи'):tr('Справка LINK');
  showDialog('networkDialog');
  $(network?'helpNetwork':'helpTopics').scrollTop=0;
  if(network){
    renderStatistics();
    $('helpHome').focus({preventScroll:true});
  }else $('helpSearch').focus({preventScroll:true});
}
function openUpdates(){
  showDialog('updatesDialog');
}
function bindUI() {
  action('closeScreenView',closeScreenView);
  action('recoverStreamSound',recoverStreamSound);
  const previewVisibility=()=>{
    // Hide all media immediately. During a control rejoin, only navigation
    // or an explicit stop cancels the pending choice while minimized.
    if(!state.session||$('roomPage').hidden||document.hidden||state.windowHidden)closeScreenView(false);
    else renderStage();
  };
  window.addEventListener('focus',()=>previewWindowFocus(true));
  window.addEventListener('blur',()=>previewWindowFocus(false));
  new MutationObserver(previewVisibility).observe($('roomPage'),{attributes:true,attributeFilter:['hidden']});
  document.addEventListener('visibilitychange',previewVisibility);
  $('watchBuffer').addEventListener('change', () => {
    if (!state.media || !state.selectedPeerId) return;
    state.media.watch(state.selectedPeerId, Number($('watchBuffer').value));
    renderStage();
  });
  for(const id of ['viewHeight','playerQuality'])$(id).addEventListener('change',()=>{
    const height=Number($(id).value);
    if(![0,720,1080,1440].includes(height))return;
    $('viewHeight').value=$('playerQuality').value=String(height);
    settings.viewHeight=height;saveSettings();state.media?.setViewHeight(height);
    if(state.session)renderStage();
  });
  action('linkFriends',()=>{if(internet.account.status==='signed-out'){direct.open(direct.active()?'add':'home');return;}internet.openFriends(true);});
  action('bookNearby',()=>direct.open('near'));
  action('linkHost',async()=>{if(state.session){workspace.navigate('room');return;}if(internet.account.status!=='signed-out')return internet.hub.open('host');if(!direct.active())return direct.open('host');await api.direct({op:'host'});});
  action('startIP',()=>{closeDialog('internetDialog');internet.hub.open('guest');});
  action('createBtn', () => internet.hub.open('host'));
  action('joinBtn', () => internet.hub.open(internet.access.pending?'access':'guest'));
  action('createModeBtn', () => openRoomDialog('host'));
  action('joinModeBtn', () => openRoomDialog('guest'));
  action('roomSubmitBtn', connectRoom);
  $('roomDialog').addEventListener('cancel', e => { if (state.starting) e.preventDefault(); });
  $('roomDialog').addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT' && !state.starting) { e.preventDefault(); connectRoom().catch(errorToast); }
  });
  action('openOfflineUpdate',async()=>{
    const button=$('openOfflineUpdate'),status=$('offlineUpdateStatus');
    button.disabled=true;status.textContent=tr('Выбор и проверка пакета…');
    try{await api.installRelease();status.textContent='';}
    catch(error){status.textContent=errorMessage(error);}
    finally{button.disabled=false;}
  });
  projectUpdates=updateControls($,api,errorMessage);
  action('helpDonate',()=>api.releases({op:'donate'}));
  action('helpOpenUpdates',openUpdates);
  action('releaseRail',openUpdates);
  action('closeUpdatesDialog',()=>closeDialog('updatesDialog'));
  $('shelfOffer').onclick=()=>roomChat.pickFiles();
  $('roomModerated').onchange=()=>state.media?.setRights($('roomModerated').checked).catch(errorToast);
  $('audienceMode').onchange=()=>saveAudience();
  action('micBtn', () => enableMicrophone());
  $('joinWithMic').onchange = () => {
    const checked = $('joinWithMic').checked;
    saveMicPreference(checked ? 'on' : null);
    if (!checked && micRequest?.remembered) {
      revokeRoomMic();renderControls();
    }
  };
  action('deafenBtn', async () => {
    if (!state.session) return;
    await mixer.start();
    state.deafened = !state.deafened; if(state.deafened)internet?.hush();
    mixer.setDeafened(state.deafened);
    renderControls();
    toast(state.deafened ? tr('Входящий звук выключен. Ваш микрофон управляется отдельно.') : tr('Входящий звук включён.'));
  });
  action('shareBtn',()=>openSources('screen'));
  action('cameraBtn',()=>state.sharing&&state.captureKind==='camera'?stopCapture():openSources('camera'));
  action('previewCameraBtn',async()=>{
    $('cameraPreviewError').textContent='';
    if(cameraPreview.stream){cameraPreview.stop();return;}
    try{
      if(await cameraPreview.open($('cameraDevice').value)){
        const stream=cameraPreview.stream,devices=cameraPreview.devices;
        if(!stream||stream!==cameraPreview.stream)return;
        const selected=stream.getVideoTracks()[0]?.getSettings().deviceId;
        state.sources=devices.filter(device=>device.kind==='videoinput').map((device,index)=>({id:device.deviceId,name:device.label||tr('Камера')+' '+(index+1),type:'camera'}));
        $('cameraDevice').replaceChildren(...state.sources.map(source=>{const entry=node('option','',source.name);entry.value=source.id;return entry;}));
        if(state.sources.some(source=>source.id===selected))$('cameraDevice').value=selected;
        renderCameraPreview();
      }
    }catch(error){$('cameraPreviewError').textContent=error.message;}
  });
  $('cameraDevice').addEventListener('change',()=>{cameraPreview.stop();$('cameraPreviewError').textContent='';});
  action('startShare',()=>startCapture(state.sourceChoice));
  function dismissSource(){
    if(state.captureBusy){
      if(!state.captureWaiting)return;
      state.captureAbort?.abort();
    }
    closeDialog('sourceDialog');
  }
  $('sourceDialog').addEventListener('cancel',e=>{if(state.captureBusy){e.preventDefault();dismissSource();}});
  action('stopShareBtn',()=>stopCapture(true));
  action('settingsBtn',()=>openSettings(diagnosticRecorder?.recording()?'diagnostics':'voice'));
  action('playXboxSettings',()=>openSettings('controllers'));
  const retryRoutes=()=>{
    if(!state.session?.internet && !state.session?.usePeerIce)return;
    if(state.session.internet && internet.account.status==='online')internet.account.probe();
    if(state.media)state.media.iceQuery=null;
    for(const ep of state.media?.endpoints.values() || []){state.media.routeChanged(ep,'retry');}
    toast(tr('Повторяем подключение голосовой связи и экрана.'));
  };
  $('relayForm').addEventListener('submit',e=>{
    e.preventDefault();
    try{internet.setRelay($('relayAddress').value,$('relayUser').value,$('relaySecret').value);$('relayForm').reset();
      $('relayFeedback').textContent=tr('TURN добавлен для этого сеанса. Проверяем маршрут.');$('clearRelay').hidden=false;retryRoutes();}
    catch(err){$('relayFeedback').textContent=err.message;}
  });
  action('clearRelay',()=>{internet.setRelay('');$('clearRelay').hidden=true;$('relayFeedback').textContent=tr('Дополнительный TURN отключён.');retryRoutes();});
  action('retryMedia',retryRoutes);
  action('showLinkExecutable',()=>api.internet({op:'show-executable'}));
  $('technicalReport').addEventListener('toggle',()=>{if($('technicalReport').open)renderStatistics();});
  action('helpHome',()=>help());action('helpConnectivity',()=>help(true));
  action('helpCopyCard',async()=>{if(direct.active()){await api.direct({op:'copy'});$('helpCardStatus').textContent=tr('Карточка скопирована. Отправьте её другу лично.');}else if(internet.account.id){await api.copyText(internet.account.id);$('helpCardStatus').textContent=tr('Адрес скопирован.');}else{closeDialog('networkDialog');closeDialog('settingsDialog');direct.open('copy');}});
  action('helpAddCard',()=>{closeDialog('networkDialog');closeDialog('settingsDialog');if(internet.account.id)internet.openFriends(true);else direct.open('add');});
  action('routeHelp',()=>help(true));
  const enableStun=()=>{settings.publicStun=true;$('publicStun').checked=true;saveSettings();renderAvailability();retryRoutes();};
  action('useStun',enableStun);action('stageStun',enableStun);
  $('publicStun').checked=!!settings.publicStun;
  $('publicStun').addEventListener('change',()=>{settings.publicStun=$('publicStun').checked;saveSettings();if(state.session?.internet||state.session?.usePeerIce)retryRoutes();});
  action('networkHelpBtn',()=>{$('helpCardStatus').textContent='';help();});
  action('copyDiagnosticsBtn', async () => {
    await api.copyText(voiceRoomReport());
    toast(tr('Отчёт скопирован.'));
  });
  action('leaveBtn', async () => {
    if (state.session?.role === 'host' && !state.session.groupVoice && state.peers.length > 1 && !await confirmAction(tr('Завершить встречу?'), tr('Вы — создатель. При выходе комната закроется для всех участников.'), tr('Завершить'))) return;
    await disconnectRoom();
  });
  action('copyInviteBtn', () => {
    if (state.session?.internet) { internet.hub.open('invite'); return; }
    if(state.session?.direct && direct.active()){workspace.invite();return;}
    if (!state.session?.invite) return;
    $('inviteOutput').value = state.session.invite; showDialog('inviteDialog');
  });
  action('inviteCopyBtn', async () => { await api.copyText($('inviteOutput').value); toast(tr('Приглашение скопировано. Отправьте его другу лично.')); });
  action('inviteDoneBtn', () => closeDialog('inviteDialog'));
  $('sourceDialog').addEventListener('close', () => {
    if ($('sourceDialog').open) return;
    state.assistChoice=null;
    cameraPreview.stop();
    state.sourceListRequest++;
    state.sources = [];
    state.sourceChoice = null;
    $('sourcesGrid').replaceChildren();
  });
  action('closeSourceDialog',dismissSource);
  for (const name of ['Room', 'Network']) action(`close${name}Dialog`, () => closeDialog(`${name.toLowerCase()}Dialog`));
  action('closeSettingsDialog',()=>$('studioDock').hidden?closeDialog('settingsDialog'):dismissStudio());
  for (const [id, type] of [['screenTabBtn','screen'], ['windowTabBtn','window'],['cameraTabBtn','camera']]) {
    action(id, () => {
      if (state.sourceType === type) return;
      state.sourceType = type;
      $('audioScope').value='application';
      return refreshSources();
    });
  }
  $('audioScope').addEventListener('change',renderSoundChoice);
  action('refreshSourcesBtn', refreshSources);
  action('playerMute',()=>{
    const p=state.peers.find(peer=>peer.sharing&&peer.id===state.selectedPeerId);
    if(!p||p.id===state.session?.selfId||$('playerVolumeBox').hidden)return;
    soundNotice();
    mix.set(p.id,'system',{muted:!mixer.getSetting(p.id,'system').muted},true);
  });
  for(const event of ['input','change'])$('playerVolume').addEventListener(event,()=>{
    soundNotice();
    const p=state.peers.find(peer=>peer.sharing && peer.id===state.selectedPeerId);
    if(!p)return;
    if(p.id===state.session.selfId)setSendLevel('system',$('playerVolume').value);
    else mix.set(p.id,'system',{volume:Number($('playerVolume').value)},event==='change');
  });
  action('studioBtn',()=>{if($('studioDock').hidden)openStudio();else dismissStudio();});
  action('togglePanelBtn',()=>{
    if($('roomChat').hidden)together.chat();
    else setSidebar($('roomSidebar').hidden);
    if(compactRoom&&!$('roomSidebar').hidden)($('chatInput').disabled?$('closeRoomChat'):$('chatInput')).focus({preventScroll:true});
  });
  bindPlayerControls($('streamStage'),$('playerBar'),$('fullscreenBtn'),$('exitPlayer'),errorToast,{gameSurface:$('playSurface'),gameToggle:$('playFullscreen'),pin:$('pinPlayer'),pinned:settings.playerPinned,savePin:value=>{settings.playerPinned=value;saveSettings();}});
  $('graphicsDetails').addEventListener('toggle',()=>{if($('graphicsDetails').open)refreshGraphics().catch(errorToast);});
  $('graphicsAuto').addEventListener('change',async()=>{
    if(graphicsPending)return;
    const choice=$('graphicsAuto').value==='gpu';
    ++graphicsRequest;graphicsPending=true;$('graphicsAuto').disabled=true;
    try{graphicsState=await api.saveGraphics(choice);}catch(e){errorToast(e);}
    finally{graphicsPending=false;renderGraphics();$('graphicsAuto').disabled=false;}
  });
  $('preferPlayback').addEventListener('change',async()=>{
    if(!graphicsState?.canSwitch||!api.preferPlayback||graphicsPending)return;
    const value=$('preferPlayback').checked;
    ++graphicsRequest;graphicsPending=true;renderGraphics();
    try{graphicsState=await api.preferPlayback(value);}catch(e){errorToast(e);}
    finally{graphicsPending=false;renderGraphics();}
  });
  action('graphicsRestart',()=>api.restartGraphics());
  action('restartPlayback',async()=>{
    if(!graphicsState?.canSwitch||graphicsPending||state.session||state.starting)return;
    $('restartPlayback').disabled=true;
    try{await api.restartPlayback(!graphicsState.early);}
    finally{renderGraphics();}
  });
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&!e.defaultPrevented&&!document.fullscreenElement&&!$('studioDock').hidden&&!document.querySelector('dialog:modal')&&!e.target.closest?.('option')){
      dismissStudio();e.preventDefault();
    }
  });
  const closeChat=()=>{together.close();setSidebar(false);$('togglePanelBtn').focus({preventScroll:true});};
  $('closeRoomChat').onclick=closeChat;
  $('roomSidebar').addEventListener('keydown',event=>{
    if(event.key==='Escape'&&$('studioDock').hidden&&!event.defaultPrevented && !event.target.closest('details[open]')){event.preventDefault();closeChat();}
  });
  new ResizeObserver(([entry])=>{
    const width=entry.contentRect.width;
    if(width>0){
      compactRoom=width<680;
      $('roomPage').classList.toggle('compact-room',compactRoom);
      drawChatPanel();
    }
  }).observe($('roomPage'));
  for(const [id,role] of [['micGain','voice'],['streamGain','system']]){
    $(id).addEventListener('input',()=>setSendLevel(role,$(id).value));
  }
  for(const button of document.querySelectorAll('.pref-nav button')){
    button.addEventListener('click',()=>button.dataset.pane==='stream'&&inRoom()?openStudio():settingsPane(button.dataset.pane));
  }
  action('profileBtn',()=>openSettings('profile'));
  action('settingsLogin',()=>{closeDialog('settingsDialog');internet.picker(true);});
  action('openConnectionSettings',()=>openSettings('connection'));
  action('testMic',toggleMicCheck);
  $('roomOutputVolume').oninput=()=>{
    settings.roomOutputVolume=$('roomOutputVolume').valueAsNumber;
    $('roomOutputVolumeValue').textContent=settings.roomOutputVolume+'%';
    $('roomOutputVolume').style.setProperty('--filled',settings.roomOutputVolume+'%');
    $('roomOutputVolume').setAttribute('aria-valuetext',settings.roomOutputVolume+'%');
    mixer.setRoomVolume(settings.roomOutputVolume);
    if(micCheck?.player)micCheck.player.volume=settings.roomOutputVolume/100;
  };
  $('roomOutputVolume').onchange=()=>{
    saveSettings();api.flushLocalPreferences?.().catch(errorToast);
  };
  $('settingsDialog').addEventListener('close',()=>{
    if($('settingsDialog').open)return;
    stopMicCheck();
  });
  document.addEventListener('visibilitychange',()=>{if(document.hidden && micCheck)stopMicCheck();});
  for (const id of ['echoCancellation', 'noiseSuppression', 'autoGainControl', 'micDevice']) $(id).addEventListener('change', () => {
    if(micCheck)stopMicCheck(tr('Настройки изменились. Запустите проверку ещё раз.'));
    showMicProcessing(null);
    settings[id] = id === 'micDevice' ? $(id).value : $(id).checked;
    saveSettings();
    if (mic.outputTrack) enableMicrophone(true).catch(errorToast);
  });
  $('outputDevice').addEventListener('change', async () => {
    if (micCheck) stopMicCheck(tr('Устройство вывода изменилось. Запустите проверку ещё раз.'));
    const old = settings.outputDevice;
    try {
      await mixer.setOutput($('outputDevice').value);
      settings.outputDevice = $('outputDevice').value;
      saveSettings();
    } catch (error) { $('outputDevice').value = old; errorToast(error); }
  });
  for (const id of ['qualitySelect', 'bitrateSelect','shareContent']) $(id).addEventListener('change', () => applyQuality(id).catch(errorToast));
  $('localScreenPreview').addEventListener('change',()=>{
    settings.localScreenPreview=localPreviewMode($('localScreenPreview').value);saveSettings();
    if(state.session)renderStage();
  });
  action('resumeLocalPreview',()=>{
    settings.localScreenPreview='always';saveSettings();fillQualitySettings();
    if(state.session)renderStage();
  });
  document.addEventListener('keydown', e => {
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyM' && state.session) { e.preventDefault(); enableMicrophone().catch(errorToast); }
  });
  navigator.mediaDevices.addEventListener('devicechange', () => populateDevices().catch(() => {}));
}

async function init() {
  if (!api) {
    $('statusText').textContent = tr('Нужно настольное приложение');
    $('connectionHint').textContent = tr('Запустите CRAFTCODE-LINK.exe. Этот HTML не является самостоятельной браузерной версией.');
    $('createBtn').disabled = $('joinBtn').disabled = true;
    return;
  }
  localizeStatic(document);
  bindAudioOutputControls({mixer,storage:localStorage,voice:$('voiceOutputCeiling'),stream:$('streamOutputCeiling'),reset:$('resetOutputCeilings')});
  const refreshAppearance=bindProfileAppearance({$,api,direct:()=>direct,onError:errorToast});
  const welcome=bindProfileWelcome({$,storage:localStorage,openProfile:()=>openSettings('profile'),openGuide:()=>$('helpTutorial').click(),flush:()=>api.flushLocalPreferences?.().catch(errorToast)});
  bindUI();
  bindSettingsNavigation($);
  storageControls=bindStorageControls($,api);
  adapterControls=bindPlayAdapter($,api,()=>!!(state.session||state.starting));
  diagnosticRecorder=bindDiagnosticRecorder($,api,confirmAction);
  const guide=bindHelpCenter({$,showDialog,closeDialog});
  action('supportUpdates',openUpdates);
  action('supportNetwork',()=>help(true));
  action('supportHelp',()=>help());
  action('gameLearn',()=>{help();guide.openArticle('lan');});
  function changeLanguage(value){
    if(!['ru','en'].includes(value))return;
    localStorage.setItem('craftcode.language',value);
    api.setLanguage(value).then(()=>{
      $('displayLanguage').value=$('introLanguage').value=value;
      if(value===language){$('languageNote').hidden=true;return;}
      const active=state.session||state.starting||micCheck||direct?.raw().incoming||direct?.raw().outgoing||
        internet?.room.pending||internet?.room.joining||internet?.room.outgoing||internet?.access.pending||internet?.account.status!=='signed-out';
      if(active){$('languageNote').hidden=false;$('languageNote').textContent=tr('Язык изменится при следующем запуске. Текущий звонок и вход в аккаунт сохраняются.');return;}
      return api.applyLanguage();
    }).catch(errorToast);
  }
  for(const id of ['displayLanguage','introLanguage']){$(id).value=localStorage.getItem('craftcode.language')||language;$(id).onchange=()=>changeLanguage($(id).value);}

  const notices=requestNotices({$,quiet:()=>settings.dnd||streamerPrivacyActive(),
    ring:(source,person)=>api.internet({op:'ring',kind:'friend-'+source,id:person.id,name:person.name}).catch(()=>{}),
    clearBalloon:source=>api.internet({op:'clear-request-notice',source}).catch(()=>{}),
    answer:async({source,id},yes)=>{
      if(source==='direct'){
        await api.direct({op:'answer',id,yes});await direct.sync();
      }else{await internet.account.answer(id,yes);internet.render();}
    },onError:errorToast});
  dismissRequests=notices.dismiss;
  const notifyRequests=notices.update;
  function contactMenu(label,buttons,details=[]){
    $('contactActionsTitle').textContent=label;$('contactChoices').replaceChildren(...details,...buttons);
    for(const button of buttons)button.addEventListener('click',()=>closeDialog('contactActions'),{once:true,capture:true});
    showDialog('contactActions');
  }
  action('closeContactActions',()=>closeDialog('contactActions'));
  function identityChanged(){
    if(!direct||!internet)return;
    if(state.session?.direct && state.session.role==='host')drawAudience();
    const local=direct.active(),account=internet.account,jabber=account.status!=='signed-out'&&!!account.id;
    const owner=micProfile();
    if(owner!==state.recoveryOwner){state.lastCallRecovery=null;state.recoveryOwner=owner;state.routeTimeline=null;state.routeRevision=0;}
    const discovery=direct.raw();
    if((state.session?.direct||state.session?.groupVoice)&&state.routeTimeline&&Number.isSafeInteger(discovery?.routeEventRevision)&&
      discovery.routeEventRevision!==state.routeRevision){
      state.routeRevision=discovery.routeEventRevision;
      if(['soft','hard'].includes(discovery.lastRouteChangeKind)){
        state.routeTimeline.add({phase:'dht-refresh-'+discovery.lastRouteChangeKind,reason:discovery.lastRouteChangeReason});
        // A public-route change may arrive without any new NIC. Probe the
        // current media route too; the per-endpoint observer coalesces hints.
        gamePairs.checkRoute();
        for(const ep of state.media?.endpoints.values()||[])state.media.checkRoute(ep);
      }
    }
    if (roomMic.pending && roomMic.pending.owner !== owner) roomMic.pending=null;
    if ((micRequest || mic.outputTrack) && captureOwner !== owner) revokeRoomMic();
    drawMicPreference();
    if(jabber&&settings.identityMode!=='jabber'){settings.identityMode='jabber';saveSettings();}
    const label=local?direct.name():jabber?internet.name():tr('Войти');
    workspace?.schedule();
    $('profileLabel').textContent=label;paintAvatar($('profileAvatar'),local||jabber?label:tr('Я'),local?direct.raw().me?.avatar:null);
    refreshAppearance();welcome(local?direct.raw().me:null);if(state.session)portraits.sync();
    $('profileBtn').title=local?tr('Профиль LINK · ')+label:jabber?'Jabber · '+account.id:tr('Мой профиль');
    $('identitySummary').textContent=local?tr('Вы вошли в LINK · ')+label:jabber?tr('Аккаунт Jabber · ')+account.id:tr('Вы не вошли в профиль');
    $('linkSessionActions').hidden=!local;$('settingsGuest').hidden=local||jabber;$('settingsIdentity').hidden=local||!jabber;
    $('settingsDirect').hidden=local||jabber;$('settingsDirect').textContent=tr(direct.raw().me?'Войти в профиль LINK':'Создать профиль LINK');
    const locked=!!(state.session||state.starting||direct.raw().incoming||direct.raw().outgoing||internet.room.pending||internet.room.outgoing||internet.access.pending);
    $('linkLogout').disabled=$('changeMethod').disabled=locked;
  }
  async function setMethod(next){
    await api.direct({op:'session',active:next==='link'});
    settings.identityMode=next;saveSettings();
  }
  async function switchFromLink(jabber=false,signOut=false){
    if(state.session||state.starting||direct.raw().incoming||direct.raw().outgoing){toast(tr('Для смены профиля завершите звонок.'));return;}
    if(direct.active()&&!await confirmAction(signOut?tr('Выйти из LINK?'):tr('Сменить способ входа?'),tr('Профиль и друзья сохранятся на этом ПК. До следующего входа звонки LINK поступать не будут.'),signOut?tr('Выйти'):tr('Продолжить')))return;
    await setMethod('signed-out');await direct.sync();closeDialog('settingsDialog');closeDialog('directDialog');
    if(!signOut)internet.picker(jabber);else toast(tr('Вы вышли из LINK. Профиль сохранён на этом ПК.'));
  }
  refreshIdentity=identityChanged;
  action('changeMethod',()=>switchFromLink());action('linkLogout',()=>switchFromLink(false,true));
  internet=internetPanel({showRequests:()=>workspace.navigate('requests'),routeCue: sound => state.session && mixer.routeLocal(sound),localActive:()=>direct?.active(),switchFromLink,identityChanged,notifyRequests,contactMenu,api,$,node,showDialog,closeDialog,confirmAction,action,state,settings,saveSettings,connect:connectRoom,disconnect:disconnectRoom,openManual:openRoomDialog,
    event:e=>{if(!state.ready){if(state.starting)state.queuedEvents.push(e);}else if(state.session?.internet)enqueueEvent(e);},errorToast,toast,connectionChanged:renderAvailability});
  direct=directPanel({openChat:id=>workspace.openChat(id),showProfile:()=>openSettings('profile'),showFriends:filter=>workspace.showFriends(filter),showRequests:id=>workspace.showRequests(id),setMethod,identityChanged,inviteFriends:()=>workspace.invite(),notifyRequests,contactMenu,disconnect:disconnectRoom,api,$,state,settings,saveSettings,connect:connectRoom,internet:()=>internet,node,showDialog,closeDialog,confirmAction,toast});
  workspace=createWorkspace({$, state, settings, saveSettings, direct, internet, composer, libraryTogether, closeStudio, openSettings, confirmAction, action, actionError:errorToast, openGroupVoice, removeRequest:async(c,local)=>{
    try{
      if(local){await direct.confirmContactChange(c,'cancel-request');return;}
      if(!await confirmAction(tr('Убрать отправленную заявку?'),c.name+' · '+tr('Друг мог уже получить уведомление.'),tr('Убрать из списка')))return;
      if(internet.account.status==='online' && !internet.account.mutual(c.id))await internet.account.remove(c.id);
    }catch(e){errorToast(e);}
  },copyCard:async()=>{
    if(direct.active()){await api.direct({op:'copy'});toast(tr('Карточка скопирована. Отправьте её другу лично.'));}
    else if(internet.account.id){await api.copyText(internet.account.id);toast(tr('Адрес скопирован.'));}
  }});
  $('strictProxy').addEventListener('change',()=>api.direct({op:'policy',strict:!!settings.proxyOnly,dnd:settings.dnd}).then(()=>direct.sync()).catch(errorToast));
  $('systemNotices').checked=settings.systemNotices!==false;
  $('systemNotices').onchange=()=>{settings.systemNotices=$('systemNotices').checked;saveSettings();renderControls();};
  for(const id of ['hideNoticeNames','streamerPrivacy']){
    $(id).checked=settings[id]===true;
    $(id).onchange=()=>{settings[id]=$(id).checked;saveSettings();renderControls();};
  }
  $('dnd').checked=settings.dnd;
  $('dnd').addEventListener('change',async()=>{
    settings.dnd=$('dnd').checked;saveSettings();renderControls();
    internet.account.syncActivity(internet.access.update());
    if(settings.dnd){notices.dismiss();api.internet({op:'clear-request-notice'}).catch(()=>{});internet.hush();if(internet.room.pending&&!internet.room.pending.accepted)internet.room.decline('busy');
      if(['intro','knock'].includes(internet.access.pending?.type))internet.access.cancel('busy');api.internet({op:'end-ring'}).catch(()=>{});}
    try{await api.direct({op:'policy',strict:!!settings.proxyOnly,dnd:settings.dnd});await direct.sync();}catch(e){errorToast(e);}
  });
  api.onEvent(event => {
    if(event.type==='file-check'){showFileCheck(event,api);return;}
    if(event.type==='board-updated'){helpBoard.refresh(true);return;}
    if(event.type==='diagnostics-sample'){
      try{
        const sample=state.session&&diagnosticMediaSample(state,stagePresentation(),Date.now(),gameReception(),gamePairs.transmission());
        if(sample)void api.diagnosticMedia({ticket:event.ticket,sample}).catch(()=>{});
      }catch{} // A failed observation must never interrupt a call.
      return;
    }
    if(event.type==='play-adapter-progress'){adapterControls?.progress(event);return;}
    if(event.type==='play-pair'){gamePairs.handle(event);return;}
    if(event.type==='play-packet'){
      if(event.pairId){
        if(!gamePairs.send(event))void api.play({op:'pairClose',peer:event.peer,id:event.pairId}).catch(()=>{});
        return;
      }
      if(!state.media?.sendPlay(event))together.wire({op:'drop',peer:event.peer,channel:event.channel});
      return;
    }
    if(event.type==='play-retired'){
      if(state.playPicking&&$('sourceDialog').open)closeDialog('sourceDialog');
      if(state.playPicking&&state.captureBusy)state.captureAbort?.abort();
      if(state.playToken||state.captureBusy&&state.playPicking&&event.token)void stopCapture().catch(errorToast);
      return;
    }
    if(event.type==='play-toggle'){together.cover.toggle();return;}
    if(event.type==='play-launch'){
      if(!state.session?.direct||state.session.groupVoice||together.role()!==event.role||state.controlLost||state.captureBusy)return;
      if(document.querySelector('dialog[open]:not(#playDialog)'))return;
      workspace.navigate('room');together.cover.open();return;
    }
    if(event.type==='play-dot'){gameView.point(event);return;}
    if(event.type==='play-status'){gameView.status(event.snapshot);together.changed(event.snapshot);return;}
    if(event.type==='release-updated'){projectUpdates?.draw(event.state);return;}
    if(event.type==='tray-update'){openUpdates();return;}
    if(event.type==='release-offer'){
      if(!settings.dnd&&!state.session&&!document.fullscreenElement)
        passiveToast(tr('Доступна версия')+' '+event.version,openUpdates,'Открыть обновления');
      return;
    }
    if(event.type==='window-hidden'){state.windowHidden=true;composer.stopCapture();cameraPreview.stop();closeScreenView(false);return;}
    if(event.type==='window-visible'){state.windowHidden=false;if(state.session)renderStage();return;}
    if(event.type==='window-blurred'){previewWindowFocus(false);return;}
    if(event.type==='window-restored'){passiveToast(tr('Окно LINK восстановлено. При необходимости подключитесь к звонку или игре заново.'));return;}
    if(event.type==='window-focused'){if(state.windowHidden){state.windowHidden=false;if(state.session)renderStage();}previewWindowFocus(true);workspace.windowFocused();return;}
    if(event.type==='tray-game'){void direct.sync().then(()=>workspace.openGameNotice(event.id)).catch(errorToast);return;}
    if(event.type==='tray-chat'){
      void direct.sync().then(()=>{
        const data=direct.raw();
        if(direct.active() && data.me.id===event.profile && data.friends.some(f=>f.id===event.id && f.state==='friend'))workspace.openChat(event.id);
      }).catch(errorToast);
      return;
    }
    if(event.type==='game-notice'){passiveToast(event.name+' · '+event.text);return;}
    if(event.type==='game-invited'||event.type==='game-requested'){
      const request=event.type==='game-requested';
      if(!settings.dnd&&document.hasFocus()&&!document.fullscreenElement)passiveToast(event.name+' · '+tr(request?'Просится в игровую LAN':'Приглашение в игровую LAN'),()=>workspace.openGameNotice(event.id),request?'Открыть заявку':'Открыть приглашение');
      return;
    }
    if(event.type==='game-ended')return;
    if(event.type==='tray-requests'){
      workspace.navigate('requests',!document.querySelector('dialog:modal'));
      notices.revealPending();return;
    }
    if(event.type==='graphics-updated'){if($('settingsDialog').open||!$('studioDock').hidden)refreshGraphics().catch(errorToast);return;}
    if(event.type==='direct-chat-updated')workspace.chatChanged(event);
    if(direct.handle(event))return;
    if (!state.ready) { if (state.starting) state.queuedEvents.push(event); return; }
    enqueueEvent(event);
  });
  // Apply local notification privacy before starting profile discovery.
  await syncTrayState();
  await api.direct({op:'policy',strict:!!settings.proxyOnly,dnd:settings.dnd,paused:['signed-out','jabber'].includes(settings.identityMode)});
  await projectUpdates?.refresh();
  await direct.sync().catch(errorToast);
  if(direct.active()&&settings.identityMode==='auto'){settings.identityMode='link';saveSettings();}
  if(!direct.active())await internet.start();
  identityChanged();
  state.environment = await api.environment();
  if(state.environment.installation?.status==='mismatch')toast(installationMessage(state.environment.installation),true);
  const windows=state.environment.platform==='win32';
  $('captureBorderInfo').hidden=!windows;
  $('systemNoticesRow').hidden=$('hideNoticeNames').closest('.switch-row').hidden=!windows;
  const supported=windows && Number(state.environment.osRelease.split('.')[2])>=20348;
  $('borderSettings').hidden=!supported;
  $('captureBorderHint').textContent=tr(supported?'Цветная рамка отмечает окно, которое вы показываете. Windows управляет разрешением на захват без рамки. В этой версии LINK рамка может остаться включённой.':'Цветная рамка отмечает окно, которое вы показываете. Эта версия Windows сохраняет рамку на время показа.');
  action('borderSettings',()=>api.openBorderSettings());
  await refreshGraphics().catch(errorToast);
  renderAll();
  if(state.environment.gamepadKit===true){
    adapterControls.useLocalKit();
    if(state.environment.setupGamepad===true&&!inRoom())await openSettings('controllers');
  }
}

init().catch(errorToast);
