'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {trainingDocument}=require('../src/assistance/document.cjs');

const idle={phase:'idle',input:false};
const empty={lines:['LINK','',''],selected:null,point:null};
function fixture(){
  const c={kind:'window',role:'owner',authenticated:true,trusted:true,sharing:true,
    focused:true,peerFocused:true,sensitive:false,system:false};
  for(const name of ['session','owner','ownerDevice','peer','peerDevice','route'])c[name]=Symbol();
  const events=new EventEmitter();
  let read=()=>c;
  const {owner,receiver}=trainingDocument(()=>read(),stop=>{
    events.on('change',stop);
    return ()=>events.off('change',stop);
  });
  Object.assign(c,owner.selection);
  const request=()=>owner.requestLocal(c.route);
  const reply=(id,yes=true)=>receiver.replyFromPeer(c.route,id,yes);
  const send=(grant,packet)=>receiver.receive(c.route,grant,packet);
  const agree=()=>{
    const id=request();
    assert.ok(id&&reply(id));
    const grant=owner.confirmLocal(id);
    assert.ok(grant&&grant!==id);
    return {id,grant};
  };
  return {c,events,owner,receiver,request,reply,send,agree,setRead:fn=>{read=fn;}};
}

test('Only an agreed document accepts edits, no operating system input or peer readback',()=>{
  const {c,owner,receiver,request,reply,send}=fixture();
  assert.deepEqual(Object.keys(receiver),['replyFromPeer','receive']);
  assert.equal(owner.requestLocal(Symbol()),null);
  const id=request();
  assert.ok(id);
  assert.equal(request(),null);
  assert.equal(owner.confirmLocal(id),null);
  assert.equal(receiver.replyFromPeer(Symbol(),id,true),false);
  assert.equal(send(id,'[1,"line",0]'),false);
  assert.ok(reply(id));
  assert.equal(send(null,'[1,"line",0]'),false);
  const grant=owner.confirmLocal(id);
  assert.ok(grant&&grant!==id);
  assert.equal(owner.confirmLocal(id),null);
  assert.deepEqual(owner.state(),{phase:'agreed',input:false});
  assert.equal(send(id,'[1,"line",0]'),false);
  assert.equal(receiver.receive(Symbol(),grant,'[1,"line",0]'),false);
  assert.deepEqual(owner.viewLocal(),empty);
  assert.ok(receiver.receive(c.route,grant,'[1,"line",2]'));
  assert.ok(send(grant,'[2,"append","Пример, LINK 1!"]'));
  assert.ok(send(grant,'[3,"point",1023,255]'));
  const view=owner.viewLocal();
  assert.deepEqual(view,{lines:['LINK','','Пример, LINK 1!'],selected:2,point:{x:1023,y:255}});
  view.lines[0]='other';view.point.x=0;
  assert.equal(owner.viewLocal().lines[0],'LINK');
  assert.equal(owner.viewLocal().point.x,1023);
  assert.deepEqual(owner.state(),{phase:'agreed',input:false});
});

test('Only this instance and an explicit uninterrupted selection can be confirmed',()=>{
  const {c,owner,request,reply,setRead,events}=fixture();
  for(const patch of [{kind:'tab'},...Object.entries(fixture().owner.selection).map(([k,v])=>({[k]:v}))]){
    setRead(()=>({...c,...patch}));
    assert.equal(request(),null);
  }
  setRead(()=>{events.emit('change');return c;});
  assert.equal(request(),null);
  setRead(()=>c);
  const first=request();
  events.emit('change');
  assert.equal(reply(first),false);
  const second=request();
  assert.ok(reply(second));
  c.focused=false;events.emit('change');c.focused=true;
  assert.equal(owner.confirmLocal(second),null);
  assert.deepEqual(owner.state(),idle);
  assert.throws(()=>trainingDocument(()=>c,()=>{}),TypeError);
});

test('Even momentary safety changes revoke the grant, including between commands',()=>{
  const changes={kind:'tab',role:'guest',authenticated:false,trusted:false,focused:false,peerFocused:false,
    sharing:false,system:true,sensitive:true};
  for(const [k,v] of Object.entries(fixture().c))if(typeof v==='symbol')changes[k]=Symbol();
  for(const [key,value] of Object.entries(changes))for(const event of [true,false]){
    const {c,owner,events,agree,send}=fixture();
    const {grant}=agree(),original=c[key];
    assert.ok(send(grant,'[1,"line",0]'));
    assert.ok(send(grant,'[2,"append","Demo"]'));
    c[key]=value;
    if(event){events.emit('change');c[key]=original;}
    assert.equal(send(grant,'[3,"line",2]'),false,key);
    c[key]=original;
    assert.deepEqual(owner.state(),idle,key);
    assert.deepEqual(owner.viewLocal(),empty,key);
    assert.equal(send(grant,'[3,"line",2]'),false,key);
  }
});

test('Withdrawal, local stop, unreadable state and disposal erase temporary edits and block stale packets',()=>{
  const {owner,events,request,reply,agree,send,setRead}=fixture();
  const first=request();
  assert.ok(reply(first,false));
  assert.equal(reply(first),false);
  const old=agree();
  assert.ok(send(old.grant,'[1,"line",1]'));
  assert.ok(reply(old.id,false));
  assert.deepEqual(owner.viewLocal(),empty);
  const next=agree();
  assert.equal(send(old.grant,'[1,"line",2]'),false);
  assert.equal(reply(old.id,false),false);
  assert.ok(send(next.grant,'[1,"point",0,0]'));
  owner.stop();owner.stop();
  assert.deepEqual(owner.viewLocal(),empty);
  const active=agree();
  assert.ok(send(active.grant,'[1,"line",1]'));
  setRead(()=>{throw Error('unavailable');});
  assert.equal(send(active.grant,'[2,"append","Demo"]'),false);
  assert.deepEqual(owner.viewLocal(),empty);
  owner.dispose();owner.dispose();
  assert.equal(events.listenerCount('change'),0);
  assert.equal(request(),null);
  assert.deepEqual(owner.state(),idle);
});

test('Strict tuples, in-order edits, bounded plain text, canvas and command rate',()=>{
  const {owner,send,agree}=fixture();
  let touched=false;
  for(const packet of [null,undefined,{},new Proxy({},{get(){touched=true;}}),[],false,0,'','{}','[','[[2],"line",1]',
    '[1,"line",0]','[3,"line",1]','[2,"line",3]','[2,"line",0,true]','[2,"line",0.5]','[2,"line","1"]',
    '[2,"point",1024,0]','[2,"point",0,256]','[2,"point",-1,0]','[2,"point",0]','[2,"point",true,1]',
    '[2,"key","Enter"]','[2,"paste","ABC"]','[2,"append",["ABC"]]','[2,"append","x","y"]',
    ' '.repeat(256)+'[2,"line",0]',
    ...['','\n','evil\r','\x00','\u202e','<b>',' '.repeat(65),'あ'.repeat(96)].map(s=>JSON.stringify([2,'append',s]))]){
    const {grant}=agree();
    assert.ok(send(grant,'[1,"line",1]'));
    assert.equal(send(grant,packet),false);
    assert.deepEqual(owner.state(),idle);
    assert.deepEqual(owner.viewLocal(),empty);
  }
  assert.equal(touched,false);
  assert.equal(send(agree().grant,'[1,"append","Demo"]'),false);
  const full=agree().grant;
  assert.ok(send(full,'[1,"line",1]'));
  for(let i=2;i<=5;i++)assert.ok(send(full,JSON.stringify([i,'append','L'.repeat(64)])));
  assert.equal(send(full,'[6,"append","X"]'),false);
  const busy=agree().grant;
  for(let i=1;i<=60;i++)assert.ok(send(busy,JSON.stringify([i,'line',0])));
  assert.equal(send(busy,'[61,"line",0]'),false);
  assert.deepEqual(owner.state(),idle);
});
