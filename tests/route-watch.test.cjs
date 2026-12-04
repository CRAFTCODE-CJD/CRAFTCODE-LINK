'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {RouteWatch}=require('../src/core/route-watch.cjs');

function fixture(){
  const child=new EventEmitter();child.stdin=new EventEmitter();child.stdout=new EventEmitter();
  child.ended=0;child.kills=0;
  child.stdin.end=()=>{child.ended++;};child.kill=()=>{child.kills++;};
  child.text=value=>child.stdout.emit('data',Buffer.from(value));
  return child;
}
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('read-only watcher accepts only its framed ready marker and coalesces anonymous hints',()=>{
  const child=fixture();let calls=0;
  const routes=new RouteWatch({platform:'win32',launch:()=>child});
  assert.equal(routes.start(()=>{calls++;}),true);
  child.text('CCRO');child.text('UTE1\n');assert.equal(calls,0);
  child.text('C');assert.equal(calls,0);child.text('\nC\nC\n');assert.equal(calls,1);
  child.text('C\n');assert.equal(calls,2);
  routes.stop();assert.equal(child.ended,1);assert.equal(child.kills,0);
  child.text('C\n');assert.equal(calls,2);child.emit('exit',0);assert.equal(routes.active,null);
});

test('unsupported platforms, missing executable or malformed output fail softly',()=>{
  const unavailable=new RouteWatch({platform:'linux',launch:()=>assert.fail('non-Windows spawn')});
  assert.equal(unavailable.start(()=>{}),false);unavailable.stop();
  const missing=new RouteWatch({platform:'win32',launch:()=>{throw Error('not available');}});
  assert.equal(missing.start(()=>{}),false);missing.stop();
  for(const payload of ['C\n','CCROUTE1\nC\nprivate-route\n','CCROUTE1\n'+('a'.repeat(260))]){
    const child=fixture();const routes=new RouteWatch({platform:'win32',launch:()=>child});
    routes.start(()=>assert.fail('no partial/invalid notice'));child.text(payload);
    assert.equal(routes.active,null);assert.equal(child.ended,1);assert.equal(child.kills,1);child.emit('exit',1);
  }
  const absent=fixture(),routes=new RouteWatch({platform:'win32',launch:()=>absent});
  routes.start(()=>assert.fail());absent.emit('error',Error('ENOENT'));
  assert.equal(routes.active,null);assert.equal(absent.ended,1);
});

test('handshake timeout, stop fallback and replacement make late callbacks harmless',async()=>{
  const children=[];let calls=0;
  const routes=new RouteWatch({platform:'win32',launch:()=>{const child=fixture();children.push(child);return child;},handshakeMs:10,stopMs:10});
  routes.start(()=>{calls++;});await delay(35);
  assert.equal(children[0].kills,1);assert.equal(routes.active,null);children[0].emit('exit',1);
  routes.start(()=>{calls++;});children[1].text('CCROUTE1\n');routes.stop();await delay(35);
  assert.equal(children[1].kills,1);children[1].emit('exit',0);
  routes.start(()=>{calls++;});children[2].text('CCROUTE1\n');
  routes.start(()=>{calls++;});assert.equal(children[2].kills,1);
  children[2].text('C\n');children[2].emit('exit',0);assert.equal(calls,0);
  children[3].text('CCROUTE1\nC\n');assert.equal(calls,1);
  routes.stop();children[3].emit('exit',0);assert.equal(routes.active,null);assert.equal(routes.retiring,null);
});
