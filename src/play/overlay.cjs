'use strict';
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {randomUUID}=require('node:crypto');
const {assignment,grantable}=require('./protocol.cjs');
const {watchGame,availableSeats}=require('./device.cjs');

const page=pathToFileURL(path.join(__dirname,'overlay.html')).href;
const label=value=>String(value||'').replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,'').slice(0,64);

// Each panel handles one local game selection. Never pass profile IDs,
// addresses, grant IDs, device details or handles into its web contents.
function panelModel({lobby,read,options,offer,revoke,dismiss,allow,launcher,openRoom,panelMarker,canType},seats){
  const refs=new Map();
  let actions=new Map();
  function render(){
    const snapshot=read(),roster=lobby.roster();
    if(!snapshot||(!snapshot.sharing&&!launcher)||!roster)return null;
    const phase=snapshot.game?.phase;
    const owner=['live','joined'].includes(phase)&&snapshot.peers.find(p=>p.peer===snapshot.game.peer&&
      (phase==='live'||p.direct&&p.gameRole==='guest')&&roster.names.has(p.peer));
    const role=phase==='local'?(launcher||'host'):owner&&['guest','host'].includes(owner.gameRole)?owner.gameRole:'viewer';
    const roomGuest=phase==='live'?role==='host':launcher==='guest';
    const canInvite=!roomGuest&&roster.canInvite!==false&&typeof lobby.invite==='function';
    const next=new Map(),used=new Set();
    function key(id,action){
      used.add(id);
      if(!refs.has(id))refs.set(id,randomUUID());
      const ref=refs.get(id);next.set(ref,action);return ref;
    }
    const players=[],friends=[],connections=[],linked=new Map();
    // In the launcher a guest sees only their own preference for the
    // current game host. Viewing it never enables a management command.
    let ownRequest=null;
    if(launcher&&role==='guest'){
      const hosts=phase==='local'?snapshot.peers.filter(s=>!s.direct&&s.gameRole==='guest'):[owner];
      const target=hosts.length===1&&hosts[0];
      if(target&&!target.grant&&roster.names.has(target.peer)&&target.request){
        const {slot,mode}=target.request;
        if(assignment(mode,slot))ownRequest={slot,mode};
      }
    }
    if(phase==='live'&&role==='host'){
      for(const row of snapshot.pairs||[]){
        if(row.host!==true||!row.key||row.peer===owner.peer||!roster.names.has(row.peer))continue;
        if(row.phase==='linked')linked.set(row.peer,row.key);
        if(row.phase!=='incoming')continue;
        // A request to connect is not a request for a seat. Its opaque
        // reference opens the room, never the input assignment controls.
        const id=key(JSON.stringify(['connect',owner.channel,row.peer,row.key]),{review:true});
        connections.push({id,name:label(roster.names.get(row.peer))});
      }
    }
    const hostPeers=snapshot.peers.filter(s=>s.gameRole==='host');
    const exclusive=hostPeers.some(s=>s.grant&&!s.sharedTurn);
    const shared=hostPeers.some(s=>s.allowed||s.sharedTurn);
    const reserved=snapshot.recovering?.some(s=>s.role==='host');
    const config=role==='host'&&!launcher&&seats==='turn'&&canType?.()&&options?
      key(JSON.stringify(['options',snapshot.namedCursor,snapshot.quickSeats]),{config:true}):null;
    for(const s of snapshot.peers){
      if(!roster.names.has(s.peer))continue;
      // The room creator can delegate the game to exactly one direct peer.
      // Refresh references on ownership, proposal and request changes.
      const managed=role==='host'&&s.gameRole==='host'&&(s.direct?linked.has(s.peer):phase==='local'||owner===s);
      const proposed=managed&&phase==='local'&&s.proposed===true&&!!s.bid;
      const typing=managed&&!launcher&&!shared&&seats==='turn'&&!s.grant&&s.seatRequests===true&&s.commands===true&&canType?.()===true;
      const turns=managed&&!launcher&&seats==='turn'&&!exclusive&&typeof allow==='function'&&s.turns===true;
      const allowed=turns&&s.allowed===true;
      // Bind each checkbox to its displayed value. A stale event must never
      // undo a revocation, affect a replacement channel or grant typing.
      const id=key(JSON.stringify(['seat',s.peer,s.channel,phase,managed,s.gameRole,s.grant,s.request?.id,s.suggested,reserved,s.bid,proposed,s.seatPending,linked.get(s.peer),typing,turns,allowed,shared]),{s,managed,proposed,typing,turns,allowed,shared,reserved});
      const request=managed&&s.request?{slot:s.request.slot,mode:s.request.mode}:null;
      players.push({id,name:label(roster.names.get(s.peer)),managed,proposed,request,
        ...(managed&&s.suggested&&{suggested:s.suggested}),
        ...(allowed&&s.turnSlot&&{turnSlot:s.turnSlot}),
        ...(turns&&{turns:true,allowed,sharedTurn:allowed&&s.sharedTurn===true}),
        ...(typing&&{typing:true}),...(managed&&s.xbox===true&&{xbox:true}),
        ...(managed&&s.mode==='xbox'&&Number.isInteger(s.xboxIndex)&&s.xboxIndex>=0&&s.xboxIndex<4&&{xboxIndex:s.xboxIndex}),
        ...(managed&&s.text&&{text:true}),...(managed&&s.textBlocked&&{textBlocked:true}),
        seatPending:managed&&s.seatPending===true,
        phase:managed?s.phase:'watch',slot:managed?s.slot:0,mode:managed?s.mode:'',
        stalled:managed&&s.cause==='network',responseMs:managed?s.responseMs:null});
    }
    if(canInvite)for(const f of roster.friends){
      friends.push({id:key('invite/'+f.id,{friend:f.id}),name:label(f.name),sent:roster.invited===f.id});
    }
    const mark=panelMarker?.();
    const marker=mark?key(JSON.stringify(['marker',mark.id]),{mark:mark.add}):null;
    const details=!launcher&&role==='host'&&openRoom?key(JSON.stringify(['details',phase,owner?.channel]),{review:true}):null;
    for(const id of refs.keys())if(!used.has(id))refs.delete(id);
    actions=next;
    return {...(config&&{config,quickSeats:!!snapshot.quickSeats,namedCursor:!!snapshot.namedCursor}),
      ...(role==='host'&&reserved&&{reserved:true}),...(details&&{details}),...(marker&&{marker}),...(seats==='privilege'&&{higherPrivileges:true}),...(shared&&role==='host'&&!launcher&&{shared:true}),players,friends,connections,launcher,role,phase,ownRequest,canInvite,busy:roster.busy,
      en:require('../native-language.cjs').current==='en'};
  }
  function command(action){
    if(!action||typeof action!=='object'||Array.isArray(action)||!render())return false;
    const item=actions.get(action.id);
    if(action.op==='options')return !!item?.config&&Object.keys(action).length===4&&
      typeof action.named==='boolean'&&typeof action.quick==='boolean'&&options(action.named,action.quick)===true;
    if(action.op==='marker')return !!item?.mark&&Object.keys(action).length===2&&item.mark()===true;
    if(action.op==='openRoom'){
      // Navigation only. Never approve a game or start capture in this process.
      const allowed=Object.hasOwn(action,'id')?(item?.proposed||item?.review)&&Object.keys(action).length===2:
        !!launcher&&Object.keys(action).length===1;
      return !!allowed&&openRoom?.()===true;
    }
    // The pre-game panel has no window, device or grant capability.
    if(!item)return false;
    if(action.op==='invite'&&item.friend&&Object.keys(action).length===2)return lobby.invite(item.friend);
    if(launcher||!item.managed)return false;
    const s=item.s;
    if(!s)return false;
    if(action.op==='revoke'&&s.grant&&Object.keys(action).length===2){revoke(s.peer,s.grant);return true;}
    if(action.op==='dismiss'&&s.request&&Object.keys(action).length===2)return !!dismiss?.(s.peer,s.channel,s.request.id);
    if(action.op==='allow'){
      if(!item.turns||Object.keys(action).length!==3||action.allowed!==!item.allowed||
          (action.allowed&&(s.seatPending||s.grant)))return false;
      return allow(s.peer,s.channel,action.allowed);
    }
    const {mode,slot}=action;
    const typing=Object.hasOwn(action,'text');
    // The full LINK window owns the separate XInput consent and bus probe.
    if(seats!=='turn'||item.reserved||item.shared||action.op!=='offer'||s.seatPending||s.grant||!['actions','pointer','both'].includes(mode)||
      !grantable(mode,slot)||Object.keys(action).length!==(typing?5:4))return false;
    if(typing)return action.text===true&&mode==='both'&&item.typing&&offer(s.peer,s.channel,mode,slot,s.request?.id,true);
    return s.request?offer(s.peer,s.channel,mode,slot,s.request.id):offer(s.peer,s.channel,mode,slot);
  }
  return {render,command};
}

function createOverlay(options,watch=watchGame,{electron,probe=availableSeats}={}){
  const {target,lobby,status,launcher}=options;
  if(!lobby)return null;
  const {BrowserWindow,screen}=electron||require('electron');
  let opening=false,win=null,rect=null,closed=false,timer=null,generation=0,checking=null;
  let suspended=false,restorePanel=null,left=false,monitor=null;
  const cursor=require('./cursor.cjs').cursorWindow({BrowserWindow,screen,area:()=>!closed&&!win&&!opening&&rect});
  function hide(){
    cursor.clear();
    suspended=false;restorePanel=null;
    generation++;opening=false;
    checking?.abort();checking=null;
    clearInterval(timer);timer=null;
    const old=win;win=null;monitor=null;
    if(old&&!old.isDestroyed())old.destroy();
  }
  function position(){
    const [x,y,width,height]=rect;
    monitor=launcher?screen.getDisplayNearestPoint(screen.getCursorScreenPoint()):
      screen.getDisplayMatching(screen.screenToDipRect(null,{x,y,width,height}));
    return monitor.bounds;
  }
  async function show(ticket){
    const request=new AbortController();checking=request;
    const result=launcher?'turn':await probe(target,request.signal);
    const seats=result==='turn-chrome'?'turn':result;
    if(checking===request)checking=null;
    if(ticket!==generation||!rect||closed)return;
    if(seats==='view-only'){rect=null;hide();status('view-only');return;}
    if(seats!=='turn'&&seats!=='privilege'){status('unavailable');return;}
    const model=panelModel(options,seats);
    if(!model.render()){if(launcher)hide();return;}
    const current=new BrowserWindow({...position(),show:false,focusable:false,frame:false,resizable:false,
      minimizable:false,maximizable:false,fullscreenable:false,alwaysOnTop:true,skipTaskbar:true,
      transparent:true,hasShadow:false,backgroundColor:'#00000000',title:'LINK · Play',
      webPreferences:{partition:'link-play-overlay',preload:path.join(__dirname,'overlay-preload.cjs'),
        sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,devTools:false,backgroundThrottling:false}});
    win=current;
    current.setContentProtection(true);
    current.setAlwaysOnTop(true,'pop-up-menu');
    const wc=current.webContents;
    wc.session.setPermissionRequestHandler((_w,_p,reply)=>reply(false));
    wc.session.setPermissionCheckHandler(()=>false);
    wc.setWindowOpenHandler(()=>({action:'deny'}));
    for(const event of ['will-navigate','will-frame-navigate','will-attach-webview'])wc.on(event,e=>e.preventDefault());
    const live=()=>ticket===generation&&win===current&&!current.isDestroyed()&&!closed&&!!rect;
    // Never leave an input-blocking veil on a disconnected or resized display.
    const retire=()=>{if(win===current)hide();};
    const changed=(_event,display)=>{if(display.id===monitor?.id)retire();};
    screen.on('display-removed',changed);screen.on('display-metrics-changed',changed);
    current.once('closed',()=>{
      screen.off('display-removed',changed);screen.off('display-metrics-changed',changed);
      retire();
    });
    current.once('unresponsive',retire);
    wc.once('render-process-gone',()=>{if(win===current)hide();});
    let last='';
    function update(){
      if(!live())return;
      const state=model.render();
      if(!state)return hide();
      state.left=left;
      const encoded=JSON.stringify(state);
      if(encoded!==last){last=encoded;wc.send('play-roster',state);}
    }
    wc.ipc.handle('play-action',(event,action)=>{
      if(!live()||!current.isVisible()||event.sender!==wc||event.senderFrame!==wc.mainFrame||wc.getURL()!==page)return false;
      if(action?.op==='side'&&typeof action.left==='boolean'&&Object.keys(action).length===2){
        left=action.left;update();return true;
      }
      if(action?.op==='close'&&Object.keys(action).length===1){setImmediate(()=>{if(live())hide();});return true;}
      try{
        const result=model.command(action);update();return result;
      }catch{return false;}
    });
    await current.loadURL(page);
    if(!live())return;
    update();
    if(!live())return;
    restorePanel=()=>{
      if(!live())return;
      update();
      if(!live())return;
      current.showInactive();
      timer=setInterval(update,350);timer.unref();
    };
    restorePanel();
  }
  function toggle(){
    if(closed||(!launcher&&!rect))return;
    if(win||opening){hide();return;}
    cursor.clear();
    if(launcher)rect=[];
    const ticket=++generation;
    opening=true;
    void show(ticket).catch(()=>{if(ticket===generation){hide();status('unavailable');}})
      .finally(()=>{if(generation===ticket)opening=false;});
  }
  if(launcher)return {toggle,close(){closed=true;rect=null;hide();}};
  let pending=true;
  const listener=watch(target,(kind,coords,client)=>{
    if(kind==='active'&&client&&!options.windowFrame)coords=client;
    if(closed)return;
    if(kind==='view-only'){rect=null;hide();status('view-only');return;}
    if(kind==='active'||kind==='busy'||kind==='inactive'){
      pending=false;
      options.foreground?.(kind!=='inactive');
    }
    if(kind==='unavailable')options.gone?.();
    if(closed)return;
    if(kind==='toggle')toggle();
    else if(kind==='active'){
      if(rect&&coords.every((v,i)=>v===rect[i]))return;
      cursor.clear();rect=coords;status('ready');
      if(win&&!win.isDestroyed()){
        const id=monitor?.id,bounds=position();
        if(monitor.id!==id)win.setBounds(bounds);
        if(suspended){
          suspended=false;
          restorePanel?.();
        }
      }
    }else{
      cursor.clear();rect=null;
      // Keep an open panel only for this exact game selection. Hide it and
      // stop polling while inactive. Its handlers reject every action until
      // both the native watcher and the visible window are current again.
      if((kind==='inactive'||kind==='busy')&&restorePanel&&win&&!win.isDestroyed()){
        if(!suspended){
          suspended=true;
          clearInterval(timer);timer=null;
          win.hide();
        }
      }else hide();
      if(kind==='busy'||kind==='unavailable')status('unavailable');
    }
  });
  if(!listener)return null;
  return {
    toggle,
    point(peer,x,y,named){
      if(!peer)return cursor.close();
      if(!rect||closed||win||opening)return;
      const name=named?label(lobby.roster()?.names.get(peer)).slice(0,32):'';
      cursor.move({x,y,name});
    },
    get pending(){return pending;},
    park(){cursor.close();hide();rect=null;listener.park?.();},
    close(){
      if(closed)return;
      closed=true;rect=null;
      try{cursor.close();hide();}finally{listener.close();}
    }
  };
}
module.exports={createOverlay,panelModel};
