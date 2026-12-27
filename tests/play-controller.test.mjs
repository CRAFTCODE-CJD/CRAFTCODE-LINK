import test from 'node:test';
import assert from 'node:assert/strict';
import {point,mappedButtons,armGameSurface,xboxState} from '../src/renderer/play-input.mjs';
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

test('Windows game playout survives an ordinary relaunch only after explicit local opt-in',{skip:process.platform!=='win32'},async t=>{
  const fs=await import('node:fs/promises'),os=await import('node:os'),path=await import('node:path');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'link-playback-')),file=path.join(root,'graphics.json');
  t.after(async()=>{
    await fs.rm(file,{force:true});
    // A Windows scanner can briefly keep a deleted temporary file open.
    for(let i=0;;i++){
      try{await fs.rmdir(root);break;}
      catch(err){
        if(i>=5||!['ENOTEMPTY','EBUSY'].includes(err.code))throw err;
        await new Promise(resolve=>setTimeout(resolve,80));
      }
    }
  });
  function launch(initial=''){
    const flags=new Map([['force-fieldtrials',initial]]);
    const app=Object.assign(new EventEmitter(),{getPath:()=>root,commandLine:{
      getSwitchValue:key=>flags.get(key),appendSwitch:(key,value)=>flags.set(key,value)}});
    const graphics=createGraphics(app);
    return {graphics,flags,state:graphics.snapshot()};
  }
  await fs.writeFile(file,JSON.stringify({automatic:false,preferEarly:'true',args:'arbitrary'}));
  const first=launch();assert(!first.state.early&&!first.state.preferEarly&&!first.state.applied);
  assert.throws(()=>first.graphics.setPlayback('true'));
  assert.equal(first.graphics.setPlayback(true).early,false);
  const next=launch();assert(next.state.early&&next.state.preferEarly&&!next.state.applied);
  assert.equal(next.flags.get('force-fieldtrials'),'WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:16/');
  assert(next.graphics.set(true).preferEarly);
  const other=launch('Custom/Group/');
  assert(!other.state.early&&!other.state.canSwitch);
  assert.equal(other.flags.get('force-fieldtrials'),'Custom/Group/');
  assert.throws(()=>other.graphics.setPlayback(true));
  assert.equal(next.graphics.setPlayback(false).early,true);
  const last=launch();assert(last.state.applied&&!last.state.early&&!last.state.preferEarly);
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

test('legacy profile import discards invalid trigger mappings and respects radial dead zones',()=>{
  const pad={connected:true,mapping:'standard',axes:[.12,0,.2,0],buttons:Array.from({length:16},(_,i)=>({pressed:i===0||i===6,value:i===6?.75:0}))};
  const p=defaults();p.buttons[0]=1;p.buttons[6]=7;p.buttons[7]=6;p.right=.2;
  p.buttons[0]=6;
  assert.deepEqual(normalize(p).buttons,defaults().buttons);
  assert.deepEqual(axes(NaN,1,0),[0,0]);
  assert.ok(Math.abs(Math.hypot(...axes(1,1,.25))-1)<1e-8);
});

test('arrow stick preference belongs to the game profile, never invents raw axes',()=>{
  const legacy=defaults();delete legacy.arrowStick;
  let json=JSON.stringify({games:[{name:'',...legacy}],selected:0});
  const storage={getItem:()=>json,setItem:(_,s)=>{json=s;}};
  const p=pad(),book=profiles(storage);
  assert.equal(book.value.arrowStick,'left');
  assert.equal(normalize({arrowStick:'__proto__'}).arrowStick,'left');
  assert.equal(normalize({arrowStick:['right']}).arrowStick,'left');
  book.add('Puzzle');book.change({arrowStick:'right',left:.12,right:.33,threshold:.28});
  const saved=profiles(storage);
  assert.equal(saved.value.arrowStick,'right');
  const read=()=>mappedButtons(p,'classic',saved.value.threshold,0,saved.value);
  p.axes=[-.8,-.4,.31,0];assert.equal(read(),0,'right dead zone');
  p.axes=[-.8,-.4,.6,.8];assert.equal(read(),16|32);
  saved.change({arrowStick:'both'});assert.equal(read(),0,'opposite directions cancel');
  p.axes=[-.8,0,0,.8];assert.equal(read(),4|32);
  p.axes=[-.8,-.4,.6,.8];
  saved.change({arrowStick:'none'});assert.equal(read(),0);
  p.buttons[12].pressed=true;assert.equal(read(),8,'D-pad binding still works');
  p.buttons[12].pressed=false;
  p.mapping='';saved.change({arrowStick:'right'});assert.equal(read(),0);
  saved.change({arrowStick:'both'});assert.equal(read(),4|8);
  p.mapping='standard';p.axes[2]=NaN;assert.equal(read(),null);
  saved.select(0);assert.equal(saved.value.arrowStick,'left');
  assert.equal(read(),4,'old profile still uses its original stick and threshold');
});

test('opposing held buttons cannot arm a turn and one stick cannot lower the other activation threshold',async t=>{
  const p={...pad(),id:'selected',index:1},sent=[],stops=[],hints=[];
  p.buttons[14].pressed=p.buttons[15].pressed=true;
  const element={focus(){},addEventListener(){}};
  let now=0,tick;
  const globals={
    document:{activeElement:element,hasFocus:()=>true},
    navigator:{getGamepads:()=>[new Proxy({},{get:()=>assert.fail('read unselected controller')}),p]},
    performance:{now:()=>now},requestAnimationFrame:cb=>{tick=cb;return 1;},cancelAnimationFrame(){}
  };
  for(const [key,value] of Object.entries(globals)){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>{if(old)Object.defineProperty(globalThis,key,old);else delete globalThis[key];});
  }
  const controller={index:1,id:p.id,mapping:p.mapping,dual:true,profile:{...defaults(),arrowStick:'both'}};
  const close=armGameSurface({element,mode:'actions',controller,centerHint:value=>hints.push(value),live:()=>true,sample:v=>sent.push(v),stop:r=>stops.push(r)});
  t.after(close);
  await Promise.resolve();
  function sample(expected){
    now+=60;tick(now);
    assert.deepEqual(sent.at(-1),[expected,0,0]);
  }
  assert.deepEqual(sent,[[0,0,0]]);
  now+=700;sample(0);assert.deepEqual(hints,[true]);
  p.buttons[14].pressed=false;sample(0);
  p.buttons[15].pressed=false;p.axes[2]=.34;sample(0);
  p.axes[2]=.8;sample(0);
  p.axes[2]=0;sample(0);assert.deepEqual(hints,[true,false]);
  p.axes[2]=.8;sample(16);
  p.axes[2]=.33;sample(16);
  p.axes[2]=0;p.axes[0]=.33;sample(0);
  p.axes[0]=.65;sample(16);
  p.mapping='';const count=sent.length;tick(now+60);
  assert.deepEqual(stops,['pad']);assert.equal(sent.length,count);
});

test('holding Space produces one down and one up, even if typing or keyboard repeat changes before release',async t=>{
  const handlers={},sent=[],text=[],element={focus(){},addEventListener:(name,fn)=>handlers[name]=fn};
  let now=0,tick,typing=false,close;
  t.after(()=>close?.());
  for(const [key,value] of Object.entries({
    window:{isSecureContext:false},document:{activeElement:element,hasFocus:()=>true},
    requestAnimationFrame:cb=>{tick=cb;return 1;},cancelAnimationFrame(){},performance:{now:()=>now}
  })){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>{if(old)Object.defineProperty(globalThis,key,old);else delete globalThis[key];});
  }
  close=armGameSurface({element,mode:'both',sample:v=>sent.push(v[0]),live:()=>true,stop:()=>assert.fail(),
    typing:()=>typing,sendKey:s=>text.push(s)});
  await Promise.resolve();
  function space(type,repeat=false){
    let prevented=false;
    handlers[type]({isTrusted:true,code:'Space',key:' ',repeat,preventDefault(){prevented=true;},stopPropagation(){}});
    assert(prevented);
  }
  space('keydown');
  for(let i=0;i<600;i++){
    now+=17;
    space('keydown',true);tick(now);
  }
  assert(sent.length>150&&sent.length<220);
  typing=true;
  space('keydown',true);space('keyup');
  assert.deepEqual(sent.filter((m,i)=>m!==sent[i-1]),[0,64,0]);
  assert.deepEqual(text,[]);
  typing=false;
  space('keydown');space('keyup',true);
  assert.deepEqual(sent.slice(-2),[64,0]);
});

test('typed digits, English and Russian, Space, Backspace and Enter are discrete even across a layout change',async t=>{
  const handlers={},sent=[],text=[],element={focus(){},addEventListener:(name,fn)=>handlers[name]=fn};
  let typing=true,live=true,close;
  t.after(()=>close?.());
  for(const [key,value] of Object.entries({
    window:{isSecureContext:false},document:{activeElement:element,hasFocus:()=>true},
    requestAnimationFrame:()=>1,cancelAnimationFrame(){}
  })){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>{if(old)Object.defineProperty(globalThis,key,old);else delete globalThis[key];});
  }
  close=armGameSurface({element,mode:'both',sample:v=>sent.push(v[0]),live:()=>live,stop:()=>assert.fail(),
    typing:()=>typing,sendKey:s=>text.push(s)});
  await Promise.resolve();
  function tap(code,key,flags={}){
    const event={isTrusted:true,code,key,preventDefault(){},stopPropagation(){},...flags};
    handlers.keydown(event);
    handlers.keydown({...event,repeat:true});
    handlers.keyup(event);
  }
  tap('Digit1','1');tap('KeyF','F',{shiftKey:true});tap('Space',' ');
  tap('KeyF','а');tap('Backquote','Ё',{shiftKey:true});tap('Enter','Enter');
  tap('Backspace','Backspace');tap('NumpadEnter','Enter');
  const expected=[49,70,32,0x430,0x401,13,8,13].map(c=>[2048,c]);
  assert.deepEqual(text,expected);assert.deepEqual(sent,[0]);
  for(const flags of [{ctrlKey:true},{metaKey:true},{altKey:true},{shiftKey:true},{isComposing:true},{keyCode:229},{isTrusted:false}]){
    tap('Backspace','Backspace',flags);tap('Enter','Enter',flags);tap('NumpadEnter','Enter',flags);
  }
  tap('Tab','Tab');tap('KeyP','p',{ctrlKey:true});
  live=false;tap('Space',' ');tap('Enter','Enter');
  assert.deepEqual(text,expected);assert.deepEqual(sent,[0]);
  live=true;typing=false;
  tap('Backspace','Backspace');tap('Space',' ');tap('Enter','Enter');
  assert.deepEqual(text,expected);
  assert.deepEqual(sent,[0,64,0,128,0]);
});

test('guest teardown releases held pointer, animation frame and all handlers without sending late input',async t=>{
  const handlers=new Map(),captured=new Set(),sent=[],frames=new Set();
  const element={
    focus(){},addEventListener(kind,listener,{signal}){
      handlers.set(kind,listener);
      signal.addEventListener('abort',()=>handlers.delete(kind),{once:true});
    },
    getBoundingClientRect:()=>({left:0,top:0}),style:{setProperty(){}},classList:{add(){},remove(){}},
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
  for(const buttons of [3,2]){
    handlers.get('pointermove')({isTrusted:true,buttons,pointerId:7,pointerType:'mouse',clientX:10,clientY:20});
    assert.equal(sent.at(-1)[0],buttons);
  }
  close();close();await Promise.resolve();
  assert(element.hidden);assert.equal(captured.size+handlers.size+frames.size,0);
  assert.equal(sent.length,3);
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

test('guest pointer uses the fitted image exactly once at fractional zoom, with portrait or wide sidebars',()=>{
  for(const zoom of [1,1.25,1.5,1.75,2]){
    for(const [width,height] of [[1440,1080],[2560,1080],[1920,1080],[1024,1800]]){
      const box={width:width/zoom,height:height/zoom,left:33.25,top:51.75};
      const video={getBoundingClientRect:()=>box,videoWidth:2560,videoHeight:1440};
      const w=Math.min(width,height*16/9)/zoom,h=w*9/16;
      const x=box.left+box.width/2,y=box.top+box.height/2;
      for(const [rx,ry] of [[.25,.25],[.5,.5],[.75,.75],[.999,.001]]){
        const measured=point(video,x+w*(rx-.5),y+h*(ry-.5));
        assert(Math.abs(measured[0]-rx*65535)<=.501);
        assert(Math.abs(measured[1]-ry*65535)<=.501);
      }
      for(const [cx,cy] of [[x-w/2-1,y],[x+w/2+1,y],[x,y-h/2-1],[x,y+h/2+1],[NaN,y],[x,Infinity]])
        assert.equal(point(video,cx,cy),null);
    }
  }
});

test('standard XInput sampling preserves analog values, rejects bad devices and omits the Guide button',()=>{
  const pad={connected:true,mapping:'standard',axes:[.5,-1,1,0],
    buttons:Array.from({length:18},(_,i)=>({pressed:[0,6,9,16,17].includes(i),value:i===6?.75:i===7?.25:0}))};
  const frame=xboxState(pad);
  assert.deepEqual(frame,[577,16384,-32767,32767,0,191,64]);
  assert(input(frame,'xbox'));assert(!input(frame,'both'));
  for(const delta of [{connected:false},{mapping:''},{axes:[0,1]},{axes:[0,0,0,NaN]},
    {buttons:pad.buttons.slice(0,15)}, {buttons:pad.buttons.map((b,i)=>i===4?{...b,value:1.1}:b)}])
    assert.equal(xboxState({...pad,...delta}),null);
});
