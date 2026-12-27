'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {suggestSeats}=require('../src/play/ipc.cjs');
const {cursorWindow}=require('../src/play/cursor.cjs');
const {panelModel}=require('../src/play/overlay.cjs');

test('suggestions do not authorize any input or steal reservations or preferred seats',()=>{
  const request=(slot,mode='both')=>({gameRole:'host',request:{slot,mode}});
  const peers=[request(3),request(3),request(2),request(1),request(2,'pad'),{gameRole:'host',allowed:true,turnSlot:6}];
  suggestSeats({peers,recovering:[{role:'host',slot:5}]});
  assert.deepEqual(peers.map(p=>p.suggested),[3,7,2,8,4,undefined]);
  assert(!peers.some(p=>p.grant));
  assert.equal(peers[1].request.slot,3);
  assert.equal(peers[4].request.mode,'pad');
});
test('overlay option actions expire on change, no pad or stale request authorized',()=>{
  const state={game:{phase:'local'},sharing:true,quickSeats:true,namedCursor:false,peers:[
    {peer:'a',channel:'one',gameRole:'host',request:{id:'ticket',slot:2,mode:'both'},suggested:3}]};
  const calls=[];
  const model=panelModel({lobby:{roster:()=>({names:new Map([['a','A']]),friends:[]})},read:()=>state,
    canType:()=>true,options:(named,quick)=>{state.namedCursor=named;state.quickSeats=quick;return true;},
    offer:(...args)=>{calls.push(args);return true;}},'turn');
  const before=model.render();
  const options={id:before.config,op:'options',named:true,quick:true};
  assert.equal(model.command({...options,named:'yes'}),false);
  assert.equal(model.command(options),true);
  assert.equal(model.command(options),false);
  const old=before.players[0].id;
  state.peers[0].suggested=4;
  assert.equal(model.command({id:old,op:'offer',slot:3,mode:'both'}),false);
  assert.equal(model.command({id:model.render().players[0].id,op:'offer',slot:4,mode:'xbox'}),false);
  assert.equal(calls.length,0);
});
test('only the current screen is relayed with bounded coordinates and optional room slot',async()=>{
  const {viewHint}=await import('../src/renderer/play-view.mjs');
  const seen=[],sent=[];
  const peers=['room','host','viewer','other'].map((id,slot)=>({id,slot,sharing:id==='host'}));
  const endpoints=new Map(peers.slice(1).map(({id,slot})=>[id,{id,remoteSlot:slot,screenSubscriptions:true,
    screenView:id==='viewer'?1:0,channel:{readyState:'open',bufferedAmount:0,send:packet=>sent.push([id,JSON.parse(packet)])}}]));
  const media={isHost:true,session:{direct:true,hostId:'room'},selfSlot:0,peers,endpoints,allowed:()=>true,
    screenSubscriptions:{enabled:true,sees:(selected,_,slot)=>selected===slot},
    videoSource:()=> 'screen',directCheckPolicy:()=>[],onPlayView:(...args)=>seen.push(args)};
  const emit=(p,ep=endpoints.get('host'))=>viewHint(media,p,ep,20);
  emit([1,1,7,-1],endpoints.get('other'));emit([1,1,7,-1],{...endpoints.get('host')});
  for(const p of [[1,-1,7,-1],[1,1,65536,-1],[1,1,3,'Name'],[1,2,2,10],[1,2,3,1],[1,2,3,2,2],[1,9,29],[1,3,4444]])emit(p);
  assert.equal(sent.length+seen.length,0);
  emit([1,65535,0,2]);emit([1,2,40]);emit([1]);
  assert.deepEqual(sent,[['viewer',{playView:[1,65535,0,2]}],['viewer',{playView:[1,2,40]}],['viewer',{playView:[1]}]]);
  endpoints.get('viewer').channel.bufferedAmount=65000;emit([1,2,3,-1]);
  assert.equal(sent.length,3);
  for(let i=0;i<60;i++)emit([1,2,3,-1]);
  assert(seen.length<=40);
  media.videoSource=()=> 'camera';
  const n=seen.length;
  viewHint(media,[1,1,1,-1],endpoints.get('host'),3000);
  assert.equal(seen.length,n);
});
test('host cursor never focuses or accepts mouse input and cannot return after teardown',async()=>{
  let win,resolve,rect=[-200,90,600,300],shown=0;
  class Window extends EventEmitter{
    constructor(options){
      super();win=this;this.options=options;
      this.webContents=Object.assign(new EventEmitter(),{session:{setPermissionRequestHandler(){},setPermissionCheckHandler(){}},
        setWindowOpenHandler(){},send:(_channel,value)=>{this.point=value;}});
    }
    loadFile(){return new Promise(done=>{resolve=done;});}
    setContentProtection(v){assert(v);}
    setIgnoreMouseEvents(v){assert(v);}
    setAlwaysOnTop(){}
    setBounds(b){this.bounds=b;}
    isVisible(){return this.visible;}
    showInactive(){this.visible=true;shown++;}
    hide(){this.visible=false;}
    destroy(){this.dead=true;this.emit('closed');}
    isDestroyed(){return !!this.dead;}
  }
  const dot=cursorWindow({BrowserWindow:Window,area:()=>rect,screen:{screenToDipRect:(_,b)=>({x:b.x/2,y:b.y/2,width:b.width/2,height:b.height/2})}});
  dot.move({x:12,y:12,name:'A'});dot.close();resolve();await Promise.resolve();
  assert.equal(shown,0);
  dot.move({x:65535,y:65535,name:''});resolve();await Promise.resolve();
  assert.equal(shown,1);assert.equal(win.options.focusable,false);assert.equal(win.options.webPreferences.sandbox,true);
  assert.equal(win.bounds.x+win.point.x,199);assert.equal(win.bounds.y+win.point.y,194);
  rect=null;dot.move({x:0,y:0,name:''});assert.equal(win.visible,false);dot.close();assert(win.dead);
});
