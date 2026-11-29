'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {PathCheck,PORT}=require('../src/game/path-check.cjs');

function fixture(t){
  let now=0,member={device:'peer',ready:true,probePort:PORT};
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  t.mock.method(performance,'now',()=>now);
  const socket=new EventEmitter(),sent=[];
  socket.bind=(_,done)=>done();socket.close=()=>{};
  socket.send=(bytes,port,address,done)=>{sent.push(Buffer.from(bytes));done();};
  const check=new PathCheck({changed(){},peer:address=>address==='127.0.0.2'?member:null,createSocket:()=>socket});
  t.after(()=>check.close());check.open('127.0.0.1');
  return {check,sent,setMember(value){member=value;},
    advance(ms){now+=ms;t.mock.timers.tick(ms);},
    request(packet){socket.emit('message',packet,{address:'127.0.0.2',port:PORT});},
    reply(packet,from={address:'127.0.0.2',port:PORT}){const reply=Buffer.from(packet);reply[5]=2;socket.emit('message',reply,from);}};
}

test('LAN latency averages five independent probes and counts duplicate and forged replies only once or never',t=>{
  const f=fixture(t);f.check.test('127.0.0.2');
  for(let i=0;i<5;i++){
    const delay=20+i*40;f.advance(delay);
    f.reply(f.sent[i],{address:'127.0.0.3',port:PORT});
    assert.equal(f.check.result.received,i);
    f.reply(f.sent[i]);f.reply(f.sent[i]);
    assert.equal(f.check.result.received,i+1);
    if(i<4)f.advance(400-delay);
  }
  assert.equal(new Set(f.sent.map(b=>b.subarray(6).toString('hex'))).size,5);
  assert.deepEqual(f.check.result,{state:'ok',device:'peer',total:5,sent:5,received:5,lossPct:0,ms:100,minMs:20,maxMs:180});
  f.advance(10000);assert.equal(f.sent.length,5);
});

test('a delayed five-probe burst receives five replies while a flood stays rate-limited',t=>{
  const f=fixture(t),request=Buffer.alloc(22);request.write('CCLG1');request[5]=1;
  for(let i=0;i<20;i++){request.writeUInt32BE(i,6);f.request(request);}
  assert.equal(f.sent.length,5);assert(f.sent.every(b=>b[5]===2));
  f.advance(249);f.request(request);assert.equal(f.sent.length,5);
  f.advance(1);f.request(request);assert.equal(f.sent.length,6);
});

test('partial LAN loss waits for the window and old replies cannot satisfy a new check',t=>{
  const f=fixture(t);f.check.test('127.0.0.2');
  f.advance(40);f.reply(f.sent[0]);
  for(let i=0;i<4;i++)f.advance(i?400:360);
  assert.equal(f.sent.length,5);assert.equal(f.check.result.state,'testing');
  f.advance(2000);
  assert.deepEqual(f.check.result,{state:'ok',device:'peer',total:5,sent:5,received:1,lossPct:80,ms:40,minMs:40,maxMs:40});
  f.check.test('127.0.0.2');f.reply(f.sent[0]);
  assert.equal(f.check.result.received,0,'an earlier nonce must not satisfy a new round');
  for(let i=0;i<4;i++)f.advance(400);
  f.advance(2000);
  assert.deepEqual(f.check.result,{state:'timeout',device:'peer',total:5,sent:5,received:0,lossPct:100});
});

test('a changed peer invalidates the LAN result and closing cancels the remaining probes',t=>{
  const f=fixture(t);f.check.test('127.0.0.2');
  f.advance(40);f.reply(f.sent[0]);
  f.setMember({device:'replacement',ready:true,probePort:PORT});
  f.advance(360);assert.equal(f.check.result.state,'error');
  assert.equal(f.sent.length,1);
  f.check.test('127.0.0.2');const count=f.sent.length;
  f.check.close();f.advance(10000);
  assert.equal(f.check.result.state,'off');assert.equal(f.sent.length,count);
});
