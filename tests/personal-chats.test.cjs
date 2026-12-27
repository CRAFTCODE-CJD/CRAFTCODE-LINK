'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),tls=require('node:tls');
const crypto=require('node:crypto'),{once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {DirectService}=require('../src/direct/service.cjs');
const {ProfileStore,friend}=require('../src/direct/identity.cjs');
const {chatCommand}=require('../src/direct/personal-chats.cjs');
const {transferStatus,transferAction}=require('../src/direct/transfer-status.cjs');
const {createRoomCertificate,fingerprintOf}=require('../src/core/certificate.cjs');
const {FILE_CHUNK,FILE_WINDOW}=require('../src/direct/links.cjs');
const {PartialJournal}=require('../src/files/partial-journal.cjs');

const certificate=createRoomCertificate();
const history=(s,peer)=>chatCommand(s,{op:'chat-history',id:peer.me.id});
const send=(s,peer,text,clientId=crypto.randomUUID())=>chatCommand(s,{op:'chat-send',id:peer.me.id,text,clientId});
async function wait(check,timeout=6000,poll=10){
  const deadline=Date.now()+timeout;
  while(!check()){if(Date.now()>deadline)throw Error('Timed out: '+check);await delay(poll);}
}
function lab(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'link-personal-')),services=[];
  const key=crypto.randomBytes(32);
  const encryption={
    isEncryptionAvailable:()=>true,
    encryptString(text){
      const nonce=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,nonce);
      return Buffer.concat([nonce,cipher.update(text,'utf8'),cipher.final(),cipher.getAuthTag()]);
    },
    decryptString(b){
      const dec=crypto.createDecipheriv('aes-256-gcm',key,b.subarray(0,12));dec.setAuthTag(b.subarray(-16));
      return Buffer.concat([dec.update(b.subarray(12,-16)),dec.final()]).toString('utf8');
    }
  };
  t.after(async()=>{
    await Promise.all(services.map(s=>s.stop()));
    // Windows can briefly retain handles after the last service closes.
    await fs.promises.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  return (dir,name,attachmentIO)=>{
    const directory=path.join(root,dir),store=new ProfileStore(directory,encryption),events=[];
    const service=new DirectService({store,attachmentIO:typeof attachmentIO==='function'?attachmentIO(directory):attachmentIO,nics:()=>[],chatEvent:e=>events.push(e)});
    services.push(service);service.start();if(name)service.create(name);
    service.chatEvents=events;service.testProfileDirectory=directory;return service;
  };
}
// Test-only private TCP forwarder. Delay both directions without serially
// stalling each segment or touching Windows routing/firewall/VPN. The real
// peers still complete and authenticate their ordinary TLS 1.3 session.
async function delayedTcp(target,latencyMs){
  const proxy=net.createServer(client=>{
    const server=net.connect({host:'127.0.0.1',port:target}),cleanups=[];
    let closed=false;
    const close=()=>{
      if(closed)return;closed=true;
      for(const cleanup of cleanups)cleanup();client.destroy();server.destroy();
    };
    for(const s of [client,server]){s.on('error',close);s.once('close',close);}
    function direction(source,dest){
      const queue=[];let queued=0,timer=null,blocked=false;
      cleanups.push(()=>{clearTimeout(timer);queue.length=0;queued=0;});
      function flush(){
        if(closed||blocked||timer)return;
        while(queue.length){
          const item=queue[0],wait=item.at-performance.now();
          if(wait>0){timer=setTimeout(()=>{timer=null;flush();},Math.ceil(wait));return;}
          queue.shift();queued-=item.bytes.length;
          if(!dest.write(item.bytes)){
            blocked=true;source.pause();dest.once('drain',()=>{blocked=false;if(queued<2*1024**2)source.resume();flush();});return;
          }
        }
        if(queued<2*1024**2)source.resume();
      }
      source.on('data',bytes=>{
        if(closed)return;
        queue.push({at:performance.now()+latencyMs,bytes});queued+=bytes.length;
        if(queued>8*1024**2){close();return;}
        if(queued>=4*1024**2)source.pause();flush();
      });
    }
    direction(client,server);direction(server,client);
  });
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');return proxy;
}
async function connect(a,b,latencyMs=0){
  const cert=await certificate;
  const binding=s=>s.exportKeyingMaterial(32,'CRAFTCODE LINK LAN').toString('hex');
  const server=tls.createServer({key:cert.key,cert:cert.cert,minVersion:'TLSv1.3'},sock=>a.attach(sock,'lan',binding(sock),b.me.id,b.me.device));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  let proxy;
  try{
    if(latencyMs)proxy=await delayedTcp(server.address().port,latencyMs);
    const sock=tls.connect({host:'127.0.0.1',port:(proxy||server).address().port,minVersion:'TLSv1.3',rejectUnauthorized:false});
    await once(sock,'secureConnect');assert.equal(fingerprintOf(sock.getPeerCertificate().raw),cert.fingerprint);
    b.attach(sock,'lan',binding(sock),a.me.id,a.me.device);
    await wait(()=>a.linksTo(b.me.id).some(l=>l.card.device===b.me.device) && b.linksTo(a.me.id).length);
  }finally{proxy?.close();server.close();}
}
async function befriend(a,b,latencyMs=0){
  a.add(b.card());await connect(a,b,latencyMs);await wait(()=>b.requests.has(a.me.id));b.answer(a.me.id,true);
  await wait(()=>a.snapshot().friends[0]?.chat.supported && b.snapshot().friends[0]?.chat.supported);
}

test('measured private attachment transfer over loopback TLS verifies every received byte',async t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'link-dm-rate-')),open=lab(t);
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const mib=Number(process.env.LINK_QA_TLS_FILE_MIB||2);assert(Number.isInteger(mib)&&mib>=1&&mib<=65536);
  const disk=fs.statfsSync(temp);
  assert(disk.bavail*disk.bsize>2*mib*1024**2+4*1024**3,'Not enough free space for both copies and test headroom');
  const source=path.join(temp,'sample.bin'),size=mib*1024**2+(mib>=10240?0:37),expected=crypto.createHash('sha256');
  const file=await fs.promises.open(source,'wx');
  try{
    for(let pos=0;pos<size;pos+=1024**2){
      const block=crypto.randomBytes(Math.min(1024**2,size-pos));expected.update(block);await file.writeFile(block);
    }
  }finally{await file.close();}
  const io={downloads:()=>temp,choose:async()=>source,reveal:p=>p};
  const a=open('a','Sender',io),b=open('b','Recipient',io);await befriend(a,b);
  if(process.env.LINK_QA_FILE_PRIORITY==='1')a.preferFiles=b.preferFiles=true;
  const action=(s,peer,action,more={})=>chatCommand(s,{op:'chat-attachment',profileId:s.me.id,id:peer.me.id,action,...more});
  await action(a,b,'offer');await wait(()=>history(b,a).messages.length,Math.max(6000,mib*20));
  const messageId=history(b,a).messages[0].id,start=performance.now();
  await action(b,a,'download',{messageId});await wait(()=>history(b,a).messages[0].attachment.state==='saved',Math.max(6000,mib*1500),mib>256?250:10);
  const elapsed=performance.now()-start;
  const saved=await action(b,a,'reveal',{messageId}),actual=crypto.createHash('sha256');
  assert.equal(fs.statSync(saved).size,size);
  for await(const block of fs.createReadStream(saved))actual.update(block);
  const sha=actual.digest('hex');assert.equal(sha,expected.digest('hex'));
  t.diagnostic(`${size} bytes, loopback TLS, explicit download to verified save: ${Math.round(elapsed)} ms (${(mib*1000/elapsed).toFixed(2)} MiB/s), SHA-256 ${sha}`);
});

test('negotiated personal file windows improve useful throughput on a delayed real TLS link; 0.7.31 fallback keeps the one-block protocol',async t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'link-dm-window-rate-')),open=lab(t);
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const data=crypto.randomBytes(3*1024**2+37),source=path.join(temp,'sample.bin');fs.writeFileSync(source,data);
  const expected=crypto.createHash('sha256').update(data).digest('hex'),blocks=Math.ceil(data.length/FILE_CHUNK);
  const action=(s,peer,action,more={})=>chatCommand(s,{op:'chat-attachment',profileId:s.me.id,id:peer.me.id,action,...more});
  async function run(latency,window){
    const tag=latency+'-'+window,downloads=path.join(temp,tag);fs.mkdirSync(downloads);
    const io={downloads:()=>downloads,choose:async()=>source,reveal:p=>p};
    const a=open('a-'+tag,'Sender',io),b=open('b-'+tag,'Recipient',io);
    if(!window)for(const peer of [a,b]){
      const signal=peer.friendSignal.bind(peer);peer.friendSignal=kind=>{const m=signal(kind);delete m.fileWindows;return m;};
    }
    await befriend(a,b,latency);
    const sender=a.linksTo(b.me.id)[0],receiver=b.linksTo(a.me.id)[0];
    assert(sender.fileChunks&&receiver.fileChunks);assert.equal(sender.fileWindows,window);assert.equal(receiver.fileWindows,window);
    const requests=[],responses=[],sendRequest=receiver.send.bind(receiver),sendResponse=sender.send.bind(sender);
    receiver.send=m=>{
      if(m.kind==='friend-file'&&['get-chunk','get-window'].includes(m.op))requests.push({op:m.op,pos:m.pos,count:m.count});
      return sendRequest(m);
    };
    sender.send=m=>{
      if(m.kind==='friend-file'&&m.op==='chunk')responses.push(m.pos);
      return sendResponse(m);
    };
    try{
      await action(a,b,'offer');await wait(()=>history(b,a).messages[0]?.attachment.state==='offered');
      assert.deepEqual(fs.readdirSync(downloads),[]);assert.equal(requests.length,0);assert.equal(responses.length,0);
      const messageId=history(b,a).messages[0].id,start=performance.now();
      await action(b,a,'download',{messageId});
      const row=()=>history(b,a).messages.find(m=>m.id===messageId);
      await wait(()=>responses.length>0,10000);
      // The control/chat stream remains usable during a granted bulk window.
      const chatId=crypto.randomUUID();send(a,b,'Chat remains available',chatId);
      await wait(()=>row().attachment.state==='saved',20000);
      const elapsed=performance.now()-start;
      await wait(()=>history(a,b).messages.find(m=>m.id===chatId)?.status==='delivered',10000);
      const saved=await action(b,a,'reveal',{messageId});assert.equal(crypto.createHash('sha256').update(fs.readFileSync(saved)).digest('hex'),expected);
      assert.equal(responses.length,blocks);assert(responses.every((pos,n)=>pos===n*FILE_CHUNK));
      const count=window?FILE_WINDOW:1;
      assert.equal(requests.length,Math.ceil(blocks/count));
      assert(requests.every((r,n)=>r.op===(window?'get-window':'get-chunk')&&r.pos===n*count*FILE_CHUNK&&
        (window?r.count===Math.min(count,blocks-n*count):r.count===undefined)));
      return {elapsed,requests:requests.length};
    }finally{await Promise.all([a.stop(),b.stop()]);}
  }
  for(const latency of [50,100]){
    const old=await run(latency,false),next=await run(latency,true);
    t.diagnostic(`Private fixture RTT ${2*latency}ms: ${data.length} verified bytes, legacy ${Math.round(old.elapsed)}ms/${old.requests} grants (${(data.length/1024**2*1000/old.elapsed).toFixed(2)} MiB/s), window ${Math.round(next.elapsed)}ms/${next.requests} grants (${(data.length/1024**2*1000/next.elapsed).toFixed(2)} MiB/s), x${(old.elapsed/next.elapsed).toFixed(2)}`);
    assert(next.elapsed<old.elapsed,'multi-block window should reduce the RTT-bound transfer time');
  }
});

test('personal file windows admit only granted blocks, retain bounded out-of-order data and discard them on cancel',async t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'link-dm-window-bounds-')),open=lab(t);
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const data=crypto.randomBytes((FILE_WINDOW+1)*FILE_CHUNK+37),source=path.join(temp,'sample.bin'),downloads=path.join(temp,'downloads');
  fs.writeFileSync(source,data);fs.mkdirSync(downloads);
  const io={downloads:()=>downloads,choose:async()=>source,reveal:p=>p};
  const a=open('a','Sender',io),b=open('b','Recipient',io);await befriend(a,b);
  const sender=a.linksTo(b.me.id)[0],receiver=b.linksTo(a.me.id)[0],sendRequest=receiver.send.bind(receiver),sendResponse=sender.send.bind(sender);
  assert(sender.fileWindows&&receiver.fileWindows);
  const action=(s,peer,action,more={})=>chatCommand(s,{op:'chat-attachment',profileId:s.me.id,id:peer.me.id,action,...more});
  await action(a,b,'offer');await wait(()=>history(b,a).messages[0]?.attachment.state==='offered');
  const messageId=history(b,a).messages[0].id;
  // Invalid requests are rejected before creating a read task. Only the
  // ordinary negotiated transfer below may start one for this offer.
  const malformed={kind:'friend-file',to:a.me.id,id:messageId,token:crypto.randomUUID(),op:'get-window'};
  await a.chats.files.receive(sender,{...malformed,pos:0,count:FILE_WINDOW+1});
  await a.chats.files.receive(sender,{...malformed,pos:FILE_CHUNK,count:1});
  await a.chats.files.receive(sender,{...malformed,pos:0,count:1.5});
  assert(!a.chats.files.find('send',b.me.id,messageId));
  let held,release=false,duplicateRequest=false,emitted=[];
  sender.send=m=>{
    if(m.kind==='friend-file'&&m.op==='chunk'){
      emitted.push(m.pos);
      if(m.pos===0&&!held){held=m;return true;}
      if(m.pos===FILE_CHUNK&&release){
        // Force two consecutive chunks to arrive out of order. Respect
        // actual socket backpressure even for this fixture's delayed frame.
        const first=held;held=null;const ok=sendResponse(m);
        void (async()=>{
          await delay(3);
          if(sender.writeBlocked&&!sender.socket.destroyed)await once(sender.socket,'drain');
          if(!sender.socket.destroyed)sendResponse(first);
          // The receiver ignores a duplicate pending offset; inject it via
          // its same parser handler rather than overfilling the TLS queue.
          await b.chats.files.receive(receiver,m);
        })().catch(()=>{});
        return ok;
      }
    }
    return sendResponse(m);
  };
  receiver.send=m=>{
    const ok=sendRequest(m);
    if(m.kind==='friend-file'&&m.op==='get-window'&&!m.pos&&!duplicateRequest){duplicateRequest=true;sendRequest(m);}
    return ok;
  };
  await action(b,a,'download',{messageId});
  const transfer=()=>b.chats.files.find('download',a.me.id,messageId);
  await wait(()=>transfer()?.blocks.size>=2);
  const task=transfer();assert.equal(task.pos,0);assert.equal(task.pending.size+task.blocks.size,FILE_WINDOW);
  assert(task.blocks.size<=FILE_WINDOW);assert([...task.blocks.values()].reduce((sum,b)=>sum+b.length,0)<=FILE_WINDOW*FILE_CHUNK);
  const stale=held;assert(stale);const folder=path.join(downloads,'CRAFTCODE LINK','DM-'+a.me.id.slice(0,12));
  await action(b,a,'cancel',{messageId});
  assert.equal(task.pending.size,0);assert.equal(task.blocks.size,0);assert.deepEqual(fs.readdirSync(folder),[]);
  await wait(()=>!a.chats.files.find('send',b.me.id,messageId));
  // Late bytes from the cancelled window cannot resurrect its part or fill
  // the next transfer's buffers. Retry uses a new token and saves exact bytes.
  sendResponse(stale);held=null;release=true;duplicateRequest=false;emitted=[];
  await action(b,a,'download',{messageId});
  try{await wait(()=>history(b,a).messages[0].attachment.state==='saved',10000);}
  catch(error){t.diagnostic(JSON.stringify({status:history(b,a).messages[0].attachment.state,senderClosed:sender.socket.destroyed,
    emitted,position:transfer()?.pos,pending:transfer()?.pending.size,buffered:transfer()?.blocks.size}));throw error;}
  const saved=await action(b,a,'reveal',{messageId});assert.deepEqual(fs.readFileSync(saved),data);
  assert.equal(emitted.length,Math.ceil(data.length/FILE_CHUNK));assert(emitted.every((pos,n)=>pos===n*FILE_CHUNK));
  await wait(()=>!transfer()&&fs.readdirSync(folder).length===1);
  assert.deepEqual(fs.readdirSync(folder),['sample.bin']);assert.deepEqual(fs.readFileSync(source),data);
});

for(const priority of [false,true])test('four concurrent windows share one paced TLS link without growing its write queue or losing chat, priority='+priority,async t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'link-dm-window-many-')),open=lab(t);
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const data=crypto.randomBytes(2*1024**2+3),source=path.join(temp,'sample.bin'),downloads=path.join(temp,'downloads');
  fs.writeFileSync(source,data);fs.mkdirSync(downloads);
  const io={downloads:()=>downloads,choose:async()=>source,reveal:p=>p};
  const a=open('a','Sender',io),b=open('b','Recipient',io);await befriend(a,b);
  const action=(s,peer,action,more={})=>chatCommand(s,{op:'chat-attachment',profileId:s.me.id,id:peer.me.id,action,...more});
  a.preferFiles=b.preferFiles=priority;
  const sender=a.linksTo(b.me.id)[0],transmit=sender.send.bind(sender),times=[],queues=[];
  sender.send=m=>{
    if(m.kind==='friend-file'&&m.op==='chunk'){times.push(performance.now());queues.push(sender.socket.writableLength);}
    return transmit(m);
  };
  for(let n=0;n<4;n++){await action(a,b,'offer');await wait(()=>history(b,a).messages.length===n+1);}
  const messageIds=history(b,a).messages.map(m=>m.id);
  await Promise.all(messageIds.map(messageId=>action(b,a,'download',{messageId})));
  await wait(()=>times.length>=2);
  const chatId=crypto.randomUUID();send(a,b,'Concurrent chat',chatId);
  await wait(()=>history(a,b).messages.find(m=>m.id===chatId)?.status==='delivered',10000);
  await wait(()=>messageIds.every(id=>history(b,a).messages.find(m=>m.id===id)?.attachment.state==='saved'),20000);
  for(const messageId of messageIds)assert.deepEqual(fs.readFileSync(await action(b,a,'reveal',{messageId})),data);
  await wait(()=>!b.chats.files.transfers.size);
  assert.equal(times.length,messageIds.length*Math.ceil(data.length/FILE_CHUNK));
  if(priority){
    const duration=(times.at(-1)-times[0])/1000;
    assert(messageIds.length*data.length*4/3<=1024**2*(1.1+duration*20),'the contact budget must cover all parallel files');
  }else assert(times.every((at,n)=>n===0||at-times[n-1]>=14),'shared link does not release a burst after several senders wake from drain');
  assert(Math.max(...queues)<=128*1024);assert(!sender.socket.destroyed);
});

const windowBytes=FILE_CHUNK*FILE_WINDOW;
async function resumableLab(t){
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'link-dm-resume-')),open=lab(t);
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const data=crypto.randomBytes(windowBytes*3+37),source=path.join(temp,'sample.bin'),downloads=path.join(temp,'downloads');
  fs.writeFileSync(source,data);fs.mkdirSync(downloads);
  const io=directory=>({downloads:()=>downloads,choose:async()=>source,reveal:p=>p,journal:()=>new PartialJournal(directory)});
  const a=open('a','Sender',io),b=open('b','Recipient',io);await befriend(a,b);
  const action=(s,peer,action,more={})=>chatCommand(s,{op:'chat-attachment',profileId:s.me.id,id:peer.me.id,action,...more});
  const resumeRequests=[],serve=a.chats.files.serve.bind(a.chats.files);
  a.chats.files.serve=(link,m)=>{if(m.op==='resume-window')resumeRequests.push({id:m.id,pos:m.pos});return serve(link,m);};
  const claim=(recipient,id)=>recipient.chats.storage.resumeFor(recipient.chats.storage.message(a.me.id,recipient.chats.epoch(recipient.contact(a.me.id)),id));
  async function offer(recipient){
    const before=history(recipient,a).messages.at(-1)?.id;await action(a,recipient,'offer');
    await wait(()=>history(recipient,a).messages.at(-1)?.id!==before);return history(recipient,a).messages.at(-1).id;
  }
  async function begin(recipient,id){
    await action(recipient,a,'download',{messageId:id});await wait(()=>claim(recipient,id)?.offset>=windowBytes);
    const receipt=claim(recipient,id),prefix=crypto.createHash('sha256').update(data.subarray(0,receipt.offset)).digest('hex');
    assert.equal(receipt.prefixSha,prefix);return receipt;
  }
  const part=receipt=>path.join(downloads,'CRAFTCODE LINK',receipt.room,'.link-'+receipt.token+'.part');
  async function disconnect(recipient){
    recipient.linksTo(a.me.id)[0].socket.destroy();
    await wait(()=>!recipient.linksTo(a.me.id).length&&!a.linksTo(recipient.me.id).length&&!recipient.chats.files.transfers.size&&!recipient.chats.files.closing.size);
  }
  const reopening=()=>open('b',undefined,io);
  const row=(recipient,id)=>history(recipient,a).messages.find(m=>m.id===id);
  return {a,b,data,source,downloads,action,resumeRequests,claim,offer,begin,part,disconnect,reopening,row};
}

test('a consented verified file window resumes after disconnect and after profile restart from the saved checkpoint',async t=>{
  const lab=await resumableLab(t),{a,data,action,claim,offer,begin,part,disconnect,reopening,resumeRequests,row}=lab;
  let b=lab.b;
  const id=await offer(b);
  assert.equal(claim(b,id),null);assert.deepEqual(fs.readdirSync(lab.downloads),[]);
  await begin(b,id);await disconnect(b);
  const paused=claim(b,id);assert(paused.offset>=windowBytes&&paused.offset<data.length);
  assert.equal(row(b,id).attachment.state,'reconnecting');assert.equal(row(b,id).attachment.pos,paused.offset);
  assert(fs.existsSync(part(paused)));
  const publicState=JSON.stringify(transferStatus(b,{op:'transfer-status',profileId:b.me.id,profileDevice:b.me.device}));
  const exported=JSON.stringify(await require('../src/direct/identity.cjs').unseal(await b.export('fixture passphrase'),'fixture passphrase'));
  for(const secret of [paused.token,paused.root,paused.identity,paused.prefixSha,part(paused)]){
    assert(!publicState.includes(secret));assert(!exported.includes(secret));
  }
  const stored=fs.readFileSync(b.store.chatHistory.file);
  for(const secret of [paused.root,paused.identity,paused.prefixSha,paused.person,paused.origin])assert(!stored.includes(Buffer.from(secret)));
  await connect(a,b);
  // The actual retry uses a new wire token and the same authenticated file
  // offer; no extra receiver click. The 5 s reconnect backoff is bounded.
  await wait(()=>row(b,id).attachment.state==='saved',12000);
  assert.deepEqual(resumeRequests.find(r=>r.id===id),{id,pos:paused.offset});
  assert.deepEqual(fs.readFileSync(await action(b,a,'reveal',{messageId:id})),data);
  await wait(()=>!b.chats.files.transfers.size&&!b.chats.files.closing.size);
  assert.equal(claim(b,id),null);

  const second=await offer(b),notRequested=await offer(b);
  await begin(b,second);
  const expected=claim(b,second);await b.stop();await wait(()=>!a.linksTo(b.me.id).length);
  const prefixFile=part(expected);assert(fs.existsSync(prefixFile));
  // Simulate bytes written just before a crash without the checkpoint commit.
  // Keep the entire fixture below the offered size and damage only its tail.
  assert(fs.statSync(prefixFile).size<data.length);fs.appendFileSync(prefixFile,Buffer.from('uncommitted tail'));
  const store=b.store,profile=store.read(),journal=new PartialJournal(b.testProfileDirectory);
  store.chatHistory.open(b.me);const claims=store.chatHistory.resumeClaims(profile);store.chatHistory.close();
  assert.equal(claims.size,1);const checkpoint=claims.get(expected.token);assert(checkpoint);
  await journal.recover(lab.downloads,claims);assert(fs.existsSync(prefixFile));
  b=reopening();
  const transfers=transferStatus(b,{op:'transfer-status',profileId:b.me.id,profileDevice:b.me.device});
  assert.equal(transfers.find(r=>r.id===second)?.status,'reconnecting');assert.equal(transfers.find(r=>r.id===second)?.done,checkpoint.offset);
  assert.equal(claim(b,notRequested),null);
  await connect(a,b);await wait(()=>row(b,second).attachment.state==='saved',10000);
  assert.deepEqual(resumeRequests.find(r=>r.id===second),{id:second,pos:checkpoint.offset});
  assert(!resumeRequests.some(r=>r.id===notRequested));assert.equal(row(b,notRequested).attachment.state,'offered');
  assert.deepEqual(fs.readFileSync(await action(b,a,'reveal',{messageId:second})),data);
  await wait(()=>!b.chats.files.transfers.size&&!b.chats.files.closing.size);assert(!fs.existsSync(prefixFile));assert.equal(claim(b,second),null);
});

test('resume verifies the durable prefix as a distinct cancellable local stage, including another disconnect during verification',async t=>{
  const {ShelfStorage}=require('../src/files/storage.cjs');
  for(const mode of ['complete','cancel','disconnect'])await t.test(mode,async t=>{
    const lab=await resumableLab(t),{a,action,claim,offer,begin,part,disconnect,reopening,resumeRequests,row}=lab;
    let b=lab.b;const id=await offer(b);await begin(b,id);await disconnect(b);
    const receipt=claim(b,id),original=ShelfStorage.prototype.reopen,progress=[];
    await b.stop();b=reopening();
    let release,intercepted=false,entered=false;const gate=new Promise(resolve=>{release=resolve;});
    ShelfStorage.prototype.reopen=async function(meta,room,record,onProgress){
      if(intercepted||record.token!==receipt.token)return original.call(this,meta,room,record,onProgress);
      intercepted=true;
      if(mode==='cancel'){entered=true;await gate;}
      const result=await original.call(this,meta,room,record,verified=>{
        onProgress(verified);progress.push(verified);
        const view=row(b,id).attachment;assert.equal(view.state,'preparing');assert.equal(view.pos,receipt.offset);
        assert.equal(view.verified,verified);assert.equal(view.bytesPerSecond,0);assert.equal(resumeRequests.length,0);
      });
      if(mode!=='cancel'){entered=true;await gate;}
      return result;
    };
    try{
    await connect(a,b);await wait(()=>entered,8000);
    const snapshot=()=>transferStatus(b,{op:'transfer-status',profileId:b.me.id,profileDevice:b.me.device}).find(r=>r.id===id);
    const status=snapshot();assert.equal(status.status,'preparing');assert.equal(status.done,receipt.offset);assert.equal(status.verifyTotal,receipt.offset);
    assert.equal(status.verified,mode==='cancel'?0:receipt.offset);assert.equal(status.rate,0);assert.deepEqual(status.actions,['cancel']);
    assert.equal(resumeRequests.length,0);
    if(mode==='cancel'){
      const cancel=transferAction(b,{op:'transfer-action',profileId:b.me.id,profileDevice:b.me.device,scope:'dm',contact:a.me.id,id,action:'cancel'});
      await wait(()=>claim(b,id)===null);release();await cancel;
      assert(!fs.existsSync(part(receipt)));assert.equal(resumeRequests.length,0);assert.notEqual(snapshot().status,'preparing');return;
    }
    assert(progress.length>=2&&progress.every((v,i)=>i===0?v>0:v>progress[i-1]&&v-progress[i-1]<=512*1024));assert.equal(progress.at(-1),receipt.offset);
    if(mode==='disconnect'){
      // Recovery must not depend on the periodic discovery tick.
      b.chats.tick=()=>{};
      // Disconnect in the last local check, after opening the exact part but
      // before returning its file id to the attachment task.
      b.linksTo(a.me.id)[0].socket.destroy();await wait(()=>!b.linksTo(a.me.id).length);release();
      await wait(()=>!b.chats.files.closing.size&&!a.linksTo(b.me.id).length);
      assert.equal(claim(b,id)?.offset,receipt.offset);assert(fs.existsSync(part(receipt)));assert.equal(resumeRequests.length,0);
      await connect(a,b);
    }else release();
    await wait(()=>row(b,id).attachment.state==='saved',12000);
    assert.deepEqual(resumeRequests[0],{id,pos:receipt.offset});assert.deepEqual(fs.readFileSync(await action(b,a,'reveal',{messageId:id})),lab.data);
    }finally{release();ShelfStorage.prototype.reopen=original;}
  });
});

test('waiting direct downloads lose resume consent on cancel, history clear, blocking and explicit profile exit',async t=>{
  for(const reason of ['cancel','clear','block','profile-exit'])await t.test(reason,async t=>{
    const lab=await resumableLab(t),{a,action,claim,offer,begin,part,disconnect,resumeRequests}=lab;
    let b=lab.b;const id=await offer(b);
    await begin(b,id);await disconnect(b);const receipt=claim(b,id),filename=part(receipt);assert(fs.existsSync(filename));
    if(reason==='cancel')await action(b,a,'cancel',{messageId:id});
    else if(reason==='clear'){
      // Simulate an unavailable former download root during cleanup. The
      // durable journal remains, but deleting the message revokes its claim.
      b.chats.files.io.downloadRoots=()=>[];
      chatCommand(b,{op:'chat-clear',id:a.me.id});
      await wait(()=>!b.chats.files.closing.size);assert(fs.existsSync(filename));
      const claims=b.store.chatHistory.resumeClaims(b.store.read());assert.equal(claims.size,0);
      await new PartialJournal(b.testProfileDirectory).recover(lab.downloads,claims);
    }else if(reason==='block')b.forget(a.me.id,true);
    else if(reason==='profile-exit'){await b.stop(false);b=lab.reopening();}
    await wait(()=>!b.chats.files.closing.size&&!fs.existsSync(filename));
    assert.equal(b.store.chatHistory.resumeRecords().length,0);
    if(reason!=='block'){
      await connect(a,b);await b.chats.files.resumeWaiting();assert.equal(resumeRequests.length,0);
      assert(!b.chats.files.transfers.size);
    }
  });
});

test('resume rechecks source authorization, source SHA and retained prefix before publishing or requesting new bytes',async t=>{
  for(const reason of ['withdrawn','changed-source','changed-prefix','replaced-part','changed-root'])await t.test(reason,async t=>{
    const lab=await resumableLab(t),{a,action,claim,offer,begin,part,disconnect,reopening,resumeRequests,row}=lab;
    let b=lab.b;const id=await offer(b);await begin(b,id);await disconnect(b);
    const receipt=claim(b,id),filename=part(receipt);assert(fs.existsSync(filename));
    if(reason==='withdrawn')await action(a,b,'withdraw',{messageId:id});
    else if(reason==='changed-source')fs.writeFileSync(lab.source,Buffer.alloc(lab.data.length,0x6a));
    else if(reason==='changed-prefix'){
      const handle=fs.openSync(filename,'r+');try{fs.writeSync(handle,Buffer.from([lab.data[0]^0xff]),0,1,0);}finally{fs.closeSync(handle);}
    }else if(reason==='replaced-part'){
      fs.renameSync(filename,filename+'.fixture-original');fs.writeFileSync(filename,'unrelated local replacement');
    }
    await b.stop();b=reopening();
    if(reason==='changed-root'){
      const newRoot=path.join(path.dirname(lab.downloads),'new-downloads');fs.mkdirSync(newRoot);
      b.chats.files.io.downloads=()=>newRoot;b.chats.files.io.downloadRoots=()=>[newRoot,lab.downloads];
    }
    await connect(a,b);
    await wait(()=>row(b,id).attachment.state===(reason==='withdrawn'?'withdrawn':'failed'),10000);
    await wait(()=>!b.chats.files.transfers.size&&!b.chats.files.closing.size);
    assert.equal(claim(b,id),null);assert.equal(resumeRequests.length,['withdrawn','changed-source'].includes(reason)?1:0);
    if(reason==='replaced-part')assert.equal(fs.readFileSync(filename,'utf8'),'unrelated local replacement');
    else assert(!fs.existsSync(filename));
    if(reason==='changed-root')assert.deepEqual(fs.readdirSync(b.chats.files.io.downloads()),[]);
    await assert.rejects(action(b,a,'reveal',{messageId:id}));
  });
});

test('ordinary old-window peers cannot retain a restart checkpoint or request a resume range',async t=>{
  const lab=await resumableLab(t),{a,b,action,claim,offer,disconnect}=lab;
  // They may know the preceding eight-block protocol, but have not agreed
  // to nonzero initial offsets. Retention and resume remain opt-in.
  a.linksTo(b.me.id)[0].fileResume=false;b.linksTo(a.me.id)[0].fileResume=false;
  const id=await offer(b);await action(b,a,'download',{messageId:id});
  await wait(()=>lab.row(b,id).attachment.pos>=FILE_CHUNK);
  assert.equal(claim(b,id),null);await disconnect(b);
  const folder=path.join(lab.downloads,'CRAFTCODE LINK','DM-'+a.me.id.slice(0,12));
  assert.deepEqual(fs.readdirSync(folder),[]);assert.equal(b.store.chatHistory.resumeRecords().length,0);
});

test('identity comparison is symmetric, local, durable and tied to the exact profile and certified device list',async t=>{
  const open=lab(t);let a=open('verify-a','A'),b=open('verify-b','B');
  await befriend(a,b);
  const report=(s,p)=>chatCommand(s,{op:'chat-security',profileId:s.me.id,id:p.me.id});
  const verify=(s,p,fingerprint,verified,devices=report(s,p).devices.map(d=>d.id))=>
    chatCommand(s,{op:'chat-verify',profileId:s.me.id,id:p.me.id,fingerprint,verified,devices});
  const first=report(a,b),second=report(b,a);
  assert.equal(first.code,second.code);assert.match(first.code,/^(?:[A-F0-9]{8} ){7}[A-F0-9]{8}$/);
  assert.equal(first.verifiedAt,null);assert.equal(first.connection,'encrypted');assert.deepEqual(first.transports,['TLS1.3']);
  assert.equal(first.localStorageProtected,true);
  assert.throws(()=>verify(a,b,'0'.repeat(64),true));assert.throws(()=>verify(a,b,first.fingerprint,'yes'));
  assert.throws(()=>chatCommand(a,{op:'chat-verify',profileId:a.me.id,id:b.me.id,fingerprint:first.fingerprint,verified:true}));
  assert.throws(()=>chatCommand(a,{op:'chat-verify',id:b.me.id,fingerprint:first.fingerprint,verified:true}));
  assert.throws(()=>chatCommand(a,{op:'chat-security',profileId:b.me.id,id:b.me.id}));
  assert.throws(()=>chatCommand(a,{op:'chat-security',profileId:a.me.id,id:b.me.id,root:a.profile.root}));
  const marked=verify(a,b,first.fingerprint,true);assert(marked.verifiedAt>0);assert(marked.devices.every(d=>d.checked));
  assert.equal(report(b,a).verifiedAt,null);
  const epoch=a.chats.epoch(a.contact(b.me.id));
  b.linksTo(a.me.id)[0].send({kind:'chat-verify',id:b.me.id,fingerprint:first.fingerprint,verified:false});
  await delay(20);assert.equal(report(a,b).verifiedAt,marked.verifiedAt);
  await a.stop();a=open('verify-a');assert.equal(report(a,b).verifiedAt,marked.verifiedAt);assert.equal(report(a,b).connection,'offline');
  assert.equal(a.chats.epoch(a.contact(b.me.id)),epoch);
  a.save({...a.profile,name:'Renamed'});assert.equal(report(a,b).code,first.code);
  const nextDevice=crypto.randomBytes(32).toString('hex');a.setFriend({...a.contact(b.me.id),devices:[...a.contact(b.me.id).devices,nextDevice]});
  assert(report(a,b).devicesChanged);assert(report(a,b).verifiedAt);assert(!report(a,b).devices.at(-1).checked);
  assert.throws(()=>verify(a,b,first.fingerprint,true,first.devices.map(d=>d.id)),/Список устройств изменился/);
  assert.equal(report(a,b).verifiedAt,marked.verifiedAt);assert(report(a,b).devicesChanged);
  assert.throws(()=>verify(a,b,first.fingerprint,true,[first.devices[0].id,first.devices[0].id]),/Список устройств изменился/);
  verify(a,b,first.fingerprint,true);assert(!report(a,b).devicesChanged);
  chatCommand(a,{op:'chat-verify',profileId:a.me.id,id:b.me.id,fingerprint:first.fingerprint,verified:false});
  assert.equal(report(a,b).verifiedAt,null);
  verify(a,b,first.fingerprint,true);
  const exported=await a.export('private verification password');
  const {unseal}=require('../src/direct/identity.cjs');assert.equal((await unseal(exported,'private verification password')).contactChecks,undefined);
  a.forget(b.me.id,true);assert.equal(a.profile.contactChecks[b.me.id],undefined);assert.throws(()=>report(a,b));
  const state=JSON.stringify(marked);assert(!state.includes(a.profile.root));assert(!state.includes(a.profile.device));
});

test('encrypted history rejects cross-dialog ciphertext substitution and modified authentication tags',t=>{
  const open=lab(t),a=open('encrypted-a','A'),b=open('encrypted-b','B'),c=open('encrypted-c','C');
  for(const peer of [b,c])a.setFriend(friend(peer.me,'friend'));
  send(a,b,'Confidential fixture message for B');send(a,c,'Confidential fixture message for C');
  const db=a.chats.storage.db,rows=db.prepare('SELECT n,payload FROM messages ORDER BY n').all();
  assert.equal(rows.length,2);
  assert(!fs.readFileSync(a.chats.storage.file).includes(Buffer.from('Confidential fixture')));
  db.prepare('UPDATE messages SET payload=? WHERE n=?').run(rows[1].payload,rows[0].n);
  assert.throws(()=>history(a,b));assert.equal(history(a,c).messages[0].text,'Confidential fixture message for C');
  const modified=Buffer.from(rows[0].payload);modified[modified.length-1]^=1;
  db.prepare('UPDATE messages SET payload=? WHERE n=?').run(modified,rows[0].n);assert.throws(()=>history(a,b));
  db.prepare('UPDATE messages SET payload=? WHERE n=?').run(rows[0].payload,rows[0].n);
  assert.equal(history(a,b).messages[0].text,'Confidential fixture message for B');
});

test('offline text, immutable files, images and recordings survive restart and wait for explicit download',async t=>{
  const open=lab(t),root=fs.mkdtempSync(path.join(os.tmpdir(),'link-offline-files-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source=path.join(root,'archive.zip'),downloads=path.join(root,'downloads');fs.mkdirSync(downloads);
  const data=crypto.randomBytes(740000),photo=Buffer.from('89504e470d0a1a0a0123','hex');fs.writeFileSync(source,data);
  const io={downloads:()=>downloads,choose:async()=>source,reveal:p=>p,askCamera:async()=>true};
  let a=open('sender','Sender',io),b=open('recipient','Recipient',io);await befriend(a,b);
  await b.stop();await wait(()=>!a.linksTo(b.me.id).length);
  const command=(s,p,action,more={})=>chatCommand(s,{op:'chat-attachment',id:p.me.id,profileId:s.me.id,action,...more});
  const voice=Buffer.concat([Buffer.from('1a45dfa3','hex'),crypto.randomBytes(93)]),circle=Buffer.concat([voice,Buffer.from('circle')]);
  send(a,b,'Offline text');await command(a,b,'offer');await a.chats.files.offer(b.me.id,undefined,undefined,{name:'Image.png',bytes:photo},'Photo caption');
  for(const [kind,bytes] of [['voice',voice],['circle',circle]])await command(a,b,'clip',{kind,bytes});
  const requestId=crypto.randomUUID();assert(await command(a,b,'camera',{requestId}));await command(a,b,'camera-end',{requestId});
  assert(history(a,b).messages.every(m=>m.status==='pending'));fs.unlinkSync(source);
  assert(!fs.readFileSync(a.chats.storage.file).includes(data.subarray(0,64)));
  await a.stop();a=open('sender',undefined,io);b=open('recipient',undefined,io);
  await connect(a,b);await wait(()=>history(a,b).messages.every(m=>m.status==='delivered'));
  const rows=history(b,a).messages;assert.equal(rows.length,5);assert.equal(rows[0].text,'Offline text');assert.equal(rows[2].text,'Photo caption');
  assert.deepEqual(fs.readdirSync(downloads),[]);
  for(const [index,expected] of [data,photo,voice,circle].entries()){
    const messageId=rows[index+1].id;await command(b,a,'download',{messageId});
    await wait(()=>history(b,a).messages.find(m=>m.id===messageId).attachment.state==='saved');
    assert.deepEqual(fs.readFileSync(await command(b,a,'reveal',{messageId})),expected);
  }
  await command(a,b,'withdraw',{messageId:rows[1].id});
  assert.equal(a.chats.storage.db.prepare('SELECT count(*) AS n FROM attachment_parts').get().n,0);
  await b.stop();await wait(()=>!a.linksTo(b.me.id).length);fs.writeFileSync(source,data);
  await command(a,b,'offer');assert(a.chats.storage.db.prepare('SELECT count(*) AS n FROM attachment_parts').get().n>0);
  a.forget(b.me.id,true);assert.equal(a.chats.storage.db.prepare('SELECT count(*) AS n FROM attachment_parts').get().n,0);
  assert.deepEqual(fs.readFileSync(source),data);
});

test('only visible messages acknowledged by their addressed device gain read receipts, including after offline restart',async t=>{
  const open=lab(t);let a=open('a','A'),b=open('b','B');await befriend(a,b);
  const ids=[crypto.randomUUID(),crypto.randomUUID()];send(a,b,'First',ids[0]);send(a,b,'Second',ids[1]);
  await wait(()=>history(a,b).messages.every(m=>m.status==='delivered'));
  const through={op:'chat-read',id:a.me.id,ids:[ids[1]],profileId:b.me.id};
  assert.equal(chatCommand(b,through,false).readApplied,false);assert.equal(history(b,a).unread,2);
  const row=a.chats.storage.message(b.me.id,a.chats.epoch(a.contact(b.me.id)),ids[1]),out=a.linksTo(b.me.id)[0];
  const forged={kind:'friend-read',to:a.me.id,origin:a.me.device,items:[[row.id,row.seq]]};
  b.linksTo(a.me.id)[0].send({...forged,items:[[row.id,row.seq+1]]});b.linksTo(a.me.id)[0].send({...forged,origin:b.me.device});
  const device=crypto.randomBytes(32).toString('hex'),extra={...out,card:{...out.card,device},send:()=>true};
  a.setFriend({...a.contact(b.me.id),devices:[...a.contact(b.me.id).devices,device]});a.links.add(extra);
  a.chats.readPacket(extra,forged);a.links.delete(extra);await delay(10);
  assert(history(a,b).messages.every(m=>m.status==='delivered'));
  await a.stop();await wait(()=>!b.linksTo(a.me.id).length);
  assert.equal(chatCommand(b,through).unread,1);await b.stop();b=open('b');a=open('a');await connect(a,b);
  await wait(()=>history(a,b).messages[1].status==='read');assert.equal(history(a,b).messages[0].status,'delivered');
  await wait(()=>b.chats.storage.db.prepare('SELECT count(*) AS n FROM message_reads').get().n===1);
  assert.equal(history(b,a).unread,1);await a.stop();a=open('a');assert.equal(history(a,b).messages[1].status,'read');
});

test('legacy peers use the original block size and delivery receipt without claiming a read',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'link-legacy-files-')),open=lab(t);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const filename=path.join(root,'file.bin'),bytes=crypto.randomBytes(95000);fs.writeFileSync(filename,bytes);
  const io={downloads:()=>root,choose:async()=>filename,reveal:p=>p};
  const a=open('a','A',io),b=open('b','B',io);
  for(const s of [a,b]){
    const signal=s.friendSignal.bind(s);s.friendSignal=kind=>{const m=signal(kind);delete m.readReceipts;delete m.fileChunks;return m;};
  }
  await befriend(a,b);
  const link=a.linksTo(b.me.id)[0],send=link.send.bind(link),blocks=[];
  link.send=m=>{if(m.kind==='friend-file'&&typeof m.data==='string')blocks.push([m.op,m.data.length]);return send(m);};
  const cmd=(s,p,action,fields={})=>chatCommand(s,{op:'chat-attachment',profileId:s.me.id,id:p.me.id,action,...fields});
  await cmd(a,b,'offer');await wait(()=>history(a,b).messages[0]?.status==='delivered');
  const messageId=history(a,b).messages[0].id;chatCommand(b,{op:'chat-read',id:a.me.id,ids:[messageId]});
  await cmd(b,a,'download',{messageId});await wait(()=>history(b,a).messages[0].attachment.state==='saved');
  assert.deepEqual(fs.readFileSync(await cmd(b,a,'reveal',{messageId})),bytes);
  assert.equal(blocks.length,4);assert(blocks.every(([op,size])=>op==='block'&&size<=32768));
  assert.equal(history(a,b).messages[0].status,'delivered');
});

test('a large offline offer survives restart and can be withdrawn to unblock an older recipient',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'link-large-offer-')),open=lab(t);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source=path.join(root,'large-offer.iso'),size=256*1024**2+1;
  fs.writeFileSync(source,'sample');fs.truncateSync(source,size);
  const io={downloads:()=>root,choose:async()=>source,reveal:p=>p};
  let a=open('a','Sender',io),b=open('b','Recipient',io);
  await befriend(a,b);await b.stop();await wait(()=>!a.linksTo(b.me.id).length);
  const action=(s,p,action,fields={})=>chatCommand(s,{op:'chat-attachment',profileId:s.me.id,id:p.me.id,action,...fields});
  await action(a,b,'offer');const offered=history(a,b).messages[0];
  assert.equal(offered.attachment.originalRequired,true);assert(a.chats.footprint().bytes<2*1024**2);
  await a.stop();a=open('a',undefined,io);b=open('b',undefined,io);
  const signal=b.friendSignal.bind(b);b.friendSignal=kind=>{const m=signal(kind);delete m.largeFiles;return m;};
  await connect(a,b);
  await wait(()=>history(a,b).messages[0].attachment.state==='update-required');
  await assert.rejects(action(a,b,'offer'),/256 МиБ/);
  send(a,b,'Next message');
  assert.equal(history(b,a).messages.length,0);
  await action(a,b,'withdraw',{messageId:offered.id});
  await wait(()=>history(b,a).messages.length===2);
  const received=history(b,a).messages;
  assert.equal(received[0].attachment,undefined);assert.match(received[0].text,/Доступ отозван/);
  assert.equal(received[1].text,'Next message');assert.equal(fs.statSync(source).size,size);
});

test('attachment metadata and ranged reads preserve offsets crossing 4 GiB and reject oversize offers',async()=>{
  const {validMeta,MAX_FILE}=require('../src/files/attachment-meta.cjs');
  const {ShelfStorage,BLOCK}=require('../src/files/storage.cjs');
  const source=new ShelfStorage(),pos=Math.ceil(4*1024**3/BLOCK)*BLOCK,size=pos+37;
  const meta={name:'test.iso',size,sha:'1'.repeat(64)};
  assert(validMeta(meta));assert(validMeta({...meta,size:MAX_FILE}));assert(!validMeta({...meta,size:MAX_FILE+1}));
  assert(!validMeta({...meta,name:'test.webm',clip:'circle'}));
  let offset;
  source.sources.set('test',{size,stamp:2,stat:async()=>({size,mtimeMs:2}),read:async (bytes,start,length,position)=>{
    offset=position;bytes.fill(0x6d,start,start+length);return {bytesRead:length};
  }});
  const tail=await source.readBytes('test',pos,8*BLOCK);
  assert.equal(offset,pos);assert.deepEqual(tail,Buffer.alloc(37,0x6d));await source.close();
});

test('running out of download space cancels the sender, removes partial bytes and permits an immediate retry',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'link-file-space-')),open=lab(t);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source=path.join(root,'build.iso'),data=crypto.randomBytes(1024**2+11);
  fs.writeFileSync(source,data);
  const io={downloads:()=>root,choose:async()=>source,reveal:p=>p};
  const a=open('sender','Sender',io),b=open('receiver','Recipient',io);await befriend(a,b);
  const command=(s,p,action,fields={})=>chatCommand(s,{op:'chat-attachment',profileId:s.me.id,id:p.me.id,action,...fields});
  await command(a,b,'offer');await wait(()=>history(b,a).messages.length);
  const messageId=history(b,a).messages[0].id,fsAsync=require('node:fs/promises');
  const realStatfs=fsAsync.statfs;
  const lowSpace=t.mock.method(fsAsync,'statfs',async dir=>({...await realStatfs(dir),bavail:0}));
  await assert.rejects(command(b,a,'download',{messageId}),/Недостаточно места/);
  lowSpace.mock.restore();
  const realOpen=fsAsync.open;
  let failedAt;
  const diskFault=t.mock.method(fsAsync,'open',async (...args)=>{
    const handle=await realOpen(...args);
    if(String(args[0]).endsWith('.part')){
      const write=handle.write.bind(handle);
      handle.write=async (buffer,start,length,pos)=>{
        if(pos>0){failedAt=pos;throw Object.assign(Error('test disk full'),{code:'ENOSPC'});}
        return write(buffer,start,length,pos);
      };
    }
    return handle;
  });
  await command(b,a,'download',{messageId});
  await wait(()=>history(b,a).messages[0].attachment.state==='disk-full');
  diskFault.mock.restore();assert(failedAt>0);
  await wait(()=>!a.chats.files.find('send',b.me.id,messageId));
  const dir=path.join(root,'CRAFTCODE LINK','DM-'+a.me.id.slice(0,12));assert.deepEqual(fs.readdirSync(dir),[]);
  await command(b,a,'download',{messageId});await wait(()=>history(b,a).messages[0].attachment.state==='saved');
  assert.deepEqual(fs.readFileSync(await command(b,a,'reveal',{messageId})),data);
  await wait(()=>!b.chats.files.find('download',a.me.id,messageId));
  assert.deepEqual(fs.readdirSync(dir),['build.iso']);assert.deepEqual(fs.readFileSync(source),data);
});

test('private attachments require a confirmed peer and a receiver click; TLS transfer, restart, retries, revoke and cleanup use real files',async t=>{
  const open=lab(t),temp=fs.mkdtempSync(path.join(os.tmpdir(),'link-dm-attachments-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const downloads=path.join(temp,'received'),fixture=path.join(temp,'Photo.png');
  fs.mkdirSync(downloads);
  const payload=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),crypto.randomBytes(512*1024+19)]);
  fs.writeFileSync(fixture,payload);
  const io={downloads:()=>downloads,choose:async()=>fixture,askCamera:async()=>false,reveal:name=>name};
  const call=(s,peer,action,fields={})=>chatCommand(s,{op:'chat-attachment',profileId:s.me.id,id:peer.me.id,action,...fields});
  let a=open('a','Anna',io),b=open('b','Boris',io);
  await assert.rejects(call(a,b,'offer'));await befriend(a,b);
  assert.throws(()=>chatCommand(a,{op:'chat-attachment',profileId:b.me.id,id:b.me.id,action:'offer'}));
  await assert.rejects(call(a,b,'offer',{path:fixture}));assert.equal(await call(a,b,'camera',{requestId:crypto.randomUUID()}),false);
  const offer=async()=>{
    const previous=history(b,a).messages.at(-1)?.id;await call(a,b,'offer');
    await wait(()=>history(b,a).messages.at(-1)?.id!==previous);
    return history(b,a).messages.at(-1);
  };
  const first=await offer(), fields={messageId:first.id};
  assert.equal(first.attachment.state,'offered');assert.deepEqual(fs.readdirSync(downloads),[]);
  const transferScope=s=>({profileId:s.me.id,profileDevice:s.me.device});
  const transferRow=()=>transferStatus(b,{op:'transfer-status',...transferScope(b)}).find(r=>r.id===first.id);
  const transferOp=action=>transferAction(b,{op:'transfer-action',...transferScope(b),scope:'dm',contact:a.me.id,id:first.id,action});
  assert.equal(transferRow().status,'offered');assert.deepEqual(transferRow().actions,['download']);
  assert(!JSON.stringify(transferRow()).includes(fixture));
  await assert.rejects(call(b,a,'preview',fields));await assert.rejects(call(b,a,'reveal',fields));
  assert.equal(first.attachment.sha,crypto.createHash('sha256').update(payload).digest('hex'));
  assert.equal(fs.readFileSync(a.store.chatHistory.file).includes(Buffer.from(fixture)),false);
  await a.stop();await wait(()=>b.linksTo(a.me.id).length===0);a=open('a',undefined,io);await connect(a,b);
  await wait(()=>history(b,a).messages[0].attachment.state==='offered');
  await transferOp('download');
  await wait(()=>history(b,a).messages[0].attachment.state==='saved');
  assert.equal(transferRow().status,'saved');assert.equal(transferRow().done,payload.length);
  const location=await transferOp('reveal');
  assert.deepEqual(fs.readFileSync(location),payload);
  const photo=await call(b,a,'preview',fields);assert.equal(photo.type,'image/png');assert.deepEqual(photo.bytes,payload);
  b.strict=true;
  assert.deepEqual((await call(b,a,'preview',fields)).bytes,payload);
  assert.equal(await call(b,a,'reveal',fields),location);
  await assert.rejects(call(b,a,'offer'));
  b.strict=false;
  assert.equal(fs.readFileSync(b.store.chatHistory.file).includes(Buffer.from(location)),false);
  const second=await offer(),id2={messageId:second.id},folder=path.dirname(location);
  await call(b,a,'download',id2);await wait(()=>history(b,a).messages.at(-1).attachment.pos>0);
  await call(b,a,'cancel',id2);assert.deepEqual(fs.readdirSync(folder),[path.basename(location)]);
  assert.equal(transferStatus(b,{op:'transfer-status',...transferScope(b)}).find(r=>r.id===second.id).status,'cancelled');
  fs.writeFileSync(fixture,Buffer.from('source was replaced'));
  await call(b,a,'download',id2);await wait(()=>history(b,a).messages.at(-1).attachment.state==='failed');
  await wait(()=>fs.readdirSync(folder).length===1);
  assert.deepEqual(fs.readdirSync(folder),[path.basename(location)]);
  fs.writeFileSync(fixture,payload);
  await call(b,a,'download',id2);await wait(()=>history(b,a).messages.at(-1).attachment.pos>0);
  await call(a,b,'withdraw',id2);await wait(()=>history(b,a).messages.at(-1).attachment.state==='withdrawn');
  await wait(()=>fs.readdirSync(folder).length===1);await assert.rejects(call(b,a,'download',id2));
  const clip=Buffer.concat([Buffer.from('1a45dfa3','hex'),crypto.randomBytes(32000)]);
  await call(a,b,'clip',{kind:'voice',bytes:clip});
  await wait(()=>history(b,a).messages.at(-1).attachment.clip==='voice');
  const clipId={messageId:history(b,a).messages.at(-1).id};
  await a.stop();await wait(()=>b.linksTo(a.me.id).length===0);a=open('a',undefined,io);await connect(a,b);
  await wait(()=>a.snapshot().friends[0].chat.files);
  const localClip=await call(a,b,'preview',clipId);assert.deepEqual(localClip.bytes,clip);
  await call(b,a,'download',clipId);await wait(()=>history(b,a).messages.at(-1).attachment.state==='saved');
  assert.deepEqual((await call(b,a,'preview',clipId)).bytes,clip);
  const offlineOffer=await offer();
  await wait(()=>history(a,b).messages.at(-1).status==='delivered');
  await a.stop();await wait(()=>b.linksTo(a.me.id).length===0);a=open('a',undefined,io);a.strict=true;
  await call(a,b,'withdraw',{messageId:offlineOffer.id});
  assert.equal(history(a,b).messages.at(-1).attachment.state,'withdrawn');a.strict=false;
  await connect(a,b);await wait(()=>history(b,a).messages.at(-1).attachment.state==='offered');
  await call(b,a,'download',{messageId:offlineOffer.id});await wait(()=>history(b,a).messages.at(-1).attachment.state==='withdrawn');
  await offer();
  const third={messageId:history(b,a).messages.at(-1).id};
  await call(b,a,'download',third);await wait(()=>history(b,a).messages.at(-1).attachment.pos>0);
  b.forget(a.me.id,true);await wait(()=>fs.readdirSync(folder).every(name=>!name.endsWith('.part')));
  assert.equal(transferStatus(b,{op:'transfer-status',...transferScope(b)}).length,0);
  await assert.rejects(call(b,a,'download',third));assert.equal(b.chats.footprint().messages,0);
  assert.equal(a.store.chatHistory.db.prepare("SELECT count(*) AS n FROM attachment_data WHERE kind='clip'").get().n,1);
  chatCommand(a,{op:'chat-clear',id:b.me.id});
  assert.equal(a.store.chatHistory.db.prepare('SELECT count(*) AS n FROM attachment_data').get().n,0);
});

test('optional local download cleanup survives text clears and restart, respects other offers, modified files and pre-index history',async t=>{
  const open=lab(t), temp=fs.mkdtempSync(path.join(os.tmpdir(),'link-clean-downloads-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const original=path.join(temp,'original.txt');
  fs.writeFileSync(original,'user-owned file');
  let chosen=original;
  const io={downloads:()=>temp,choose:async()=>chosen,reveal:filename=>filename};
  const a=open('first','Ann',io),c=open('third','Chris',io);
  let b=open('second','Ben',io);
  await befriend(a,b);await befriend(c,b);
  const attachment=(s,peer,action,extra={})=>chatCommand(s,{op:'chat-attachment',id:peer.me.id,profileId:s.me.id,action,...extra});
  async function receive(kind){
    const before=history(b,a).messages.at(-1)?.id;
    if(kind)await attachment(a,b,'clip',{kind,bytes:Buffer.concat([Buffer.from('1a45dfa3','hex'),crypto.randomBytes(140)])});
    else await attachment(a,b,'offer');
    await wait(()=>history(b,a).messages.at(-1)?.id!==before);
    const messageId=history(b,a).messages.at(-1).id;
    await attachment(b,a,'download',{messageId});
    await wait(()=>history(b,a).messages.at(-1).attachment.state==='saved');
    return attachment(b,a,'reveal',{messageId});
  }
  const used=await receive(),voice=await receive('voice'),changed=await receive('circle');
  const keep=path.join(path.dirname(voice),'personally saved.txt');
  fs.writeFileSync(keep,'manual');fs.appendFileSync(changed,'edited');
  // This fixture has an old saved-path row with no independent receipt.
  const last=b.chats.storage.message(a.me.id,b.chats.epoch(b.contact(a.me.id)),history(b,a).messages.at(-1).id);
  b.chats.storage.forgetDownload(last.seq);
  chosen=used;await attachment(b,c,'offer');
  await wait(()=>history(c,b).messages.some(m=>m.attachment));
  const clear=(s,peer,extra={})=>chatCommand(s,{op:peer?'chat-clear':'chat-clear-all',...(peer && {id:peer.me.id}),profileId:s.me.id,...extra});
  assert.throws(()=>clear(b,a,{deleteDownloads:'yes'}));
  assert.throws(()=>clear(b,a,{deleteDownloads:true,path:original}));
  assert.throws(()=>chatCommand(b,{op:'chat-clear',id:a.me.id,deleteDownloads:true}));
  assert.equal(clear(b,a).messages.length,0);
  for(const name of [used,voice,changed,keep,original])assert(fs.existsSync(name));
  assert(b.snapshot().friends.find(f=>f.id===a.me.id).chat.downloads);
  assert(!fs.readFileSync(b.chats.storage.file).includes(Buffer.from(voice)));
  await b.stop();b=open('second',undefined,io);
  io.downloads=()=>{throw Object.assign(Error('offline volume'),{code:'EACCES'});};
  const unavailable=await clear(b,a,{deleteDownloads:true});
  assert.equal(unavailable.failed,2);assert(b.snapshot().chatStorage.downloads);
  const newer=path.join(temp,'new download location');fs.mkdirSync(newer);
  io.downloads=()=>newer;
  io.downloadRoots=()=>[newer,temp];
  const result=await clear(b,a,{deleteDownloads:true});
  assert.deepEqual(result,{removed:1,kept:2,failed:0});
  assert(!fs.existsSync(voice));assert.equal(fs.readFileSync(used,'utf8'),'user-owned file');
  assert(fs.readFileSync(changed).subarray(-6).equals(Buffer.from('edited')));
  assert.equal(history(b,c).messages.length,1);assert.equal(history(a,b).messages.length,3);
  assert.deepEqual(await clear(b,null,{deleteDownloads:true}),{removed:1,kept:0,failed:0});
  assert(!fs.existsSync(used));assert(fs.existsSync(original));assert(fs.existsSync(changed));assert(fs.existsSync(keep));
  assert(!b.snapshot().chatStorage.downloads);
  assert.deepEqual(await clear(b,null,{deleteDownloads:true}),{removed:0,kept:0,failed:0});
});

test('download cleanup checks the file identity and never follows a replaced conversation folder',async t=>{
  const {fileIdentity,removeSavedDownload}=require('../src/files/saved-download.cjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'link-clean-identity-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const person='a'.repeat(64),dir=path.join(root,'CRAFTCODE LINK','DM-'+person.slice(0,12));
  const filename=path.join(dir,'note.txt'),bytes=Buffer.from('same bytes');
  fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(filename,bytes);
  const receipt={filename,person,size:bytes.length,sha:crypto.createHash('sha256').update(bytes).digest('hex'),
    identity:fileIdentity(fs.statSync(filename,{bigint:true}))};
  fs.renameSync(filename,filename+'.original');fs.writeFileSync(filename,bytes);
  assert.equal(await removeSavedDownload(root,receipt,()=>true),'kept');
  assert.deepEqual(fs.readFileSync(filename),bytes);
  const elsewhere=path.join(root,'user folder');
  fs.renameSync(dir,elsewhere);fs.symlinkSync(elsewhere,dir,'junction');
  assert.equal(await removeSavedDownload(root,{...receipt,identity:undefined},()=>true),'kept');
  assert.deepEqual(fs.readFileSync(filename),bytes);
});

test('personal text uses confirmed TLS contacts, survives restart offline, and is ACKed only once after durable storage',async t=>{
  const open=lab(t);
  let a=open('a','Anna'),b=open('b','Boris');
  assert.throws(()=>send(a,b,'no grant'));
  await befriend(a,b);
  await b.stop();await wait(()=>!a.linksTo(b.me.id).length);
  const id=crypto.randomUUID(),text='Секретная проверка 🟢';
  assert.equal(send(a,b,text,id).messages[0].status,'pending');
  assert.equal(send(a,b,text,id).messages.length,1);
  assert.throws(()=>send(a,b,'different',id));assert.throws(()=>send(a,b,'x'.repeat(4001)));
  assert.equal(fs.readFileSync(a.store.chatHistory.file).includes(Buffer.from(text)),false);
  await a.stop();a=open('a');b=open('b');
  assert.equal(history(a,b).messages[0].status,'pending');
  await connect(a,b);
  await wait(()=>history(a,b).messages[0].status==='delivered');
  assert.deepEqual(history(b,a).messages.map(r=>[r.text,r.direction,r.id,r.status]),[[text,'in',id,'received']]);
  assert(b.chatEvents.every(e=>e.type==='direct-chat-updated'&&!('text' in e)));
  assert.equal(b.snapshot().chatStorage.bytes,fs.statSync(b.store.chatHistory.file).size);
  const second=send(a,b,'Следом').messages.at(-1);
  await wait(()=>history(b,a).unread===2);
  assert.equal(chatCommand(b,{op:'chat-read',id:a.me.id,through:id}).unread,1);
  assert.equal(chatCommand(b,{op:'chat-read',id:a.me.id,through:second.id}).unread,0);
  assert.throws(()=>chatCommand(b,{op:'chat-clear-all',profileId:a.me.id}));
  assert.throws(()=>chatCommand(b,{op:'chat-clear'}));
  assert.throws(()=>chatCommand(b,{op:'chat-clear-all',id:a.me.id}));
  b.strict=true;assert.throws(()=>send(b,a,'strict'));
  assert.equal(chatCommand(b,{op:'chat-clear',id:a.me.id,profileId:b.me.id}).messages.length,0);
  assert.equal(history(a,b).messages.length,2);
  await b.stop();b=open('b');assert.equal(history(b,a).messages.length,0);
});

test('a lost ACK, local clear and reconnect acknowledge the retry without restoring deleted text',async t=>{
  const open=lab(t);let a=open('a','Anna'),b=open('b','Boris');
  await befriend(a,b);
  const inbound=b.linksTo(a.me.id)[0],transmit=inbound.send.bind(inbound);
  inbound.send=m=>m.kind==='friend-text-ack'?true:transmit(m);
  const receive=b.store.chatHistory.receive.bind(b.store.chatHistory);
  b.store.chatHistory.receive=()=>{throw Error('disk offline');};
  const id=send(a,b,'Один раз').messages[0].id;
  await wait(()=>b.issue);
  assert.equal(history(b,a).messages.length,0);assert.equal(history(a,b).messages[0].status,'pending');
  b.store.chatHistory.receive=receive;
  // Reconnect the sender so its same durable outbox item is sent again immediately.
  await a.stop();await wait(()=>!b.linksTo(a.me.id).length);a=open('a');
  const original=b.message.bind(b);let seq;
  b.message=(link,msg)=>{
    if(msg.kind==='friend-text'){
      seq=msg.seq;
      const send=link.send.bind(link);link.send=m=>m.kind==='friend-text-ack'?true:send(m);
    }
    return original(link,msg);
  };
  await connect(a,b);await wait(()=>history(b,a).messages.length===1);
  assert.equal(history(a,b).messages[0].status,'pending');
  const link=a.linksTo(b.me.id)[0];
  a.message(link,{kind:'friend-text-ack',to:b.me.id,origin:a.me.device,id,seq});
  a.message(link,{kind:'friend-text-ack',to:a.me.id,origin:b.me.device,id,seq});
  assert.equal(history(a,b).messages[0].status,'pending');
  chatCommand(b,{op:'chat-clear-all'});await b.stop();await a.stop();a=open('a');b=open('b');
  await connect(a,b);await wait(()=>history(a,b).messages[0].status==='delivered');
  assert.equal(history(b,a).unread,0);assert.deepEqual(history(b,a).messages,[]);
});

test('SQLite full leaves earlier history intact, withholds ACK, and retries after space returns',async t=>{
  const open=lab(t);let a=open('a','Anna');const b=open('b','Boris');
  await befriend(a,b);
  send(a,b,'Сохранено');await wait(()=>history(a,b).messages[0].status==='delivered');
  const db=b.store.chatHistory.db,pages=db.prepare('PRAGMA page_count').get().page_count;
  db.exec('PRAGMA max_page_count='+pages);
  const text='界'.repeat(4000),id=send(a,b,text).messages[1].id;
  await wait(()=>b.issue==='Не удалось сохранить личную переписку на этом ПК.');
  assert.equal(history(a,b).messages[1].status,'pending');
  assert.deepEqual(history(b,a).messages.map(r=>r.text),['Сохранено']);
  assert.equal(b.snapshot().chatStorage.messages,1);
  db.exec('PRAGMA max_page_count=1000000');
  await a.stop();await wait(()=>!b.linksTo(a.me.id).length);a=open('a');
  await connect(a,b);await wait(()=>history(a,b).messages[1].status==='delivered');
  assert.deepEqual(history(b,a).messages.map(r=>r.id),history(a,b).messages.map(r=>r.id));
  assert.equal(history(b,a).messages[1].id,id);
});

test('encrypted pages retain old conversations beyond 512 messages, support stable cursors, and shrink after a local clear',async t=>{
  const open=lab(t);let a=open('a','Anna');
  const b=open('b','Boris'),c=open('c','Carol');
  for(const other of [b,c])a.setFriend(friend(other.me,'friend'));
  const sequences=new Map();
  for(const other of [b,c]){
    const ids=[],epoch=a.chats.epoch(a.contact(other.me.id));
    for(let i=0;i<270;i++){
      const id=crypto.randomUUID();
      const text=other.me.name+' '+i+' '+'a'.repeat(2000);
      a.store.chatHistory.enqueue(other.me.id,epoch,id,text);
      const {seq}=a.store.chatHistory.oldest(other.me.id,epoch);
      assert(a.store.chatHistory.acknowledge(other.me.id,epoch,id,seq));
      ids.push(id);
    }
    sequences.set(other.me.id,ids);
  }
  await a.stop();a=open('a');
  const before=a.snapshot().chatStorage;
  assert.equal(before.messages,540);
  assert.equal(before.bytes,fs.statSync(a.store.chatHistory.file).size);
  for(const other of [b,c]){
    let page=history(a,other),ids=page.messages.map(r=>r.id);
    assert.equal(ids.length,128);assert(page.hasMore);
    while(page.hasMore){
      page=chatCommand(a,{op:'chat-history',id:other.me.id,before:page.messages[0].id});
      ids=[...page.messages.map(r=>r.id),...ids];
    }
    assert.deepEqual(ids,sequences.get(other.me.id));
  }
  chatCommand(a,{op:'chat-clear',id:b.me.id});
  assert.equal(a.snapshot().chatStorage.messages,270);
  assert(a.snapshot().chatStorage.bytes<before.bytes);
  assert.equal(history(a,c).messages.length,128);
  assert.deepEqual(history(a,b).messages,[]);
  assert(chatCommand(a,{op:'chat-clear-all'}));
  assert.equal(a.snapshot().chatStorage.messages,0);
  await a.stop();a=open('a');assert.deepEqual(history(a,c).messages,[]);
});

test('two certified devices share a contact, receive once each across duplicate routes, and keep independent histories',async t=>{
  const open=lab(t),a=open('a','Anna'),b=open('b','Boris'),c=open('c');
  await befriend(a,b);
  const pass='a local transfer passphrase';
  await c.import(await b.export(pass),pass);
  assert.equal(c.me.id,b.me.id);assert.notEqual(c.me.device,b.me.device);
  await connect(a,c);await connect(a,b);
  await wait(()=>a.linksTo(b.me.id).filter(l=>l.chatCapable).length===3 && c.snapshot().friends[0].chat.supported);
  send(a,b,'Два устройства');await wait(()=>history(b,a).messages.length===1 && history(c,a).messages.length===1);
  assert.equal(history(b,a).messages[0].id,history(c,a).messages[0].id);
  send(b,a,'С первого');send(c,a,'Со второго');
  await wait(()=>history(a,b).unread===2);
  assert.deepEqual(history(a,b).messages.slice(1).map(r=>r.text).sort(),['С первого','Со второго']);
  chatCommand(c,{op:'chat-clear-all'});assert.equal(history(b,a).messages.length,2);
  await c.stop();fs.copyFileSync(b.store.chatHistory.file,c.store.chatHistory.file);
  c.start();assert.throws(()=>history(c,a),/недоступна/);
  // Match the profile reset path. A live service may still be saving its state.
  await c.stop(false);
  c.store.erase();assert.equal(fs.existsSync(c.store.chatHistory.file),false);
  assert(fs.existsSync(b.store.chatHistory.file));
});

test('a damaged pending message stays isolated from the friend list and can be cleared locally',async t=>{
  const open=lab(t);let a=open('a','Anna');const b=open('b','Boris');
  a.setFriend(friend(b.me,'friend'));send(a,b,'One local message');
  a.store.chatHistory.db.exec('UPDATE messages SET payload=zeroblob(64)');
  await a.stop();a=open('a');
  const state=a.snapshot();
  assert.equal(state.friends.length,1);assert.equal(state.chatStorage.messages,1);
  assert.throws(()=>history(a,b));
  assert.equal(chatCommand(a,{op:'chat-clear',id:b.me.id}).messages.length,0);
  assert.equal(a.snapshot().chatStorage.messages,0);
});

test('blocking an offline contact cancels queued text across a restart and renewed friendship',async t=>{
  const open=lab(t);let a=open('a','Anna'),b=open('b','Boris');
  await befriend(a,b);await b.stop();await wait(()=>!a.linksTo(b.me.id).length);
  for(let i=0;i<24;i++)send(a,b,'queued '+i);
  assert.throws(()=>send(a,b,'over limit'),/заполнена/);
  a.forget(b.me.id,true);
  assert.throws(()=>send(a,b,'blocked'));assert.throws(()=>history(a,b));
  await a.stop();a=open('a');b=open('b');assert.throws(()=>send(a,b,'blocked'));
  a.unblock(b.me.id);a.add(b.card());await connect(a,b);
  await wait(()=>a.snapshot().friends[0]?.chat.supported);
  assert.deepEqual(history(a,b).messages,[]);assert.deepEqual(history(b,a).messages,[]);
  send(a,b,'После подтверждения');await wait(()=>history(a,b).messages[0].status==='delivered');
  assert.equal(history(b,a).messages[0].text,'После подтверждения');
});

const sendReply=(s,peer,text,replyTo,clientId=crypto.randomUUID())=>chatCommand(s,{
  op:'chat-send',profileId:s.me.id,profileDevice:s.me.device,id:peer.me.id,text,clientId,replyTo});

test('text replies keep encrypted references through offline restart, both directions, retries and read receipts',async t=>{
  const open=lab(t);let a=open('a','A'),b=open('b','B');await befriend(a,b);
  const original=crypto.randomUUID(),back=crypto.randomUUID(),answer=crypto.randomUUID();
  const phrase='Private fixture text '+('😀'.repeat(240));
  send(a,b,phrase,original);await wait(()=>history(a,b).messages[0].status==='delivered');
  const wire=[];
  const bLink=b.linksTo(a.me.id)[0],transmit=bLink.send.bind(bLink);
  bLink.send=m=>{if(m.kind==='friend-text')wire.push(m);return transmit(m);};
  sendReply(b,a,'Reply to incoming',original,back);await wait(()=>history(b,a).messages.at(-1).status==='delivered');
  const left=history(a,b).messages.at(-1),right=history(b,a).messages.at(-1);
  assert.equal(left.replyTo.direction,'out');assert.equal(right.replyTo.direction,'in');
  assert.equal(left.replyTo.id,original);assert.equal(right.replyTo.id,original);
  assert.equal(Array.from(left.replyTo.text).length,160);assert.equal(left.replyTo.text,right.replyTo.text);
  assert.deepEqual(wire[0].replyTo,{id:original,direction:'in'});assert(!JSON.stringify(wire[0]).includes('Private fixture text'));
  chatCommand(a,{op:'chat-read',profileId:a.me.id,id:b.me.id,ids:[back]});
  await wait(()=>history(b,a).messages.at(-1).status==='read');
  await b.stop();await wait(()=>!a.linksTo(b.me.id).length);
  sendReply(a,b,'Reply to own',original,answer);
  assert.equal(history(a,b).messages.at(-1).replyTo.direction,'out');assert.equal(history(a,b).messages.at(-1).status,'pending');
  sendReply(a,b,'Reply to own',original,answer);assert.equal(history(a,b).messages.length,3);
  assert.throws(()=>sendReply(a,b,'Reply to own',back,answer));
  assert.throws(()=>send(a,b,'Reply to own',answer));
  assert(!fs.readFileSync(a.chats.storage.file).includes(Buffer.from(original)));
  assert(!fs.readFileSync(a.chats.storage.file).includes(Buffer.from('Private fixture text')));
  await a.stop();a=open('a');b=open('b');
  assert.equal(history(a,b).messages.at(-1).replyTo.id,original);
  await connect(a,b);await wait(()=>history(a,b).messages.at(-1).status==='delivered');
  assert.equal(history(b,a).messages.at(-1).replyTo.direction,'in');assert.equal(history(b,a).messages.at(-1).replyTo.id,original);
  assert.equal(history(b,a).messages.length,3);
});

test('reply validation uses current conversation, device and available original; absent original does not block delivery',async t=>{
  const open=lab(t),a=open('a','A'),b=open('b','B'),c=open('c','C');await befriend(a,b);a.setFriend(friend(c.me,'friend'));
  const bc=crypto.randomUUID(),other=crypto.randomUUID();send(a,b,'Original',bc);send(a,c,'Unrelated',other);
  await wait(()=>history(a,b).messages[0].status==='delivered');
  const cmd={op:'chat-send',id:b.me.id,profileId:a.me.id,profileDevice:a.me.device,text:'Fixture response',replyTo:bc};
  assert.throws(()=>chatCommand(a,{...cmd,profileDevice:b.me.device}));
  assert.throws(()=>chatCommand(a,{...cmd,profileDevice:undefined}));
  assert.throws(()=>chatCommand(a,{...cmd,replyTo:other}));
  assert.throws(()=>chatCommand(a,{...cmd,replyTo:{id:bc,text:'untrusted'}}));
  assert.throws(()=>chatCommand(a,{...cmd,clientId:bc}));
  assert.equal(a.chats.replyTarget(b.me.id,a.chats.epoch(a.contact(b.me.id)),{id:bc,direction:'in'},'other'),null);
  assert.equal(a.chats.replyTarget(b.me.id,a.chats.epoch(a.contact(b.me.id)),{id:other,direction:'out'},'other'),null);
  chatCommand(b,{op:'chat-clear',id:a.me.id});
  sendReply(a,b,'Original cleared on receiver',bc);await wait(()=>history(a,b).messages.at(-1).status==='delivered');
  assert.equal(history(a,b).messages.at(-1).replyTo.id,bc);assert.equal(history(b,a).messages[0].replyTo,undefined);
  send(a,b,'Following message');await wait(()=>history(b,a).messages.length===2);
  chatCommand(a,{op:'chat-clear',id:b.me.id});assert.throws(()=>chatCommand(a,cmd));
  assert.equal(history(a,b).messages.length,0);assert.equal(history(a,c).messages[0].id,other);
});

test('reply compatibility preserves ordinary text and ACK for peers without negotiated reply support',async t=>{
  const open=lab(t),a=open('a','A'),b=open('b','Legacy B');
  const signal=b.friendSignal.bind(b);b.friendSignal=kind=>{const m=signal(kind);delete m.replies;return m;};
  await befriend(a,b);
  assert.equal(a.linksTo(b.me.id)[0].replyCapable,false);
  const wire=[],link=a.linksTo(b.me.id)[0],transmit=link.send.bind(link);link.send=m=>{if(m.kind==='friend-text')wire.push(m);return transmit(m);};
  const original=crypto.randomUUID();send(a,b,'Before capability',original);await wait(()=>history(a,b).messages[0].status==='delivered');
  sendReply(a,b,'Compatible text',original);await wait(()=>history(a,b).messages.at(-1).status==='delivered');
  assert.equal(history(a,b).messages.at(-1).replyTo.id,original);assert.equal(history(b,a).messages.at(-1).text,'Compatible text');
  assert.equal(history(b,a).messages.at(-1).replyTo,undefined);assert(wire.every(m=>!Object.hasOwn(m,'replyTo')));
});

test('manual pause survives reconnect and resumes only on explicit request',async t=>{
  const {a,b,data,offer,begin,action,claim,disconnect,resumeRequests}=await resumableLab(t);
  const messageId=await offer(b),ref={messageId};
  await begin(b,messageId);
  await action(b,a,'pause',ref);
  const paused=claim(b,messageId);
  assert(paused.paused);
  await disconnect(b);await connect(a,b);await b.chats.files.resumeWaiting();
  assert.equal(history(b,a).messages[0].attachment.state,'paused');
  assert.equal(resumeRequests.length,0);
  await action(b,a,'resume',ref);
  await wait(()=>history(b,a).messages[0].attachment.state==='saved');
  assert.equal(resumeRequests[0].pos,paused.offset);
  assert.deepEqual(fs.readFileSync(await action(b,a,'reveal',ref)),data);
});

test('library publishes only to invited profiles and installs verified game over TLS',{timeout:240000},async t=>{
  const open=lab(t),a=open('author','Developer'),b=open('player','Player'),c=open('other','Other');
  const root=await fs.promises.mkdtemp(path.join(os.tmpdir(),'link-library-tls-'));
  t.after(()=>fs.promises.rm(root,{recursive:true,force:true,maxRetries:5}));
  await befriend(a,b);await befriend(a,c);
  const local=await a.library.addRoot(root),other=await b.library.addRoot(root);
  const source=process.env.LINK_QA_LIBRARY_ZIP||path.join(root,'demo');
  if(!process.env.LINK_QA_LIBRARY_ZIP){
    fs.mkdirSync(source);fs.writeFileSync(path.join(source,'Demo.exe'),crypto.randomBytes(5*1024**2+13));
  }
  const draft=await a.library.draft(source,local.id);
  const card={title:'Demo',description:'Private',version:'1',changes:'',requirements:'Windows',art:[]};
  const key=await a.library.publish({draft:draft.draft,entry:draft.executables[0],friends:[b.me.id],groups:[],until:0,channel:'playtest',card});
  const refresh=async s=>{const link=s.library.network.link(a.me.id);assert(link);s.library.network.next.delete(link);await s.library.network.sync(link);};
  await refresh(c);assert.equal(c.library.rows.size,0);
  await refresh(b);
  const row=b.library.rows.get(key);assert(row);
  const ref=b.library.network.ref(row);
  await assert.rejects(c.library.network.wire.request(c.library.network.link(a.me.id),'manifest',{...ref,offset:0}));
  row.task={rootId:other.id,buildId:ref.buildId,status:'waiting'};
  b.library.start(key);await wait(()=>!b.library.jobs.has(key),200000,100);
  const result=b.library.rows.get(key);assert(result.current,result.task?.error);
  const dest=await b.library.project(other.id,key);
  const folder=path.join(dest.versions,result.current.id);
  const {verifyInstallation}=require('../src/library/install.cjs');
  assert.deepEqual(await verifyInstallation(folder,result.current.build),[]);
  assert.equal(result.current.build.bytes,draft.bytes);
  t.diagnostic('Verified installed bytes: '+draft.bytes);
  const audience=(friends,until=0)=>require('../src/library/commands.cjs').command(a.library,{op:'audience',key,profile:a.me.id,friends,groups:[],until});
  await assert.rejects(audience([c.me.id],Date.now()-1));
  await audience([c.me.id]);await refresh(c);await refresh(b);
  assert.equal(c.library.rows.get(key).envelope.header.buildId,ref.buildId);
  assert(b.library.rows.get(key).revoked);
  await assert.rejects(b.library.network.wire.request(b.library.network.link(a.me.id),'manifest',{...ref,offset:0}));
  await audience([b.me.id]);await refresh(b);await refresh(c);
  assert(!b.library.rows.get(key).revoked&&c.library.rows.get(key).revoked);
  if(!process.env.LINK_QA_LIBRARY_ZIP){
    // Change only the last byte in a generated fixture. Never alter an external build.
    const demo=path.join(source,'Demo.exe'),data=fs.readFileSync(demo);
    data[data.length-1]^=1;fs.writeFileSync(demo,data);
    const changed=await a.library.draft(source,local.id);
    await a.library.publish({key,draft:changed.draft,entry:'Demo.exe',friends:[b.me.id],groups:[],until:0,
      channel:'playtest',card:{...card,version:'2'}});
    await refresh(b);
    const action=op=>require('../src/library/commands.cjs').command(b.library,{key,profile:b.me.id,op,rootId:other.id});
    const expected=data.length-4*1024**2;
    assert.equal((await action('estimate')).download,expected);
    const original=a.library.network.serveBlock.bind(a.library.network);
    let bytes=0;
    a.library.network.serveBlock=async(...args)=>{
      const part=await original(...args);bytes+=Buffer.from(part,'base64').length;return part;
    };
    await action('install');await wait(()=>!b.library.jobs.has(key),60000);
    assert.equal(bytes,expected);assert((await action('verify')).valid);
    const updated=b.library.rows.get(key).current;
    assert.equal(updated.version,'2');
    assert.deepEqual(fs.readFileSync(path.join(dest.versions,updated.id,'Demo.exe')),data);
    await action('rollback');assert.equal(b.library.rows.get(key).current.id,result.current.id);
    t.diagnostic('Changed game content received via TLS: '+bytes+' / '+data.length+' bytes');
  }
  a.library.withdrawn(key);await refresh(b);
  assert(b.library.rows.get(key).revoked);
  assert.deepEqual(await verifyInstallation(folder,result.current.build),[]);
});

test('library volunteer serves verified parts only on live publisher consent',async t=>{
  const open=lab(t),a=open('a','Dev'),b=open('b','Seed'),c=open('c','Player');
  await befriend(a,b);await befriend(a,c);await befriend(b,c);
  const root=await fs.promises.mkdtemp(path.join(os.tmpdir(),'link-seeding-'));
  t.after(()=>fs.promises.rm(root,{recursive:true,force:true,maxRetries:5}));
  const source=path.join(root,'demo');fs.mkdirSync(source);
  fs.writeFileSync(path.join(source,'Demo.exe'),crypto.randomBytes(1024**2));
  const cmd=(s,op,more={})=>require('../src/library/commands.cjs').command(s.library,{profile:s.me.id,op,...more});
  const local=await a.library.addRoot(root);
  const draft=await a.library.draft(source,local.id);
  const card={title:'Demo',description:'',version:'1',changes:'',requirements:'',art:[]};
  const key=await a.library.publish({draft:draft.draft,entry:draft.executables[0],friends:[b.me.id,c.me.id],groups:[],until:0,channel:'playtest',card});
  const refresh=async s=>{const link=s.library.network.link(a.me.id);s.library.network.next.delete(link);await s.library.network.sync(link);};
  await refresh(b);await refresh(c);
  const install=async s=>{
    const location=await s.library.addRoot(root);
    await cmd(s,'install',{rootId:location.id,key});
    await wait(()=>!s.library.jobs.has(key));assert((await cmd(s,'verify',{key})).valid);
  };
  await install(b);
  const row=b.library.rows.get(key),ref=b.library.network.ref(row);
  const sha=row.current.build.files[0].parts[0],network=c.library.network;
  const ask=()=>network.wire.request(network.link(b.me.id),'seed-block',{...ref,sha,offset:0});
  await assert.rejects(ask);
  let reads=0;
  const server=b.library.network,serve=server.serveBlock.bind(server);
  server.serveBlock=(...args)=>{reads++;return serve(...args);};
  await cmd(b,'share',{key});await install(c);
  assert(reads>0);
  await cmd(a,'revoke',{key});await assert.rejects(ask);
});

test('library restarts a paused install from verified blocks and stops when publisher revokes access',async t=>{
  const open=lab(t),a=open('author','Dev');
  let b=open('player','Player');await befriend(a,b);
  const base=await fs.promises.mkdtemp(path.join(os.tmpdir(),'link-install-'));
  t.after(()=>fs.promises.rm(base,{recursive:true,force:true,maxRetries:5}));
  const source=path.join(base,'game');fs.mkdirSync(source);
  fs.writeFileSync(path.join(source,'Demo.exe'),crypto.randomBytes(9*1024**2));
  const author=await a.library.addRoot(base),dest=await b.library.addRoot(base);
  const draft=await a.library.draft(source,author.id);
  const key=await a.library.publish({draft:draft.draft,entry:draft.executables[0],friends:[b.me.id],groups:[],until:0,
    channel:'playtest',card:{title:'Test',version:'1',description:'',changes:'',art:[],requirements:''}});
  const action=(op,extra={})=>require('../src/library/commands.cjs').command(b.library,{key,profile:b.me.id,op,...extra});
  const refresh=async()=>{
    const l=b.library.network.link(a.me.id);b.library.network.next.delete(l);await b.library.network.sync(l);
  };
  await refresh();
  await action('install',{rootId:dest.id});
  await wait(()=>b.library.jobs.get(key)?.done>=4*1024**2,30000);
  await action('pause');await b.stop();await wait(()=>!a.linksTo(b.me.id).length);
  b=open('player');await connect(a,b);
  await wait(()=>b.library.network.link(a.me.id));await refresh();
  assert.equal((await action('list')).games[0].transfer.status,'paused');
  const estimate=await action('estimate',{rootId:dest.id});
  assert(estimate.download<=5*1024**2&&estimate.download>0);
  await action('resume');await wait(()=>!b.library.jobs.has(key),30000);
  assert((await action('verify')).valid);
  const original=b.library.rows.get(key).current.id;
  fs.writeFileSync(path.join(source,'Demo.exe'),crypto.randomBytes(9*1024**2));
  const next=await a.library.draft(source,author.id);
  await a.library.publish({key,draft:next.draft,entry:next.executables[0],friends:[b.me.id],groups:[],until:0,
    channel:'playtest',card:{title:'Test',version:'2',description:'',changes:'',art:[],requirements:''}});
  await refresh();assert((await action('list')).games[0].update);
  await action('install',{rootId:dest.id});await wait(()=>b.library.jobs.get(key)?.done>=4*1024**2,30000);
  a.library.withdrawn(key);await refresh();
  await wait(()=>!b.library.jobs.has(key));
  assert.equal(b.library.rows.get(key).current.id,original);
  assert((await action('verify')).valid);
  await assert.rejects(action('install',{rootId:dest.id}));
});

test('library sharing follows a certified profile, installation consent stays local and blocking removes direct grants',async t=>{
  const open=lab(t),a=open('author','Developer'),b=open('device1','Player'),c=open('device2');
  await befriend(a,b);
  const pass=crypto.randomBytes(18).toString('hex');
  await c.import(await b.export(pass),pass);await connect(a,c);
  await wait(()=>b.library.network.link(a.me.id)&&c.library.network.link(a.me.id));
  const root=await fs.promises.mkdtemp(path.join(os.tmpdir(),'link-library-device-'));
  t.after(()=>fs.promises.rm(root,{recursive:true,force:true,maxRetries:5}));
  const source=path.join(root,'demo');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'Demo.exe'),crypto.randomBytes(100));
  const author=await a.library.addRoot(root),target=await b.library.addRoot(root);
  const draft=await a.library.draft(source,author.id);
  const key=await a.library.publish({draft:draft.draft,entry:'Demo.exe',friends:[b.me.id],groups:[],until:0,
    channel:'playtest',card:{title:'Demo',version:'1',changes:'',description:'',requirements:'',art:[]}});
  for(const s of [b,c]){
    const link=s.library.network.link(a.me.id);s.library.network.next.delete(link);await s.library.network.sync(link);
    assert(s.library.rows.has(key));assert(!s.library.rows.get(key).task);
  }
  await require('../src/library/commands.cjs').command(b.library,{profile:b.me.id,op:'install',key,rootId:target.id});
  await wait(()=>!b.library.jobs.has(key));assert(b.library.rows.get(key).current);
  assert(!c.library.rows.get(key).current);assert.equal(c.library.roots.length,0);
  assert.notEqual(b.library.file,c.library.file);
  a.forget(b.me.id,true);
  await wait(()=>!b.library.network.link(a.me.id)&&!c.library.network.link(a.me.id));
  assert.deepEqual(a.library.rows.get(key).friends,[]);
  const installed=b.library.rows.get(key).current;
  const game=path.join((await b.library.project(target.id,key)).versions,installed.id,'Demo.exe');
  const journal=b.library.file;
  await b.stop();assert(fs.existsSync(journal));
  b.store.erase();
  assert(!fs.existsSync(journal));assert(fs.existsSync(game));
});

test('group playtest is limited to accepted members and stops serving immediately on leave',async t=>{
  const open=lab(t),a=open('author','Developer'),b=open('tester','Player'),c=open('outsider','Other');
  await befriend(a,b);await befriend(a,c);
  const act=(s,op,args={})=>s.groups.command({op:'group-'+op,...args});
  const {id}=await act(a,'create',{name:'Test group'});
  await act(a,'invite',{id,person:b.me.id});await wait(()=>b.groups.snapshot().invites.length);
  const root=await fs.promises.mkdtemp(path.join(os.tmpdir(),'link-library-group-'));
  t.after(()=>fs.promises.rm(root,{recursive:true,force:true,maxRetries:5}));
  const source=path.join(root,'demo');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'Demo.exe'),crypto.randomBytes(1024));
  const local=await a.library.addRoot(root),draft=await a.library.draft(source,local.id);
  const key=await a.library.publish({draft:draft.draft,entry:'Demo.exe',friends:[],groups:[id],until:0,
    channel:'playtest',card:{title:'Game',version:'1',changes:'',description:'',requirements:'',art:[]}});
  const refresh=async s=>{const link=s.library.network.link(a.me.id);s.library.network.next.delete(link);await s.library.network.sync(link);};
  await refresh(b);assert(!b.library.rows.has(key));
  await act(b,'answer',{id,accept:true});await wait(()=>a.groups.authority(id).members.length===2);
  await refresh(b);await refresh(c);
  assert(!c.library.rows.has(key));assert.deepEqual(b.library.rows.get(key).groups,[id]);
  const ref=b.library.network.ref(b.library.rows.get(key));
  const manifest=()=>b.library.network.wire.request(b.library.network.link(a.me.id),'manifest',{...ref,offset:0});
  assert(await manifest());
  await act(b,'leave',{id});await assert.rejects(manifest);
  await refresh(b);assert(b.library.rows.get(key).revoked);
});

test('library resumes an offline consent and an interrupted source without re-downloading verified blocks',async t=>{
  const open=lab(t),a=open('author','Developer'),b=open('tester','Player');
  await befriend(a,b);
  const base=await fs.promises.mkdtemp(path.join(os.tmpdir(),'link-offline-game-'));
  t.after(()=>fs.promises.rm(base,{recursive:true,force:true,maxRetries:5}));
  const source=path.join(base,'game');fs.mkdirSync(source);
  const bytes=9*1024**2;
  fs.writeFileSync(path.join(source,'Demo.exe'),crypto.randomBytes(bytes));
  const author=await a.library.addRoot(base),dest=await b.library.addRoot(base);
  const draft=await a.library.draft(source,author.id);
  const key=await a.library.publish({draft:draft.draft,entry:draft.executables[0],friends:[b.me.id],groups:[],until:0,
    channel:'playtest',card:{title:'Test',version:'1',description:'',changes:'',art:[],requirements:''}});
  const action=op=>require('../src/library/commands.cjs').command(b.library,{key,profile:b.me.id,op,rootId:dest.id});
  const lib=b.library;
  const disconnect=async()=>{
    for(const l of a.linksTo(b.me.id))l.socket.destroy();
    await wait(()=>!lib.network.link(a.me.id)&&!a.library.network.link(b.me.id));
  };
  const link=lib.network.link(a.me.id);lib.network.next.delete(link);await lib.network.sync(link);
  await disconnect();await action('install');await wait(()=>!lib.jobs.has(key));
  assert.equal((await action('list')).games[0].transfer.status,'waiting');
  const fetch=lib.network.fetch.bind(lib.network),completed=[];
  lib.network.fetch=async(...args)=>{
    if(completed.length===1&&lib.network.link(a.me.id)&&!interrupted){interrupted=true;await disconnect();}
    const result=await fetch(...args);completed.push(args[1]);return result;
  };
  let interrupted=false;
  await connect(a,b);await wait(()=>lib.network.link(a.me.id));lib.tick();
  await wait(()=>interrupted&&!lib.jobs.has(key),60000);
  assert.equal((await action('list')).games[0].transfer.status,'waiting');
  assert.equal(completed.length,1);
  await connect(a,b);await wait(()=>lib.network.link(a.me.id));lib.tick();
  await wait(()=>!lib.jobs.has(key),60000);assert((await action('verify')).valid);
  assert.equal(completed.length,3);assert.equal(new Set(completed).size,3);
  assert.equal(lib.rows.get(key).current.build.bytes,bytes);
});
