'use strict';
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {randomUUID}=require('node:crypto');
const {assignment}=require('./protocol.cjs');
const {watchGame,availableSeats}=require('./device.cjs');

const page=pathToFileURL(path.join(__dirname,'overlay.html')).href;
const label=value=>String(value||'').replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,'').slice(0,64);

// Each panel handles one local game selection. Never pass profile IDs,
// addresses, grant IDs, device details or handles into its web contents.
function panelModel({lobby,read,offer,revoke},seats){
  const refs=new Map();
  let actions=new Map();
  function render(){
    const snapshot=read(),roster=lobby.roster();
    if(!snapshot?.sharing||!roster)return null;
    const next=new Map(),used=new Set();
    function key(id,action){
      used.add(id);
      if(!refs.has(id))refs.set(id,randomUUID());
      const ref=refs.get(id);next.set(ref,action);return ref;
    }
    const players=[],friends=[];
    for(const s of snapshot.peers){
      if(!roster.names.has(s.peer))continue;
      const id=key('seat/'+s.channel+'/'+s.grant,{s});
      players.push({id,name:label(roster.names.get(s.peer)),phase:s.phase,slot:s.slot,mode:s.mode,stalled:s.cause==='network',responseMs:s.responseMs});
    }
    for(const f of roster.friends){
      friends.push({id:key('invite/'+f.id,{friend:f.id}),name:label(f.name),sent:roster.invited===f.id});
    }
    for(const id of refs.keys())if(!used.has(id))refs.delete(id);
    actions=next;
    return {players,friends,busy:roster.busy,pads:Number.isInteger(seats)?seats:null,
      en:require('../native-language.cjs').current==='en'};
  }
  function command(action){
    if(!action||!render())return false;
    const item=actions.get(action.id);
    if(!item)return false;
    if(action.op==='invite'&&item.friend)return lobby.invite(item.friend);
    const s=item.s;
    if(!s)return false;
    if(action.op==='revoke'&&s.grant){revoke(s.peer,s.grant);return true;}
    const {mode,slot}=action;
    if(action.op!=='offer'||s.grant||!assignment(mode,slot)||
       mode==='pad'&&(!Number.isInteger(seats)||!(seats&(1<<(slot-1)))))return false;
    return offer(s.peer,s.channel,mode,slot);
  }
  return {render,command};
}

function createOverlay(options,watch=watchGame){
  const {target,lobby,status}=options;
  if(!lobby)return null;
  const {BrowserWindow,screen}=require('electron');
  let opening=false,win=null,rect=null,closed=false,timer=null,generation=0,checking=null;
  let suspended=false,restorePanel=null,left=false;
  function hide(){
    suspended=false;restorePanel=null;
    generation++;opening=false;
    checking?.abort();checking=null;
    clearInterval(timer);timer=null;
    const old=win;win=null;
    if(old&&!old.isDestroyed())old.destroy();
  }
  let panelHeight=320;
  function position(){
    const [x,y,width,height]=rect;
    const area=screen.screenToDipRect(null,{x,y,width,height});
    const work=screen.getDisplayMatching(area).workArea;
    const w=Math.min(388,work.width),h=Math.min(panelHeight,work.height);
    const edge=left?area.x+16:area.x+area.width-w-16;
    return {width:w,height:h,x:Math.max(work.x,Math.min(edge,work.x+work.width-w)),
      y:Math.max(work.y,Math.min(area.y+16,work.y+work.height-h))};
  }
  async function show(ticket){
    const request=new AbortController();checking=request;
    const seats=await availableSeats(target,request.signal);
    if(checking===request)checking=null;
    if(ticket!==generation||!rect||closed)return;
    if(seats!=='turn'&&!Number.isInteger(seats)){status('unavailable');return;}
    const model=panelModel(options,seats);
    if(!model.render())return;
    const current=new BrowserWindow({...position(),show:false,focusable:false,frame:false,resizable:false,
      minimizable:false,maximizable:false,fullscreenable:false,alwaysOnTop:true,skipTaskbar:true,
      backgroundColor:'#101720',title:'LINK · Play',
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
    current.once('closed',()=>{if(win===current)hide();});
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
      if(action?.op==='side'&&typeof action.left==='boolean'){
        left=action.left;current.setBounds(position());return true;
      }
      if(action?.op==='layout'&&Number.isInteger(action.height)){
        panelHeight=Math.max(254,Math.min(502,action.height));
        current.setBounds(position());return true;
      }
      if(action?.op==='close'){setImmediate(()=>{if(live())hide();});return true;}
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
  const listener=watch(target,(kind,coords)=>{
    if(closed)return;
    if(kind==='active'||kind==='busy'||kind==='inactive')options.foreground?.(kind!=='inactive');
    if(kind==='unavailable')options.gone?.();
    if(closed)return;
    if(kind==='toggle'){
      if(!rect)return;
      if(win||opening){opening=false;hide();return;}
      const ticket=++generation;
      opening=true;
      void show(ticket).catch(()=>{if(ticket===generation){hide();status('unavailable');}})
        .finally(()=>{if(generation===ticket)opening=false;});
    }else if(kind==='active'){
      if(rect&&coords.every((v,i)=>v===rect[i]))return;
      rect=coords;status('ready');
      if(win&&!win.isDestroyed()){
        win.setBounds(position());
        if(suspended){
          suspended=false;
          restorePanel?.();
        }
      }
    }else{
      rect=null;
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
    park(){hide();rect=null;listener.park?.();},
    close(){
      if(closed)return;
      closed=true;rect=null;
      try{hide();}finally{listener.close();}
    }
  };
}
module.exports={createOverlay,panelModel};
