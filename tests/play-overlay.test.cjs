'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createOverlay,panelModel}=require('../src/play/overlay.cjs');

function fixture(launcher,seats='turn',extra={}){
  const peer={gameRole:'host',peer:'private-peer',channel:'private-wire',phase:'watch',slot:0,grant:'',bid:'private-bid'};
  const state={game:{phase:'local'},sharing:!launcher,peers:[peer]};
  const roster={names:new Map([[peer.peer,'Player']]),friends:[{id:'private-contact',name:'Friend'}]};
  const calls=[];
  const log=op=>(...args)=>{calls.push([op,...args]);return true;};
  const model=panelModel({launcher,lobby:{roster:()=>roster,invite:log('invite')},read:()=>state,
    openRoom:log('openRoom'),offer:log('offer'),dismiss:log('dismiss'),revoke:log('revoke'),...extra},seats);
  return {peer,state,roster,calls,...model};
}

test('dim only the selected monitor and retire the inactive overlay on display or renderer loss',async t=>{
  const screen=new EventEmitter(),windows=[];
  const displays=[
    {id:11,bounds:{x:-1280,y:0,width:1280,height:720}},
    {id:12,bounds:{x:0,y:0,width:1920,height:1080}}
  ];
  screen.screenToDipRect=(_,r)=>({x:r.x/1.5,y:r.y/1.5,width:r.width/1.5,height:r.height/1.5});
  screen.getDisplayMatching=r=>displays[Number(r.x>=0)];
  class BrowserWindow extends EventEmitter{
    constructor(options){
      super();this.options=options;
      this.webContents=Object.assign(new EventEmitter(),{
        mainFrame:{},session:{setPermissionRequestHandler(){},setPermissionCheckHandler(){}},
        setWindowOpenHandler(){},getURL:()=>this.page,send:(_,model)=>{this.model=model;},
        ipc:{handle:(_,fn)=>{this.act=action=>fn({sender:this.webContents,senderFrame:this.webContents.mainFrame},action);}}
      });
      this.setBounds(options);windows.push(this);
    }
    setBounds({x,y,width,height}){this.bounds={x,y,width,height};}
    setContentProtection(v){this.protected=v;}
    setAlwaysOnTop(){}
    async loadURL(url){this.page=url;}
    showInactive(){this.visible=true;}
    isVisible(){return this.visible;}
    hide(){this.visible=false;}
    isDestroyed(){return this.dead;}
    destroy(){this.dead=true;this.hide();this.emit('closed');}
  }
  const f=fixture();
  let event,closed=0;
  const controls=createOverlay({
    lobby:{roster:()=>f.roster},read:()=>f.state,status:()=>{}
  },(_,fn)=>{event=fn;return {close(){closed++;}};},{electron:{BrowserWindow,screen},probe:async()=>'turn-chrome'});
  t.after(()=>controls.close());
  const open=async()=>{event('toggle');await new Promise(setImmediate);return windows.at(-1);};
  event('active',[-1770,15,1440,810]);
  const panel=await open();
  assert.equal(panel.options.focusable,false);
  assert.equal(panel.options.transparent,true);
  assert.equal(panel.options.backgroundColor,'#00000000');
  assert(panel.protected&&panel.isVisible());
  assert.deepEqual(panel.bounds,displays[0].bounds);
  assert.equal(panel.act({op:'layout',height:9000}),false);
  assert.equal(panel.act({op:'side',left:true}),true);
  assert.equal(panel.model.left,true);
  assert.deepEqual(panel.bounds,displays[0].bounds);
  event('inactive');
  assert(!panel.isVisible());
  assert.equal(panel.act({op:'side',left:false}),false);
  event('active',[60,60,1200,900]);
  assert.deepEqual(panel.bounds,displays[1].bounds);
  assert(panel.isVisible());
  screen.emit('display-removed',{},displays[0]);assert(panel.isVisible());
  screen.emit('display-metrics-changed',{},displays[1]);assert(panel.isDestroyed());
  for(const reason of ['display-removed','render-process-gone','unresponsive','close']){
    const win=await open();
    assert(win.isVisible());
    if(reason==='display-removed')screen.emit(reason,{},displays[1]);
    if(reason==='render-process-gone')win.webContents.emit(reason);
    if(reason==='unresponsive')win.emit(reason);
    if(reason==='close'){assert(win.act({op:'close'}));await new Promise(setImmediate);}
    assert(win.isDestroyed());
    assert.equal(screen.listenerCount('display-removed'),0);
    assert.equal(screen.listenerCount('display-metrics-changed'),0);
  }
  controls.close();controls.close();assert.equal(closed,1);
});

test('a controller request only permits an explicit keyboard offer, even for the eighth seat',()=>{
  const f=fixture();
  f.peer.request={id:'private-seat',mode:'pad',slot:8};
  const m=f.render(),id=m.players[0].id;
  assert.deepEqual(m.players[0].request,{mode:'pad',slot:8});
  assert.equal('pads' in m,false);
  assert.equal('virtualXbox' in m,false);
  const action={op:'offer',mode:'actions',slot:8,id};
  assert.equal(f.command({...action,mode:'pad'}),false);
  assert.equal(f.command({...action,op:'offerXbox'}),false);
  assert.equal(f.command({...action,text:true}),false);
  assert.equal(f.command({...action,slot:9}),false);
  assert.deepEqual(f.calls,[]);
  assert.equal(f.command(action),true);
  assert.deepEqual(f.calls,[['offer',f.peer.peer,f.peer.channel,'actions',8,'private-seat']]);
  const stale=fixture(undefined,15);
  assert.equal(stale.command({...action,id:stale.render().players[0].id}),false);
});

test('take-turns choices are explicit, bounded and cannot overlap an ordinary invitation',()=>{
  const calls=[];
  const handlers={allow:(...args)=>{calls.push(args);return true;},canType:()=>true};
  const f=fixture(undefined,'turn',handlers);
  const friend={...f.peer,peer:'private-extra',channel:'private-other',turns:true};
  f.state.peers.push(friend);
  f.roster.names.set(friend.peer,'Next');
  const action=(allowed=true,i=0)=>({op:'allow',id:f.render().players[i].id,allowed});
  const attempt=action();
  assert.equal(f.command(attempt),false);
  Object.assign(f.peer,{turns:true,commands:true,seatRequests:true,request:{mode:'pointer',slot:2,id:'private-order'}});
  const first=action();
  assert.equal(f.command(attempt),false);
  assert.equal(f.command(action(false)),false);
  for(const extra of [{allowed:1},{allowed:'true'},{mode:'both'},{slot:2},{text:true},{grant:'x'}]){
    assert.equal(f.command({...first,...extra}),false);
  }
  assert.deepEqual(calls,[]);
  assert.equal(f.command(first),true);
  Object.assign(f.peer,{allowed:true,request:null});
  const model=f.render();
  assert.equal(model.shared,true);
  assert.equal(model.players[0].allowed,true);
  assert.equal(model.players[0].typing,undefined);
  assert.doesNotMatch(JSON.stringify(model),/private-/);
  assert.equal(f.command(first),false);
  assert.equal(f.command({op:'offer',id:model.players[1].id,slot:2,mode:'both'}),false);
  const old=action(false);
  Object.assign(f.peer,{sharedTurn:true,grant:'private-grant',slot:2,phase:'active'});
  assert.equal(f.render().players[0].sharedTurn,true);
  assert.equal(f.command(old),false);
  assert.equal(f.command(action(true,1)),true);
  assert.equal(f.command(action(false)),true);
  f.peer.allowed=false;f.peer.sharedTurn=false;
  assert.equal(f.command(action(true,1)),false);
  assert.equal(f.render().players[1].turns,undefined);
  assert.deepEqual(calls,[[f.peer.peer,f.peer.channel,true],[friend.peer,friend.channel,true],[f.peer.peer,f.peer.channel,false]]);
  assert.deepEqual(f.calls,[]);
});

test('overlay turn access requires the same host, channel and an approved live window',()=>{
  const options={allow:()=>true};
  for(const [launcher,probe] of [['host','turn'],['guest','turn'],[undefined,'privilege'],[undefined,null]]){
    const f=fixture(launcher,probe,options);
    f.peer.turns=true;
    const player=f.render().players[0];
    assert.equal(player.turns,undefined);
    assert.equal(f.command({op:'allow',id:player.id,allowed:true}),false);
  }
  const f=fixture(undefined,'turn',options);
  f.peer.turns=true;
  const send=()=>({op:'allow',id:f.render().players[0].id,allowed:true});
  const old=send();
  f.peer.channel='private-reconnected';
  assert.equal(f.command(old),false);
  f.peer.seatPending=true;
  assert.equal(f.command(send()),false);
  f.peer.seatPending=false;
  const pending=send();
  f.peer.gameRole='viewer';
  assert.equal(f.command(pending),false);
  assert.equal(f.command(send()),false);
  f.peer.gameRole='host';
  const before=f.render().players[0];
  assert.equal(before.turns,true);
  f.state.sharing=false;
  assert.equal(f.command({op:'allow',id:before.id,allowed:true}),false);
});

test('external controls require fresh typing approval and never authorize a virtual controller',()=>{
  let approved=false;
  const f=fixture(undefined,'turn',{canType:()=>approved});
  Object.assign(f.peer,{commands:true,seatRequests:true,xbox:true});
  const initial=f.render();
  const offer={op:'offer',mode:'both',slot:2,text:true,id:initial.players[0].id};
  assert.equal(f.command(offer),false);
  approved=true;
  const view=f.render();
  assert.equal(view.players[0].typing,true);
  assert.equal(view.players[0].xbox,true);
  assert.equal(f.command(offer),false,'obsolete reference cannot gain typing');
  offer.id=view.players[0].id;
  for(const mode of ['actions','pointer','xbox','pad'])assert.equal(f.command({...offer,mode}),false);
  assert.equal(f.command({op:'offer',mode:'xbox',slot:2,id:offer.id}),false);
  assert.equal(f.command({...offer,text:1}),false);
  assert.equal(f.command({...offer,addressBar:true}),false);
  assert.equal(f.command({...offer,extra:true}),false);
  assert.deepEqual(f.calls,[]);
  assert.equal(f.command(offer),true);
  assert.deepEqual(f.calls,[['offer',f.peer.peer,f.peer.channel,'both',2,undefined,true]]);
  approved=false;
  assert.equal(f.command(offer),false,'removed authorization expires command');
  assert.equal(f.command({op:'openRoom',id:view.details}),true);
  assert.deepEqual(f.calls.at(-1),['openRoom']);
  f.state.game.phase='watch';
  assert.equal(f.command({op:'openRoom',id:view.details}),false);
});

test('a higher-integrity game still allows viewing and declining, never a turn from the panel',()=>{
  const f=fixture(undefined,'privilege');
  f.peer.request={id:'pending',mode:'actions',slot:2};
  const m=f.render(),id=m.players[0].id;
  assert.equal(m.higherPrivileges,true);
  for(const mode of ['actions','pointer','both','pad'])assert.equal(f.command({op:'offer',id,mode,slot:2}),false);
  assert(f.command({op:'dismiss',id}));
  assert.deepEqual(f.calls.map(c=>c[0]),['dismiss']);
});

test('only the delegated game host can manage the creator, other participants stay viewers',()=>{
  const f=fixture(),{peer,state,roster,calls}=f;
  const initial=f.render();
  state.game={phase:'live',peer:peer.peer};
  roster.canInvite=false;
  const extra={...peer,peer:'private-observer',channel:'private-alt',bid:'private-bid2',
    request:{id:'private-request',slot:2,mode:'pad'},slot:2,phase:'active',grant:'private-grant',proposed:true};
  state.peers.push(extra);roster.names.set(extra.peer,'Viewer');
  const view=f.render(),[player,viewer]=view.players;
  assert.equal(view.role,'host');assert.equal(view.canInvite,false);assert.deepEqual(view.friends,[]);
  assert.equal(player.managed,true);
  assert.equal(viewer.managed,false);assert.equal(viewer.slot,0);assert.equal(viewer.request,null);
  assert.equal(viewer.proposed,false);assert.equal(viewer.phase,'watch');
  assert.doesNotMatch(JSON.stringify(view),/private-/);
  assert.equal(f.command({op:'invite',id:initial.friends[0].id}),false);
  assert.equal(f.command({op:'offer',id:initial.players[0].id,mode:'actions',slot:2}),false);
  for(const op of ['dismiss','offer','revoke','openRoom']){
    assert.equal(f.command({op,id:viewer.id,mode:'actions',slot:2}),false);
  }
  assert.deepEqual(calls,[]);
  assert(f.command({op:'offer',id:player.id,mode:'actions',slot:2}));
  peer.request={id:'private-seat',slot:2,mode:'pad'};
  assert(f.command({op:'dismiss',id:f.render().players[0].id}));
  peer.request=null;peer.grant='private-active';
  assert(f.command({op:'revoke',id:f.render().players[0].id}));
  assert.deepEqual(calls,[['offer',peer.peer,peer.channel,'actions',2],['dismiss',peer.peer,peer.channel,'private-seat'],
    ['revoke',peer.peer,'private-active']]);
});

test('role changes, transitional states and missing authorization retire stale control actions',()=>{
  const f=fixture(),{peer,state,roster}=f;
  const id=f.render().players[0].id;
  peer.gameRole='guest';state.game={phase:'live',peer:peer.peer};
  assert.equal(f.command({op:'offer',id,mode:'actions',slot:2}),false);
  assert.equal(f.render().role,'guest');assert.equal(f.render().canInvite,true);
  peer.proposed=true;peer.grant='private-active';
  for(const phase of ['live','local','watch','offering','returning','releasing','failed',undefined]){
    state.game.phase=phase;
    if(phase==='local')peer.gameRole='viewer';
    if(phase==='watch')peer.gameRole='host';
    const [p]=f.render().players;
    assert.equal(p.managed,false);assert.equal(p.proposed,false);
    assert.equal(f.command({op:'revoke',id:p.id}),false);
  }
  state.game={phase:'live',peer:'gone'};
  assert.equal(f.render().role,'viewer');assert(!f.render().players[0].managed);
  state.game.peer=peer.peer;
  const active=f.render().players[0].id;
  roster.names.clear();
  assert.equal(f.command({op:'revoke',id:active}),false);
  assert.deepEqual(f.calls,[]);
});

test('both overlays can only navigate to a current incoming proposal, never approve it',()=>{
  for(const launcher of ['host',undefined]){
    const f=fixture(launcher),{peer,calls}=f;
    const before=f.render().players[0];
    assert.equal(before.proposed,false);
    assert.equal(f.command({op:'openRoom',id:before.id}),false);
    peer.proposed=true;
    const view=f.render(),id=view.players[0].id;
    assert(view.players[0].proposed);assert.doesNotMatch(JSON.stringify(view),/private-/);
    assert.equal(f.command({op:'gameApprove',id}),false);
    assert.equal(f.command({op:'openRoom',id,mode:'actions'}),false);
    if(!launcher)assert.equal(f.command({op:'openRoom'}),false);
    assert.deepEqual(calls,[]);
    assert(f.command({op:'openRoom',id}));
    peer.bid='private-next';
    assert.equal(f.command({op:'openRoom',id}),false);
    const next=f.render().players[0].id;
    peer.proposed=false;
    assert.equal(f.command({op:'openRoom',id:next}),false);
    assert.deepEqual(calls,[['openRoom']]);
  }
});

// Small in-memory fixture for the actual overlay script, with no Electron or input devices.
function ui(){
  const nodes=new Map(),commands=[];
  const element=tag=>({tag,children:[],dataset:{},classList:{add(){},toggle(){}},setAttribute(){},
    append(...items){this.children.push(...items);},replaceChildren(){this.children=[];},
    querySelector:node});
  function node(id){
    if(!nodes.has(id))nodes.set(id,element(id));
    return nodes.get(id);
  }
  const document={documentElement:{},getElementById:node,querySelector:node,createElement:element};
  let draw;
  const gamePanel={subscribe:fn=>{draw=fn;},act:async data=>{commands.push({...data});return true;}};
  require('node:vm').runInNewContext(require('node:fs').readFileSync(require.resolve('../src/play/overlay.js'),'utf8'),
    {document,window:{gamePanel},setTimeout,clearTimeout});
  function buttons(){
    const scan=item=>item.tag==='button'?[item]:item.children.flatMap(scan);
    return scan(node('list'));
  }
  return {node,commands,draw,buttons};
}

test('launcher follows game roles and room invitations remain a separate capability',()=>{
  const f=fixture('guest'),screen=ui();
  f.peer.gameRole='guest';f.peer.proposed=true;f.roster.canInvite=false;
  screen.draw(f.render());
  assert(screen.node('invite').hidden);
  assert.deepEqual(screen.buttons().map(b=>b.textContent),['Попросить место или предложить игру']);
  f.state.game={phase:'live',peer:f.peer.peer};f.peer.gameRole='host';
  screen.draw({...f.render(),en:true});
  assert.deepEqual(screen.buttons().map(b=>b.textContent),['Open game selection']);
  const creator=fixture('guest');
  creator.state.game={phase:'live',peer:creator.peer.peer};creator.peer.gameRole='guest';
  screen.draw({...creator.render(),en:true});
  assert(!screen.node('invite').hidden);
  assert.deepEqual(screen.buttons().map(b=>b.textContent),['Request a seat']);
  screen.node('invite').onclick();
  creator.roster.canInvite=false;
  screen.draw({...creator.render(),en:true});
  assert(screen.node('nav').hidden);
  assert.deepEqual(screen.buttons().map(b=>b.textContent),['Request a seat']);
  assert.deepEqual(screen.commands,[]);
});

test('guest launcher follows the requested seat and returns to a neutral choice after cancellation',async()=>{
  for(const phase of ['local','live','joined']){
    const f=fixture('guest'),screen=ui();
    f.peer.gameRole='guest';f.peer.direct=phase==='joined';
    f.state.game={phase,peer:phase==='local'?null:f.peer.peer};
    f.peer.request={id:'private-ticket',slot:3,mode:'pad'};
    const view=f.render();
    assert.deepEqual(view.ownRequest,{slot:3,mode:'pad'});
    assert.equal(view.players[0].request,null);
    assert.doesNotMatch(JSON.stringify(view),/private-/);
    screen.draw({...view,en:false});
    const lead=()=>screen.node('list').children[0].children;
    assert.equal(lead()[0].textContent,'P3');
    assert.match(lead()[1].textContent,/Заявка отправлена · Геймпад/);
    assert.deepEqual(screen.buttons().map(b=>b.textContent),['Открыть заявку в LINK']);
    assert.equal(f.command({op:'dismiss',id:view.players[0].id}),false);
    await screen.buttons()[0].onclick({isTrusted:true});
    assert.deepEqual(screen.commands,[{op:'openRoom'}]);
    assert(f.command(screen.commands[0]));
    assert.deepEqual(f.calls,[['openRoom']]);
    f.peer.request=null;
    screen.draw({...f.render(),en:true});
    assert.doesNotMatch(lead()[0].textContent,/P[1-8]/);
    assert.match(screen.buttons()[0].textContent,/Request a seat/);
    f.peer.request={id:'private-next',slot:2,mode:'actions'};
    screen.draw({...f.render(),en:true});
    assert.equal(lead()[0].textContent,'P2');
    assert.equal(lead()[1].textContent,'Seat requested · Keys');
    f.peer.grant='private-grant';
    assert.equal(f.render().ownRequest,null);
    f.peer.grant='';
    f.roster.names.clear();
    assert.equal(f.render().ownRequest,null);
  }
});

test('guest launcher suppresses stale requests on a host change or an ambiguous route',()=>{
  const f=fixture('guest');f.peer.gameRole='guest';
  f.peer.request={id:'private-ticket',slot:3,mode:'pad'};
  const other={...f.peer,peer:'private-peer2',channel:'private-wire2',request:null};
  f.state.peers.push(other);f.roster.names.set(other.peer,'Other');
  assert.equal(f.render().ownRequest,null);
  f.state.game={phase:'live',peer:other.peer};
  assert.equal(f.render().ownRequest,null);
  f.state.game={phase:'watch'};
  assert.equal(f.render().ownRequest,null);
});

test('a trusted click opens review from either panel without granting control',()=>{
  for(const launcher of ['host',undefined]){
    const f=fixture(launcher),screen=ui();
    f.peer.proposed=true;
    const view=f.render();
    screen.draw({...view,en:true});
    const button=screen.buttons().find(b=>b.textContent==='Review in LINK');
    assert(button);
    button.onclick({isTrusted:false});assert.deepEqual(screen.commands,[]);
    button.onclick({isTrusted:true});
    assert.deepEqual(screen.commands,[{op:'openRoom',id:view.players[0].id}]);
    assert(f.command(screen.commands[0]));assert.deepEqual(f.calls,[['openRoom']]);
  }
});

test('only the delegated host can review a current direct connection in the room, before or during a share',()=>{
  for(const launcher of ['host',undefined]){
    const f=fixture(launcher),screen=ui();
    const pair={peer:'private-extra',host:true,phase:'incoming',name:'private-name',key:'private-key'};
    f.state.pairs=[pair];f.roster.names.set(pair.peer,'Guest');f.roster.canInvite=false;
    assert.deepEqual(f.render().connections,[]);
    f.state.game={phase:'live',peer:f.peer.peer};
    const view=f.render(),[{id,name}]=view.connections;
    assert.equal(name,'Guest');assert.doesNotMatch(JSON.stringify(view),/private-/);
    screen.draw({...view,en:true});
    const review=screen.buttons().find(b=>b.textContent==='Review in LINK');
    assert(review);review.onclick({isTrusted:false});assert.deepEqual(screen.commands,[]);
    for(const op of ['pairAccept','pairRequest','offer','revoke','dismiss','invite'])
      assert.equal(f.command({op,id,mode:'actions',slot:2}),false);
    assert.deepEqual(f.calls,[]);
    review.onclick({isTrusted:true});
    assert.deepEqual(screen.commands,[{op:'openRoom',id}]);
    assert(f.command(screen.commands[0]));assert.deepEqual(f.calls,[['openRoom']]);
    pair.key='private-new';
    assert.equal(f.command({op:'openRoom',id}),false);
    const next=f.render().connections[0].id;
    pair.phase='outgoing';
    assert.equal(f.command({op:'openRoom',id:next}),false);
    pair.phase='incoming';pair.host=false;assert.deepEqual(f.render().connections,[]);
    pair.host=true;f.peer.gameRole='guest';assert.deepEqual(f.render().connections,[]);
    f.peer.gameRole='host';f.roster.names.delete(pair.peer);assert.deepEqual(f.render().connections,[]);
    assert.deepEqual(f.calls,[['openRoom']]);
  }
});

test('direct players require a linked pair and the matching role on every seat decision',()=>{
  const f=fixture();
  f.state.game={phase:'live',peer:f.peer.peer};
  const player={...f.peer,direct:true,peer:'private-extra',channel:'private-other'};
  const pair={peer:player.peer,host:true,phase:'connecting',key:'private-key'};
  f.state.peers.push(player);f.state.pairs=[pair];f.roster.names.set(player.peer,'Guest');
  const current=()=>f.render().players[1];
  assert.equal(current().managed,false);
  pair.phase='linked';player.seatPending=true;
  const waiting=current();
  assert(waiting.seatPending);
  assert(!f.command({op:'offer',id:waiting.id,mode:'actions',slot:2}));
  player.seatPending=false;
  const {id,managed}=current();assert(managed);
  assert(!f.command({op:'offer',id:waiting.id,mode:'actions',slot:2}));
  assert(f.command({op:'offer',id,mode:'actions',slot:2}));
  pair.key='private-new';
  assert.equal(f.command({op:'offer',id,mode:'actions',slot:2}),false);
  player.gameRole='viewer';assert.equal(current().managed,false);
  player.gameRole='host';pair.phase='failed';assert.equal(current().managed,false);
  assert.deepEqual(f.calls,[['offer',player.peer,player.channel,'actions',2]]);
});

test('recording shortcut is separate from controls and ignores synthetic and duplicate clicks',async()=>{
  for(const en of [true,false]){
    const f=fixture('guest'),screen=ui();
    const state={...f.render(),en};
    screen.draw(state);
    const bar=screen.node('markBar'),button=screen.node('mark');
    assert.equal(bar.hidden,true);
    await button.onclick({isTrusted:true});
    screen.draw({...state,marker:'opaque-id'});
    assert.equal(bar.hidden,false);
    await button.onclick({isTrusted:false});
    assert.deepEqual(screen.commands,[]);
    await button.onclick({isTrusted:true});
    assert.equal(button.disabled,true);
    await button.onclick({isTrusted:true});
    assert.deepEqual(screen.commands,[{op:'marker',id:'opaque-id'}]);
    screen.draw(state);
    assert.equal(bar.hidden,true);
  }
});
