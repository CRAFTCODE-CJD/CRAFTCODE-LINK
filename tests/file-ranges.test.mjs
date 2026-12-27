import test from 'node:test';
import assert from 'node:assert/strict';
import {FRAME,RANGE,frame,unpack,RangeSender} from '../src/renderer/file-ranges.mjs';
import {RoomFiles} from '../src/renderer/room-files.mjs';
import {randomUUID} from 'node:crypto';

for (const failRead of [false, true]) {
  test('withdrawing an attachment during a pending read preserves the next file, read failed: '+failRead, async t => {
    const withdrawn=randomUUID(), keep=randomUUID(), errors=[], sent=[], loads=[];
    let finishRead;
    const pending=new Promise((resolve,reject)=>{finishRead=()=>failRead?reject(Error('removed')):resolve(new Uint8Array(FRAME));});
    const shelf=new RoomFiles({role:'host',selfId:'host'},async r=>{
      if(r.op==='read-range'){
        loads.push(r.id);
        return r.id===withdrawn ? pending : new Uint8Array(r.length).fill(7);
      }
    },()=>{},e=>errors.push(String(e)));
    t.after(()=>shelf.close());
    const ch={label:'link-files-v1',readyState:'open',bufferedAmount:0,close(){},
      send(bytes){if(typeof bytes!=='string')sent.push(unpack(bytes.buffer));}};
    shelf.attach('guest',ch);
    await shelf.message('guest',{op:'capabilities',ranges:1});
    for(const id of [withdrawn,keep])shelf.publish({id,name:id+'.bin',size:2*FRAME,sha:'0'.repeat(64)});
    for(const [id,pos] of [[withdrawn,0],[withdrawn,FRAME],[keep,0]]){
      await shelf.message('guest',{op:'range',id,pos,length:FRAME});
    }
    shelf.withdraw(withdrawn);
    finishRead();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(sent.map(p=>p.id),[keep]);
    assert.deepEqual(loads,[withdrawn,keep]);
    assert.equal(sent[0].bytes.length,FRAME);
    assert(sent[0].bytes.every(b=>b===7));
    assert.deepEqual(errors,[]);
  });
}

test('Range sender drains bounded frames after backpressure and closes outstanding work',async()=>{
  const chunks=[],id=randomUUID(),ch={readyState:'open',bufferedAmount:1024**2,send:data=>chunks.push(unpack(data.buffer))};
  const sender=new RangeSender(ch,async()=>new Uint8Array(RANGE),assert.fail);
  sender.request(id,FRAME,RANGE);assert.equal(chunks.length,0);ch.bufferedAmount=0;await ch.onbufferedamountlow();
  assert.equal(chunks.length,12);assert(chunks.every((c,i)=>c.pos===(i+1)*FRAME&&c.id===id&&c.bytes.length===FRAME));
  for(const pos of [1,-1,Infinity])assert.equal(unpack(frame(id,pos,new Uint8Array(1)).buffer),undefined);
  sender.close();assert.equal(ch.onbufferedamountlow,null);
});
test('Old host can fetch from a guest without a forwarded requester field',async()=>{
  const api=async req=>req.op==='read'?'AQ==':null,id=randomUUID();
  const room=new RoomFiles({role:'guest',selfId:'guest',hostId:'host'},api);
  try{
    const sent=[];room.send=(to,m)=>{sent.push({to,...m});return true;};room.local.add(id);room.entries.set(id,{id,author:'guest',size:1});
    await room.message('host',{op:'pull',id,pos:0});
    assert.deepEqual(sent,[{to:'host',op:'block',id,pos:0,data:'AQ==',who:'host'}]);
  }finally{room.close();}
});

test('four room downloads can all request their three ranges while the channel is blocked',async()=>{
  const ids=Array.from({length:4},()=>randomUUID()),chunks=[];
  const ch={readyState:'open',bufferedAmount:1024**2,send:data=>chunks.push(unpack(data.buffer))};
  const sender=new RangeSender(ch,async()=>new Uint8Array(FRAME),assert.fail);
  for(const id of ids)for(let n=0;n<4;n++){
    sender.request(id,n*FRAME,FRAME);
    sender.request(id,n*FRAME,FRAME);
  }
  sender.request(randomUUID(),0,FRAME);
  assert.equal(sender.queue.length,12);
  assert(!sender.queue.some(r=>r.bytes));
  ch.bufferedAmount=0;await ch.onbufferedamountlow();
  assert.equal(chunks.length,12);
  for(const id of ids)assert.deepEqual(chunks.filter(c=>c.id===id).map(c=>c.pos),[0,FRAME,2*FRAME]);
  assert.equal(sender.queue.length,0);sender.close();
});

test('four priority downloads through the room host drain without waiting for retries or overflowing SCTP',async t=>{
  const size=16*24576,ids=Array.from({length:4},()=>randomUUID()),errors=[],received=new Map();
  const sources=new Map(ids.map((id,i)=>[id,Buffer.alloc(size,i+1)]));
  let release,reads=0,peak=0,total=0;
  const gate=new Promise(resolve=>{release=resolve;});
  function create(selfId,api){
    const files=new RoomFiles({role:selfId==='host'?'host':'guest',selfId,hostId:'host'},api,()=>{},e=>errors.push(e));
    files.preferFiles=true;clearInterval(files.timer);t.after(()=>files.close());return files;
  }
  const author=create('a',async r=>{
    if(r.op!=='read')return;
    reads++;total++;peak=Math.max(peak,reads);await gate;reads--;
    return sources.get(r.id).subarray(r.pos,r.pos+24576).toString('base64');
  });
  const host=create('host',async r=>{assert.equal(r.op,'clear');});
  const guest=create('b',async r=>{
    if(r.op==='begin'){received.set(r.meta.id,Buffer.alloc(0));return r.meta.id;}
    if(r.op==='put'){
      const old=received.get(r.id);assert.equal(r.pos,old.length);
      const data=Buffer.concat([old,Buffer.from(r.data,'base64')]);received.set(r.id,data);
      return {pos:data.length,done:data.length===size,path:'saved'};
    }
  });
  const channels=[];
  function connect(a,b){
    function channel(){return {label:'link-files-v1',readyState:'open',bufferedAmount:0,close(){}};}
    const left=channel(),right=channel();
    for(const [ch,target] of [[left,right],[right,left]]){
      channels.push(ch);
      ch.send=data=>{
        const msg=JSON.parse(data);
        if(msg.op==='block')ch.bufferedAmount+=data.length;
        queueMicrotask(()=>target.onmessage({data}));
      };
    }
    a.attach(b.self,left);b.attach(a.self,right);left.onopen();right.onopen();
  }
  connect(author,host);connect(guest,host);
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  await tick();
  for(const id of ids)author.publish({id,name:'build.bin',size,sha:'a'.repeat(64)});
  await tick();
  await Promise.all(ids.map(id=>guest.start(guest.entries.get(id))));
  await tick();assert(reads>0&&reads<=32);release();
  for(let i=0;i<12;i++){
    await tick();
    for(const ch of channels){
      assert(ch.bufferedAmount<=1024**2,'must reserve room for replies');
      if(ch.bufferedAmount>ch.bufferedAmountLowThreshold){ch.bufferedAmount=0;ch.onbufferedamountlow();}
    }
  }
  assert.deepEqual(errors,[]);assert.equal(total,64);assert(peak<=32);
  for(const id of ids){
    assert.equal(guest.downloads.get(id).final,'saved');
    assert(received.get(id).equals(sources.get(id)));
  }
  assert.equal(host.requests.size,0);assert.equal(author.requests.size,0);
});

test('pending room grants stop on withdrawal or channel replacement, including an old read that completes late',async t=>{
  const id=randomUUID(),size=96*24576,meta={id,name:'build.bin',sha:'1'.repeat(64),size};
  const key={op:'pull',id,pos:0},sent=[];
  let release,reads=0;
  const gate=new Promise(resolve=>{release=resolve;});
  const files=new RoomFiles({role:'host',selfId:'host'},async r=>{
    if(r.op==='read'){reads++;await gate;return 'data';}
  });
  t.after(()=>files.close());
  function connect(){
    const channel={label:'link-files-v1',readyState:'open',bufferedAmount:1024**2,close(){},
      send(data){const m=JSON.parse(data);if(m.op==='block')sent.push(m);}};
    files.attach('guest',channel);return channel;
  }
  const first=connect();files.publish(meta);
  for(let i=0;i<96;i++){
    const request={...key,pos:i*24576};
    await files.message('guest',request);await files.message('guest',request);
  }
  assert.equal(files.requests.size,64);assert.equal(reads,0);
  files.withdraw(id);assert.equal(files.requests.size,0);
  first.bufferedAmount=0;await first.onbufferedamountlow();assert.equal(reads,0);
  files.publish(meta);
  const old=files.message('guest',key);assert.equal(reads,1);
  first.onclose();const next=connect();next.bufferedAmount=0;
  const current=files.message('guest',key);assert.equal(reads,2);
  release();await Promise.all([old,current]);
  assert.equal(sent.length,1);assert.equal(files.requests.size,0);assert.equal(files.reads,0);
});
