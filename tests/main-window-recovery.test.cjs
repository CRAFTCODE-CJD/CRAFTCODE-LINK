'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {watchWindow,releaseWindowSession}=require('../src/main-window.cjs');

const settle=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(t,overrides={}){
  t.mock.timers.enable({apis:['setTimeout']});
  const app=new EventEmitter(),wc=new EventEmitter(),win=new EventEmitter();
  const events=[],steps=[],questions=[];
  let time=0,focused=true;
  Object.assign(wc,{isDestroyed:()=>false,invalidate:()=>steps.push('paint')});
  Object.assign(win,{webContents:wc,isDestroyed:()=>false,isVisible:()=>focused,isFocused:()=>focused,isMinimized:()=>false});
  const guard=watchWindow({app,window:win,enabled:()=>true,now:()=>time,
    observe:value=>events.push(value),release:()=>steps.push('release'),load:()=>steps.push('load'),
    restored:()=>steps.push('ready'),confirm:(kind,signal)=>{
      const {resolve,promise}=Promise.withResolvers();
      questions.push({kind,signal,resolve});return promise;
    },...overrides});
  t.after(()=>win.emit('closed'));
  return {app,wc,win,events,steps,questions,guard,
    focus:value=>{focused=value;if(value)win.emit('focus');},
    tick:async n=>{time+=n;t.mock.timers.tick(n);await settle();},
    crash:(reason='crashed')=>wc.emit('render-process-gone',{}, {reason,exitCode:99})};
}

test('all window capabilities are revoked even if one cleanup fails',async()=>{
  const steps=[];
  const mark=name=>(...args)=>steps.push([name,...args]);
  const done=releaseWindowSession({
    diagnostics:{boundary:mark('recording')},checks:{cancelAll:mark('checks')},
    chatLinks:{close(){throw Error('player already gone');}},clearCapture:mark('capture'),
    shelf:{camera:{reset:mark('room camera')}},direct:{camera:{reset:mark('DM camera')},
      lanCamera:{reset:mark('LAN camera')},endGame:mark('LAN'),stop:()=>assert.fail('profile must remain signed in')},
    closeRoom:mark('room'),trayController:{endRing:mark('ring'),setCall:mark('call'),
      setHtmlFullscreen:mark('fullscreen'),setNoticePolicy:mark('notice')}
  });
  assert.deepEqual(steps,[['recording',null,'renderer'],['checks'],['capture'],['room camera'],['DM camera'],
    ['LAN camera'],['LAN'],['room'],['ring'],['call',false,false],['fullscreen',false],['notice',false,false]]);
  await assert.rejects(done,/player already gone/);
});

test('one recovery owns a crash during initial load and waits for session teardown',async t=>{
  const initial=Promise.withResolvers(),cleanup=Promise.withResolvers();
  let loads=0,releases=0;
  const f=fixture(t,{release:()=>{releases++;return cleanup.promise;},load:()=>++loads===1?initial.promise:null});
  const start=f.guard.start();
  f.crash('oom');f.crash();initial.reject(Error('ERR_ABORTED'));await start;
  assert(f.guard.blocked);assert.equal(releases,1);assert.equal(loads,1);
  cleanup.resolve();await settle();
  assert.equal(loads,2);assert(!f.guard.blocked);
  assert.deepEqual(f.steps,['ready']);assert.equal(f.questions.length,0);
  assert.equal(f.events[0].reason,'oom');
});

test('repeat crash revokes again but cannot start an automatic reload loop or steal focus',async t=>{
  const f=fixture(t);
  f.focus(false);f.crash();await settle();
  f.crash('killed');await settle();
  assert.deepEqual(f.steps,['release','load','ready','release']);
  assert(f.guard.blocked);assert.equal(f.questions.length,0);
  f.focus(true);assert.equal(f.questions[0].kind,'retry');
  f.questions[0].resolve(true);await settle();
  assert.deepEqual(f.steps.slice(-2),['release','load']);assert(!f.guard.blocked);
  await f.tick(61000);f.crash();await settle();
  assert.deepEqual(f.steps.slice(-3),['release','load','ready']);
});

test('native tray can repair a blank but live renderer only after explicit confirmation',async t=>{
  const f=fixture(t);
  void f.guard.request();void f.guard.request();
  assert.equal(f.questions.length,1);assert.equal(f.questions[0].kind,'manual');
  f.questions[0].resolve(false);await settle();
  assert.deepEqual(f.steps,[]);
  void f.guard.request();f.questions[1].resolve(true);await settle();
  assert.deepEqual(f.steps,['release','load']);
  assert.deepEqual(f.events.map(e=>e.state),['manual']);
});

test('GPU failure requests a repaint only, temporary hangs and focus switches never drop the call',async t=>{
  const f=fixture(t);
  const child=(type,reason)=>f.app.emit('child-process-gone',{}, {type,reason,serviceName:'ignored'});
  child('Utility','crashed');child('GPU','clean-exit');child('GPU','abnormal-exit');
  assert.deepEqual(f.events,[{type:'window-recovery',state:'gpu',reason:'abnormal-exit'}]);
  f.wc.emit('unresponsive');await f.tick(3000);f.wc.emit('responsive');await f.tick(4000);
  assert.equal(f.questions.length,0);
  f.focus(false);f.wc.emit('unresponsive');await f.tick(6000);assert.equal(f.questions.length,0);
  f.focus(true);assert.equal(f.questions[0].kind,'hang');
  f.wc.emit('responsive');assert(f.questions[0].signal.aborted);
  f.questions[0].resolve(true);await settle();
  assert.deepEqual(f.steps,['paint']);
});

test('a late successful load after the deadline cannot remove the retry guard',async t=>{
  const deferred=Promise.withResolvers();
  const f=fixture(t,{load:()=>deferred.promise});
  f.crash();await settle();await f.tick(15001);
  assert(f.guard.blocked);assert.equal(f.questions[0].kind,'retry');
  deferred.resolve();await settle();assert(f.guard.blocked);
  assert.deepEqual(f.steps,['release']);
});

test('load failure offers a single retry without leaking the failed URL or replaying a stale confirmation',async t=>{
  const f=fixture(t,{load:async()=>{throw Error('ERR_FAILED private-address');}});
  void f.guard.request();f.crash();await settle();
  assert.equal(f.questions.length,2);assert(f.questions[0].signal.aborted);
  f.questions[0].resolve(true);await settle();
  assert.equal(f.questions[1].kind,'retry');assert(f.guard.blocked);
  assert.deepEqual(f.steps,['release']);
  assert(!JSON.stringify(f.events).includes('private-address'));
});

for(const ending of ['closed','before-quit'])test('no pending reload or native prompt after '+ending,async t=>{
  const cleanup=Promise.withResolvers();
  const f=fixture(t,{release:()=>cleanup.promise});
  f.wc.emit('unresponsive');await f.tick(6000);f.crash();
  (ending==='closed'?f.win:f.app).emit(ending);
  cleanup.resolve();await f.tick(20000);
  f.questions[0].resolve(true);await settle();
  assert(f.questions[0].signal.aborted);
  assert.deepEqual(f.steps,[]);assert.equal(f.questions.length,1);
  assert.equal(f.app.listenerCount('child-process-gone'),0);
  assert.equal(f.wc.listenerCount('render-process-gone'),0);
});
