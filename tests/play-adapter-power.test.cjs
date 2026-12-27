'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {powerMode,openPower,recoverPower,bindInputExit}=require('../src/play/adapter-power.cjs');
const {adapterControl,setupPrompt}=require('../src/play/adapter-control.cjs');

test('only fixed mode actions, local approval, no network paths or caller arguments',async()=>{
  for(const action of ['--service','automatic ','hold','setup',[],{},null,0])assert.equal((await powerMode(action,false,()=>assert.fail())).state,'error');
  for(const [op,flag,answer] of [['check','--power-state','automatic sleeping'],['automatic','--automatic-ru','ok'],['compatible','--compatible-en','ok']]){
    let count=0;
    const result=await powerMode(op,op==='compatible',async(exe,args,opt)=>{
      count++;assert.match(exe,/link-play\.exe$/);assert.deepEqual(args,[flag]);assert.equal(opt.shell,false);return {stdout:answer+'\n'};
    });
    assert.equal(count,1);
    assert.deepEqual(result,op==='check'?{mode:'automatic',power:'sleeping'}:{state:'ok'});
  }
  for(const bad of ['automatic sleeping\nextra','automatic force','compatible sleeping','off','auto','']){
    assert.equal((await powerMode('check',false,async()=>({stdout:bad}))).state,'error');
  }
  for(const en of [true,false]){
    assert.equal(setupPrompt('automatic',en).defaultId,0);
    assert.equal(setupPrompt('compatible',en).cancelId,0);
  }
});
function broker(){
  const m={can:true,allowed:true,mode:'compatible',power:'enabled',calls:[],ready:true,prompts:0};
  const c=adapterControl({enabled:()=>true,focused:()=>m.can,available:()=>m.can,online:()=>false,english:()=>true,
    confirm:async opts=>{m.prompts++;assert.equal(opts.defaultId,0);return m.allowed;},
    probe:async full=>full?{state:'ready',free:14}:{state:'ok'},
    power:async op=>{
      if(op!=='check'){m.calls.push(op);m.mode=op;m.power=op==='automatic'?'sleeping':'enabled';return {state:'ok'};}
      return {mode:m.mode,power:m.power};
    },
    create:()=>({run:async op=>{assert.equal(op,'check');return {state:m.ready?'ready':'missing',usbip:'ready',viiper:'ready'};}})
  });
  return Object.assign(m,{run:c.run});
}
test('only a dedicated idle PC with the verified driver may opt in, never during a call or removal',async()=>{
  for(const state of ['blocked','busy','sleeping','unsupported']){
    const m=broker();m.power=state;
    assert.equal((await m.run('automatic')).state,'busy');assert.deepEqual(m.calls,[]);assert.equal(m.prompts,0);
  }
  const m=broker();m.can=false;assert.equal((await m.run('automatic')).state,'busy');
  m.can=true;m.allowed=false;assert.equal((await m.run('automatic')).state,'cancelled');
  m.allowed=true;m.ready=false;assert.equal((await m.run('automatic')).state,'busy');
  m.ready=true;assert.deepEqual(m.calls,[]);
  assert.equal((await m.run('automatic')).power,'sleeping');
  assert.equal((await m.run('check')).power,'sleeping');
  assert.equal((await m.run('remove')).state,'busy');
  assert.equal((await m.run('automatic')).state,'busy');
  assert.deepEqual(m.calls,['automatic']);
  assert.equal((await m.run('compatible')).mode,'compatible');
  assert.deepEqual(m.calls,['automatic','compatible']);
});
function lease(){
  const child=Object.assign(new EventEmitter(),{exitCode:null,kill(){this.killed=true;},
    stdout:Object.assign(new EventEmitter(),{setEncoding(){}}),stdin:Object.assign(new EventEmitter(),{end(data){this.sent=data},destroy(){this.closed=true}})});
  const h=openPower((exe,args,opt)=>{assert.deepEqual(args,['--power-hold']);assert.equal(opt.shell,false);return child;});
  return {h,child,line:s=>child.stdout.emit('data',s+'\n'),close:code=>{child.exitCode=code;child.emit('close',code)}};
}
test('normal, shared, interrupted, malformed and unconfirmed sessions do not share a release',async()=>{
  for(const outcome of ['confirmed','shared','unconfirmed','invalid','crash']){
    const {h,child,line,close}=lease();
    if(outcome==='shared'){
      line('compatible');close(0);assert(await h.ready);assert(await h.finish(true));assert(!child.stdin.sent);continue;
    }
    if(outcome==='invalid'){
      line('approved');close(0);assert(!await h.ready);assert(!await h.finish(true));assert(!child.stdin.sent);continue;
    }
    line('ready');assert(await h.ready);
    if(outcome==='crash')close(1);
    const pending=h.finish(outcome!=='unconfirmed');assert.strictEqual(h.finish(true),pending);
    await Promise.resolve();
    if(outcome==='confirmed'){assert.equal(child.stdin.sent,'released\n');line('done');close(0);assert(await pending);}
    else{assert(!child.stdin.sent);close(1);assert(!await pending);}
  }
});
test('a crashed intermediary cannot retain input while its child keeps stdout open',async()=>{
  const {h,child,line,close}=lease();
  line('ready');assert(await h.ready);
  child.emit('exit',1);
  assert(!h.healthy());assert(child.stdin.closed);assert(!child.stdin.sent);
  close(1);assert(!await h.finish(true));
});

test('a stuck client closes the inherited lease pipe without claiming a clean release',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {h,child}=lease();
  t.mock.timers.tick(10000);assert(!await h.ready);assert(!await h.finish(true));
  assert(child.killed);assert(child.stdin.closed);assert(!child.stdin.sent);
});

test('orphan recovery uses one fixed local check outside the renderer API',async()=>{
  assert.equal((await powerMode('recover',false,()=>assert.fail())).state,'error');
  for(const result of ['skipped','done','blocked','done\nextra','']){
    const accepted=await recoverPower(async(exe,args,opts)=>{
      assert.match(exe,/link-play\.exe$/);assert.deepEqual(args,['--power-recover']);
      assert.equal(opts.shell,false);assert(opts.windowsHide&&opts.timeout>0);
      return {stdout:result+'\n'};
    });
    assert.equal(accepted,result==='skipped'||result==='done');
  }
  assert(!await recoverPower(async()=>{throw Error('missing helper');}));
});

test('tray close, session end, lock and sleep end input without treating Alt+Tab as exit',()=>{
  const window=new EventEmitter(),power=new EventEmitter();
  let stops=0;
  bindInputExit(window,power,()=>{stops++;});
  for(const event of ['hide','minimize','blur','query-session-end'])window.emit(event);
  power.emit('resume');assert.equal(stops,0);
  window.emit('close');window.emit('session-end');power.emit('suspend');power.emit('lock-screen');
  assert.equal(stops,4);
  window.emit('closed');window.emit('close');power.emit('suspend');power.emit('lock-screen');
  assert.equal(stops,4);assert.equal(power.listenerCount('lock-screen'),0);
});
