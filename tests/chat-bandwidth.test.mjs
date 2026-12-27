import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {ChatBandwidth} from '../src/files/chat-bandwidth.cjs';
import {FileWire} from '../src/files/file-wire.cjs';
import {RoomFiles} from '../src/renderer/room-files.mjs';
import {FRAME} from '../src/renderer/file-ranges.mjs';

const MiB=2**20;
test('equal caps count the peer reply time once, without banking idle time between transfers',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const b=new ChatBandwidth();b.set(1);
  const first=b.wait(MiB/8);
  assert.equal(b.queue.length,1);
  now=125;b.advance();b.schedule();await first;
  // The peer also took 125 ms to send the answer to the first read.
  now=250;
  const second=b.wait(MiB/8);
  assert.equal(b.queue.length,0);
  await second;
  // No second credit for that response, and no free burst after idle.
  const third=b.wait(MiB/8);
  assert.equal(b.queue.length,1);
  now=375;b.advance();b.schedule();await third;
  now=10_000;
  const afterIdle=b.wait(MiB/8);
  assert.equal(b.queue.length,1);
  now+=125;b.advance();b.schedule();await afterIdle;
});

test('a live change wakes the queue, removing the cap frees every waiter, abort skips the cancelled job',async()=>{
  const b=new ChatBandwidth();
  for(const rate of [true,'10',Infinity,NaN,-1,0.2,1000])assert.throws(()=>b.set(rate));
  assert.equal(b.limit,0);
  b.set(1);
  const aborted=new AbortController();
  const first=b.wait(2*MiB,aborted.signal);
  const next=b.wait(MiB);
  aborted.abort();
  await assert.rejects(first,{name:'AbortError'});
  assert.equal(b.queue.length,1);
  b.set(100);
  await next;
  assert.equal(b.timer,null);
  b.set(1);
  const waiting=[b.wait(2*MiB),b.wait(2*MiB)];
  assert.equal(b.queue.length,2);
  b.set(0);
  assert.equal(b.queue.length,0);
  assert.equal(b.timer,null);
  await Promise.all(waiting);
});

function room(t,selfId,budget){
  const files=new Map(),output=new Map(),errors=[];
  const shelf=new RoomFiles({role:selfId==='host'?'host':'guest',selfId,hostId:'host'},async r=>{
    if(r.op==='read-range')return files.get(r.id).subarray(r.pos,r.pos+r.length);
    if(r.op==='read')return files.get(r.id).subarray(r.pos,r.pos+24576).toString('base64');
    if(r.op==='begin'){output.set(r.meta.id,Buffer.alloc(0));return r.meta.id;}
    if(r.op==='put'||r.op==='put-range'){
      const old=output.get(r.id);assert.equal(r.pos,old.length);
      const all=Buffer.concat([old,r.bytes?Buffer.from(r.bytes):Buffer.from(r.data,'base64')]);
      output.set(r.id,all);
      return {pos:all.length,done:all.length===shelf.entries.get(r.id).size,path:'received'};
    }
  },()=>{},e=>errors.push(e));
  shelf.preferFiles=true;
  if(budget){shelf.fileLimit=()=>budget.limit;shelf.waitBudget=bytes=>budget.wait(bytes);}
  t.after(async()=>{await shelf.close();assert.deepEqual(errors,[]);});
  return {shelf,files,output,errors};
}
function connect(a,b){
  const channel=()=>({label:'link-files-v1',readyState:'open',bufferedAmount:0,close(){}});
  const left=channel(),right=channel();
  for(const [ch,target] of [[left,right],[right,left]]){
    ch.send=bytes=>queueMicrotask(()=>target.onmessage({data:typeof bytes==='string'?bytes:bytes.buffer}));
  }
  a.shelf.attach(b.shelf.self,left);b.shelf.attach(a.shelf.self,right);
  left.onopen();right.onopen();
}
async function transfer(author,recipient,length){
  const id=randomUUID(),data=randomBytes(length);
  author.files.set(id,data);
  author.shelf.publish({id,name:'sample.bin',size:length,sha:'a'.repeat(64)});
  await delay(1);
  const entry=recipient.shelf.entries.get(id);assert.ok(entry);
  await recipient.shelf.start(entry);
  for(let i=0;i<600&&!recipient.shelf.downloads.get(id)?.final;i++)await delay(10);
  assert.deepEqual(recipient.errors,[]);
  assert.equal(recipient.output.get(id).length,data.length);
  assert.ok(recipient.output.get(id).equals(data));
}
async function fetchRPC(kind,op,budget,bytes){
  const data=randomBytes(bytes);
  const server=new FileWire(kind,()=>true,async()=>data.toString('base64'),undefined,undefined,()=>budget);
  const client=new FileWire(kind,()=>true,()=>{throw Error('unexpected');});
  const outbound={socket:{},send(msg){void server.receive(inbound,msg);return true;}};
  const inbound={socket:{},send(msg){void client.receive(outbound,msg);return true;}};
  assert.ok(Buffer.from(await client.request(outbound,op,{}),'base64').equals(data));
}
function measured(t,started,bytes){
  const elapsed=performance.now()-started;
  t.diagnostic(bytes+' actual payload bytes in '+Math.round(elapsed)+' ms, '+(bytes*1000/(elapsed*MiB)).toFixed(3)+' MiB/s total');
  assert.ok(elapsed>=bytes*1000/MiB-5,'combined traffic exceeded the single 1 MiB/s budget');
}
test('one cap across concurrent room upload, room download, live group source and LAN reply; all contents match',async t=>{
  const b=new ChatBandwidth();b.set(1);
  const host=room(t,'host',b),guest=room(t,'guest');
  connect(host,guest);
  const length=8*FRAME+73,rpcBytes=4*FRAME-1;
  const started=performance.now();
  await Promise.all([transfer(host,guest,length),transfer(guest,host,length),
    fetchRPC('group-file','live-source',b,rpcBytes),fetchRPC('game-file','read',b,rpcBytes)]);
  measured(t,started,2*(length+rpcBytes));assert.equal(b.queue.length,0);
});
test('a room host charges both directions for guest-to-guest legacy blocks, including the final short block',async t=>{
  const b=new ChatBandwidth();b.set(1);
  const host=room(t,'host',b),author=room(t,'author'),reader=room(t,'reader');
  connect(host,author);connect(host,reader);
  const started=performance.now(),length=7*FRAME+21;
  await transfer(author,reader,length);
  measured(t,started,2*length);
  assert.equal(host.shelf.requests.size,0);
  assert.equal(b.queue.length,0);
});
test('withdrawal while a reply waits for credit never sends the bytes',async()=>{
  const b=new ChatBandwidth();b.set(1);
  let allowed=true,sent=0;
  const wire=new FileWire('game-file',()=>allowed,async()=>randomBytes(FRAME).toString('base64'),undefined,undefined,()=>b);
  const answering=wire.receive({socket:{},send(){sent++;return true;}},{id:randomUUID(),op:'read',args:{}});
  await delay(1);assert.equal(b.queue.length,1);
  allowed=false;b.set(0);
  await answering;
  assert.equal(sent,0);
});

test('disconnecting a peer cancels only its own queued replies; closing releases the remaining budget',async()=>{
  const b=new ChatBandwidth();b.set(1);
  const wire=new FileWire('group-file',()=>true,async()=>Buffer.alloc(4*FRAME).toString('base64'),undefined,undefined,()=>b);
  const sender=()=>({socket:{},sent:0,send(){this.sent++;return true;}});
  const peers=[sender(),sender()];
  const jobs=peers.map(peer=>wire.receive(peer,{id:randomUUID(),op:'source',args:{}}));
  await Promise.resolve();
  assert.equal(b.queue.length,2);
  wire.disconnected(peers[0]);
  assert.equal(b.queue.length,1);
  wire.close();
  await Promise.all(jobs);
  assert.equal(b.timer,null);
  assert.equal(b.queue.length,0);
  assert.equal(wire.pacing.size,0);
  assert.deepEqual(peers.map(p=>p.sent),[0,0]);
});
