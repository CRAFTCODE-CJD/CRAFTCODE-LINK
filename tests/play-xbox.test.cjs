'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {EventEmitter}=require('node:events');
const {PassThrough}=require('node:stream');
const {playIPC}=require('../src/play/ipc.cjs');
const {openDevice}=require('../src/play/device.cjs');
const {encode,decode,keyInput}=require('../src/play/protocol.cjs');
const target={window:4,process:5,thread:6,started:'7'};

test('retired pad commands cannot start a helper regardless of old flags, setup or bus availability',async()=>{
  for(const flags of [{mode:'pad'},{mode:'pad',virtualXbox:true},{mode:'actions',virtualXbox:true},
    {mode:'actions',padReceipt:true},{mode:'xbox-check'},{mode:'release-pad',lease:'1234567890abcdef'},
    {mode:'both',slot:9},{mode:'both',text:true},{mode:'actions',text:true,textStatus:()=>{}}]){
    const options={target,slot:2,lost:()=>{},trackClose:()=>{},signal:new AbortController().signal,...flags};
    await assert.rejects(openDevice(options,()=>assert.fail('never spawn a retired device')),/invalid/);
  }
});
test('legacy flags have no effect on a current window, including through the overlay',t=>{
  let call,panel;
  const peer='guest',channel=randomUUID(),token=randomUUID(),route={room:{},wire:{},link:{},role:'host'};
  const adapter=playIPC({
    handle:(_,fn)=>call=(op,fields={})=>fn({op,peer,channel,token,...fields}),route:()=>route,
    focused:()=>true,shortcut:{register:()=>true,unregister(){}},emit(){},open:()=>assert.fail(),
    overlay:options=>{panel=options;return {close(){}};}
  });
  t.after(()=>adapter.reset());
  assert(call('bind'));adapter.selection(token,target);assert(call('share'));
  for(const op of ['xboxCheck','xboxSetup','offerXbox'])assert.equal(call(op),false);
  assert(!panel.offerXbox&&!panel.probeXbox);
  assert(!call('offer',{mode:'actions',slot:2,virtualXbox:true}));
  assert(!call('offer',{mode:'pad',slot:2}));
  assert(!panel.offer(peer,channel,'pad',2));assert(!adapter.snapshot().peers[0].grant);
  assert(panel.offer(peer,channel,'actions',2));assert(!adapter.snapshot().peers[0].text);
});
test('the guest cannot negotiate a system controller or smuggle permissions via a seat request',()=>{
  const ticket=randomUUID(),grant=randomUUID();
  const request={ticket,slot:8,mode:'pad'};
  assert(decode(encode('seatRequest',undefined,request)));
  for(const field of [{virtualXbox:true},{padReceipt:true},{xinputIndex:0},{text:true},{windowFrame:true}]){
    assert(!decode(encode('seatRequest',undefined,{...request,...field})));
    assert(!decode(encode('accept',grant,field))||field.text===true);
    assert(!decode(encode('seatOffer',grant,{...request,...field})));
  }
});
test('a late native gamepad startup receipt cannot be interpreted as keyboard readiness',async()=>{
  for(const line of ['ready xbox 0','ready 1234567890abcdef','ready xbox 3']){
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),exitCode:null});
    let barrier;
    const job=openDevice({target,mode:'actions',slot:2,signal:new AbortController().signal,
      lost:()=>{},trackClose:p=>barrier=p},()=>child);
    child.stdout.write(line+'\n');child.exitCode=0;child.emit('close',0);
    await assert.rejects(job,/closed/);assert.equal(await barrier,false);
  }
});
test('ordered text commands carry individual characters, Backspace and Enter only with text consent',()=>{
  const grant=randomUUID(),fields={seq:1,tick:1,round:0};
  assert(keyInput([1024],'actions'));assert(!keyInput([1024],'pointer',true));
  for(const code of [8,13,32,65,126,0x401,0x410,0x44f,0x451]){
    const state=[2048,code],raw=encode('key',grant,{...fields,state});
    assert(keyInput(state,'both',true));assert(decode(raw));
    assert(!keyInput(state,'actions',true));assert(!keyInput(state,'both',false));
    assert(!decode(raw,true));assert(!decode(encode('key',grant,{...fields,state,text:true})));
  }
  for(let code=0;code<32;code++)if(code!==8&&code!==13)assert(!decode(encode('key',grant,{...fields,state:[2048,code]})));
  for(const state of [[1024,0],[2048],[2048,127],[2048,0x202e],[2048,0xd801],
    [2048,0x200d],[2048,'65'],[2048,65.5],[2048,65,66],[2049,65],[1,0,0,0,0,0,0]]){
    assert(!decode(encode('key',grant,{...fields,state})));
  }
});

test('a stale window check, expired, busy or unverified driver cannot authorize an XInput offer',async()=>{
  const {xboxPanel}=require('../src/play/xbox.cjs');
  let now=0,result={state:'ready',free:14},wait=null,allowed=true;
  const panel=xboxPanel({check:()=>wait||result,now:()=>now,valid:()=>allowed});
  const token=randomUUID();
  assert(!panel.canOffer(target,token));
  for(const bad of [{state:'ready',free:0},{state:'ready',free:16},{state:'xbox-untrusted'},{state:'xbox-missing'},null]){
    now+=1400;result=bad;await panel.probe(target,token);assert(!panel.canOffer(target,token));
  }
  now+=1200;result={state:'ready',free:1};await panel.probe(target,token);
  assert(panel.canOffer(target,token));assert(!panel.canOffer({...target},token));
  assert(!panel.canOffer(target,randomUUID()));allowed=false;
  assert(!panel.canOffer(target,token));allowed=true;now+=60000;assert(!panel.canOffer(target,token));
  let resolve;wait=new Promise(done=>resolve=done);
  const old=panel.probe(target,token);panel.reset();resolve(result);
  assert.equal(await old,null);assert(!panel.canOffer(target,token));
});
test('wheel events are bounded, ordered and pointer-only. Editing needs a separate text grant',()=>{
  for(const state of [[4096,1,0,65535],[4096,-1,32768,32768]]){
    assert(keyInput(state,'pointer'));assert(keyInput(state,'both'));
    assert(!keyInput(state,'actions'));assert(!keyInput(state,'xbox'));
  }
  for(const state of [[4096,0,1,1],[4096,2,1,1],[4096,-1,-1,1],[4096,1,0,65536],[4096,1,1]])assert(!keyInput(state,'both',true));
  assert(keyInput([2048,8],'both',true));assert(!keyInput([2048,8],'both',false));
});
