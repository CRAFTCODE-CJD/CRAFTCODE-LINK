import test from 'node:test';
import assert from 'node:assert/strict';
import {mappedButtons,gamepadState,armGameSurface} from '../src/renderer/play-input.mjs';
import {playbackArgs,createGraphics} from '../src/graphics.cjs';
import {EventEmitter} from 'node:events';
import {input} from '../src/play/protocol.cjs';

import {modelFor,faces,extraButton,controlLabels,keyboardKeys,actionCodes} from '../src/renderer/input-diagrams.mjs';

test('controller diagrams follow physical standard button order, not the operating system name alone',()=>{
  const detect=id=>modelFor({mapping:'standard',id});
  assert.equal(detect('Wireless Controller (Vendor: 054c Product: 0ce6)'),'ps5');
  assert.equal(detect('Wireless Controller (Vendor: 054c Product: 09cc)'),'ps4');
  assert.equal(detect('Nintendo Switch Pro Controller'),'switch');
  assert.equal(detect('Controller (XInput STANDARD GAMEPAD)'),'xbox');
  assert.equal(modelFor({mapping:'',id:'Xbox'}),'generic');
  const extra={mapping:'standard',id:'DualSense',buttons:Array(18)};
  assert.equal(extraButton(extra,'ps5'),'touchpad');
  assert.equal(extraButton(extra,'switch'),'');
  assert.equal(extraButton({...extra,id:'Switch Pro'},'switch'),'capture');
  assert.equal(extraButton({...extra,mapping:''},'ps5'),'');
  assert.equal(extraButton({...extra,buttons:Array(16)},'ps5'),'');
  assert.deepEqual(faces.switch,['B','A','Y','X']);
  assert.deepEqual(faces.xbox,['A','B','X','Y']);
  assert.deepEqual(faces.ps5,['×','○','□','△']);
  assert.deepEqual(controlLabels('ps4').slice(6,10),['L2','R2','Share','Options']);
  for(const name of Object.keys(faces)){
    assert.equal(controlLabels(name).length,17);
    assert.deepEqual(controlLabels(name).slice(12,16),['↑','↓','←','→']);
  }
});
test('both physical keyboard diagrams have distinct codes, nonoverlapping positions and the same eight actions',()=>{
  for(const iso of [true,false]){
    const keys=keyboardKeys(iso),occupied=new Set();
    assert.equal(keys.length,iso?105:104);
    assert.equal(new Set(keys.map(k=>k.code)).size,keys.length);
    assert.equal(keys.some(k=>k.code==='IntlBackslash'),iso);
    assert.equal(keys.find(k=>k.code==='KeyW').alt,'Ц');
    assert.equal(keys.filter(k=>actionCodes.includes(k.code)).length,8);
    for(const {code,x,y,w,h} of keys){
      assert.ok(x>=0&&y>=0&&x+w<=92&&y+h<=25,code);
      for(let a=x;a<x+w;a++)for(let b=y;b<y+h;b++){
        const cell=b*92+a;
        assert.ok(!occupied.has(cell),code);
        occupied.add(cell);
      }
    }
  }
});
const pad=()=>({connected:true,mapping:'standard',axes:[0,0,0,0],buttons:Array.from({length:17},()=>({pressed:false,value:0}))});
test('controller fallback uses only permitted actions with no mouse, system keys or guide',()=>{
  const p=pad();
  for(let i=0;i<17;i++){
    p.buttons[i].pressed=true;
    const mask=mappedButtons(p);
    assert.equal(mask,({0:64,1:128,2:256,3:512,12:8,13:32,14:4,15:16})[i]||0);
    assert.ok(input([mask,0,0],'actions'));
    p.buttons[i].pressed=false;
  }
  p.buttons[0].pressed=true;
  assert.equal(mappedButtons(p,'swap'),128);
  assert.equal(mappedButtons(p,'__proto__'),null);
  assert.equal(mappedButtons(p,'classic',-1),null);
  p.connected=false;assert.equal(mappedButtons(p),null);
});
test('stick hysteresis suppresses chatter, opposite directions cancel and generic devices stay keys only',()=>{
  const p=pad();
  p.axes=[.45,-.5,0,0];assert.equal(mappedButtons(p),24);
  p.axes=[.35,0,0,0];assert.equal(mappedButtons(p),0);
  assert.equal(mappedButtons(p,'classic',.42,16),16);
  p.buttons[14].pressed=true;
  assert.equal(mappedButtons(p,'classic',.28),0);
  p.axes=[.1,0];p.mapping='';
  assert.equal(gamepadState(p),null);
  assert.equal(mappedButtons(p),0);
  p.axes=[-1,1];p.buttons[1].pressed=true;assert.equal(mappedButtons(p),164);
  p.axes[0]=NaN;assert.equal(mappedButtons(p),null);
});
test('playback restart keeps only local profile and a fixed experiment, regular launch remains unchanged',()=>{
  const app=Object.assign(new EventEmitter(),{isPackaged:true,getPath:()=>'.',commandLine:{}});
  assert.deepEqual(playbackArgs(app,'demo',false),['--craftlink-profile=demo']);
  assert.deepEqual(playbackArgs(app,'../../bad','plugin'),[]);
  const args=playbackArgs(app,null,true);
  assert.deepEqual(args,['--force-fieldtrials=WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:16/']);
  assert.equal(createGraphics(app).snapshot().early,false);
  app.commandLine.getSwitchValue=()=>args[0].split('=')[1];
  assert.equal(createGraphics(app).snapshot().early,true);
  app.commandLine.getSwitchValue=()=>'Other/Trial/';
  assert.equal(createGraphics(app).snapshot().canSwitch,false);
});

import {profiles,defaults,normalize,axes} from '../src/renderer/input-profiles.mjs';

test('local control profiles keep isolated assignments and reject untrusted actions',()=>{
  let content='';
  const store={getItem:()=>content,setItem:(key,value)=>{content=value;}};
  const p=profiles(store);
  assert.equal(p.add('  Platformer  '),true);
  assert.equal(p.add('platformer'),null);
  const bindings=defaults().bindings;bindings[4]=64;
  assert.equal(p.change({bindings,mini:true,right:.25,left:.2}),true);
  bindings[4]=1;
  assert.equal(p.value.bindings[4],64);
  const q=profiles(store);
  assert.equal(q.index,1);
  assert.equal(q.value.preset,'custom');
  const pad={connected:true,mapping:'standard',axes:[.43,0,0,0],buttons:Array.from({length:16},(_,i)=>({pressed:i===4,value:0}))};
  assert.equal(mappedButtons(pad,'custom',.42,0,q.value),64|16);
  pad.mapping='';
  assert.equal(mappedButtons(pad,'custom',.42,0,q.value),16);
  assert.equal(mappedButtons({...pad,mapping:'standard'},'custom',.42,0,{bindings}),null);
  assert.deepEqual(normalize({bindings}).bindings,defaults().bindings);
  assert.equal(q.remove(),true);
  assert.equal(q.value.mini,false);
  assert.equal(q.remove(),false);
  content='{';
  assert.deepEqual(profiles(store).names,['']);
});

test('native remap keeps trigger pressure separate and applies per-stick radial dead zones',()=>{
  const pad={connected:true,mapping:'standard',axes:[.12,0,.2,0],buttons:Array.from({length:16},(_,i)=>({pressed:i===0||i===6,value:i===6?.75:0}))};
  const p=defaults();p.buttons[0]=1;p.buttons[6]=7;p.buttons[7]=6;p.right=.2;
  assert.deepEqual(gamepadState(pad,p),[130,0,0,0,0,0,191]);
  p.buttons[0]=6;
  assert.equal(gamepadState(pad,p),null);
  assert.deepEqual(normalize(p).buttons,defaults().buttons);
  assert.deepEqual(axes(NaN,1,0),[0,0]);
  assert.ok(Math.abs(Math.hypot(...axes(1,1,.25))-1)<1e-8);
});

test('guest teardown releases held pointer, animation frame and all handlers without sending late input',async t=>{
  const handlers=new Map(),captured=new Set(),sent=[],frames=new Set();
  const element={
    focus(){},addEventListener(kind,listener,{signal}){
      handlers.set(kind,listener);
      signal.addEventListener('abort',()=>handlers.delete(kind),{once:true});
    },
    setPointerCapture:id=>captured.add(id),hasPointerCapture:id=>captured.has(id),
    releasePointerCapture:id=>captured.delete(id)
  };
  const globals={
    window:{isSecureContext:false},document:{activeElement:element,hasFocus:()=>true},
    requestAnimationFrame:cb=>{frames.add(cb);return cb;},
    cancelAnimationFrame:cb=>frames.delete(cb)
  };
  for(const [key,value] of Object.entries(globals)){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>{if(old)Object.defineProperty(globalThis,key,old);else delete globalThis[key];});
  }
  const video={videoWidth:100,videoHeight:100,getBoundingClientRect:()=>({left:0,top:0,width:100,height:100})};
  const close=armGameSurface({element,video,mode:'pointer',sample:v=>sent.push(v),live:()=>true,stop:()=>assert.fail()});
  t.after(close);
  handlers.get('pointerdown')({isTrusted:true,button:0,pointerId:7,clientX:10,clientY:20,preventDefault(){},stopPropagation(){}});
  assert(captured.has(7));assert.equal(sent[0][0],1);assert.equal(frames.size,1);
  close();close();await Promise.resolve();
  assert(element.hidden);assert.equal(captured.size+handlers.size+frames.size,0);
  assert.equal(sent.length,1);
});

test('closing a play wire frees both channels even after the room bridge has shut down',async()=>{
  const {PlayWire}=await import('../src/renderer/play-wire.mjs');
  const closed=[];
  const pc={connectionState:'connected',iceConnectionState:'connected',
    createDataChannel:(label,args)=>({label,...args,readyState:'open',close(){
      closed.push(label);if(closed.length===1)throw Error('already gone');
    }})};
  const wire=new PlayWire({host:true,pc,peer:'guest',current:()=>true,notify:event=>{
    if(event.op==='drop')throw Error('bridge closed');
  }});
  wire.create();
  const lanes=[...wire.lanes.values()];
  assert(wire.live());wire.close();wire.close();
  assert.equal(wire.channel,'');assert.equal(wire.lanes.size,0);
  assert.equal(new Set(closed).size,2);
  for(const lane of lanes)for(const key of ['onclose','onmessage','onopen','onerror'])assert.equal(lane[key],null);
});
