'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),tls=require('node:tls');
const crypto=require('node:crypto'),{fork}=require('node:child_process'),{once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {DirectService}=require('../src/direct/service.cjs');
const {ProfileStore}=require('../src/direct/identity.cjs');
const {chatCommand}=require('../src/direct/personal-chats.cjs');
const {createRoomCertificate}=require('../src/core/certificate.cjs');
const {FILE_CHUNK,FILE_WINDOW}=require('../src/direct/links.cjs');
const {fileIdentity}=require('../src/files/saved-download.cjs');

const windowBytes=FILE_CHUNK*FILE_WINDOW;
async function wait(check,ms=12000){
  const end=Date.now()+ms;while(Date.now()<end){const result=await check();if(result)return result;await delay(15);}
  throw Error('Timed out waiting for fixture state');
}
async function childPeer(root,key){
  const child=fork(path.join(__dirname,'fixtures','personal-resume-crash-child.cjs'),[root],{
    stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,LINK_FIXTURE_RESUME_KEY:key.toString('hex')},windowsHide:true
  });
  const events=new Map(),pending=new Map();let seq=0,ended=false,exitInfo,fail;
  // Only test-local process stderr, not profile data, would be emitted here.
  child.stderr.resume();
  const exited=new Promise(resolve=>child.once('exit',(code,signal)=>{
    ended=true;exitInfo={code,signal};for(const p of pending.values())p.reject(Error('Fixture exited'));pending.clear();resolve(exitInfo);
  }));
  child.once('error',error=>{fail=error;for(const p of pending.values())p.reject(error);pending.clear();});
  child.on('message',m=>{
    if(m.event)events.set(m.event,m);
    if(m.reply&&pending.has(m.reply)){
      const {resolve,reject}=pending.get(m.reply);pending.delete(m.reply);
      if(m.error)reject(Error(m.error));else resolve(m.value);
    }
  });
  const event=name=>wait(()=>{
    if(fail)throw fail;if(events.has('error'))throw Error(events.get('error').error);if(ended)throw Error('Fixture ended');
    return events.get(name);
  });
  const rpc=(op,args={})=>new Promise((resolve,reject)=>{
    if(ended||!child.connected){reject(Error('Fixture offline'));return;}const id=++seq;
    const timer=setTimeout(()=>{pending.delete(id);reject(Error('Fixture command timed out: '+op));},15000);
    pending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}});
    child.send({seq:id,op,...args},error=>{if(error){const p=pending.get(id);pending.delete(id);p?.reject(error);}});
  });
  const kill=async()=>{
    if(!ended)assert(child.kill('SIGKILL')); // exact owned child, no other process
    await wait(()=>ended);return exited;
  };
  const close=async()=>{if(!ended){try{await rpc('close');await wait(()=>ended,3000);}catch{await kill();}}return exited;};
  try{return {child,events,event,rpc,kill,close,ready:await event('ready')};}catch(error){await kill();throw error;}
}

test('real TLS download survives abrupt receiver process termination and resumes only from its durable consented checkpoint',async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'link-crash-resume-'))),downloads=path.join(root,'downloads');
  const key=crypto.randomBytes(32),children=[];let sender,server;
  // Remove only the synthetic root after all handles are closed.
  t.after(async()=>{
    for(const child of children)await child.close();await sender?.stop();if(server?.listening)await new Promise(resolve=>server.close(resolve));
    assert.equal(path.dirname(root),await fs.realpath(os.tmpdir()));assert(path.basename(root).startsWith('link-crash-resume-'));
    await fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  await Promise.all([fs.mkdir(downloads),fs.mkdir(path.join(root,'receiver'))]);
  const source=path.join(root,'sample.bin'),data=crypto.randomBytes(windowBytes*3+37);
  await fs.writeFile(source,data);const sha=crypto.createHash('sha256').update(data).digest('hex');
  // Independent sender profile is not restarted in this test.
  const store=new ProfileStore(path.join(root,'sender'),{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()});
  sender=new DirectService({store,attachmentIO:{downloads:()=>downloads,choose:async()=>source},nics:()=>[]});sender.create('Sender');
  const cert=await createRoomCertificate(),requests=[],serve=sender.chats.files.serve.bind(sender.chats.files);
  sender.chats.files.serve=(link,m)=>{if(['get-window','resume-window','get-chunk','get'].includes(m.op))requests.push({op:m.op,id:m.id,pos:m.pos});return serve(link,m);};
  let receiver=await childPeer(root,key);children.push(receiver);
  const peer=receiver.ready.id,device=receiver.ready.device;
  const get=(op,args={})=>receiver.rpc(op,{peer:sender.me.id,...args});
  const action=(act,more={})=>chatCommand(sender,{op:'chat-attachment',profileId:sender.me.id,id:peer,action:act,...more});
  server=tls.createServer({key:cert.key,cert:cert.cert,minVersion:'TLSv1.3'},sock=>sender.attach(sock,'lan',sock.exportKeyingMaterial(32,'CRAFTCODE LINK LAN').toString('hex'),peer,device));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const connect=()=>get('connect',{device:sender.me.device,port:server.address().port,fingerprint:cert.fingerprint});
  const linked=()=>wait(async()=>sender.linksTo(peer).some(l=>l.fileWindows===true&&l.fileResume===true)&&await get('linked'));
  const row=async id=>(await get('history')).messages.find(m=>m.id===id);
  sender.add(receiver.ready.card);await connect();await wait(()=>get('request'));await get('answer');await linked();
  const offer=async()=>{
    const before=(await get('history')).messages.at(-1)?.id;await action('offer');
    return wait(async()=>{const id=(await get('history')).messages.at(-1)?.id;return id!==before&&id;});
  };
  const id=await offer(),untouched=await offer();assert.equal(await get('claim',{id:untouched}),null);
  assert.deepEqual(await fs.readdir(downloads),[]);
  await get('download',{id,crash:true});const {receipt,tailEnd}=await receiver.event('crash-ready');
  assert.equal(receipt.id,id);assert.equal(receipt.offset,windowBytes);assert.equal(tailEnd,windowBytes+FILE_CHUNK);
  const filename=path.join(downloads,'CRAFTCODE LINK',receipt.room,'.link-'+receipt.token+'.part');
  const digest=b=>crypto.createHash('sha256').update(b).digest('hex');
  assert.equal(receipt.prefixSha,digest(data.subarray(0,receipt.offset)));
  const before=await fs.stat(filename,{bigint:true});assert.equal(before.nlink,1n);assert.equal(fileIdentity(before),receipt.identity);assert.equal(Number(before.size),tailEnd);
  const termination=await receiver.kill();assert(termination.signal==='SIGKILL'||termination.code!==0);
  await wait(()=>!sender.linksTo(peer).length);await wait(()=>!sender.chats.files.transfers.size);
  const killed=await fs.stat(filename,{bigint:true});assert.equal(fileIdentity(killed),receipt.identity);assert.equal(killed.size,before.size);
  assert.deepEqual(await fs.readFile(filename),data.subarray(0,tailEnd));

  receiver=await childPeer(root,key);children.push(receiver);
  assert.equal(receiver.ready.id,peer);assert.equal(receiver.ready.device,device);assert.equal(receiver.ready.recovered,1);
  const recovered=await fs.stat(filename,{bigint:true});assert.equal(fileIdentity(recovered),receipt.identity);assert.equal(recovered.size,killed.size);
  const claims=await get('claim',{id});assert.equal(claims.offset,receipt.offset);assert.equal(claims.identity,receipt.identity);
  const waiting=(await get('transfers')).find(r=>r.id===id);assert.equal(waiting.status,'reconnecting');assert.equal(waiting.done,receipt.offset);
  assert.equal((await row(untouched)).attachment.state,'offline');assert.equal(await get('claim',{id:untouched}),null);
  requests.length=0;await connect();await linked();
  await wait(async()=>(await row(id))?.attachment.state==='saved',16000);
  assert.deepEqual(requests[0],{op:'resume-window',id,pos:receipt.offset});
  assert(!requests.some(r=>r.id===untouched));assert.equal((await row(untouched)).attachment.state,'offered');
  const saved=await get('reveal',{id}),savedStat=await fs.stat(saved,{bigint:true});
  assert.equal(fileIdentity(savedStat),receipt.identity);assert.equal(Number(savedStat.size),data.length);
  assert.equal(digest(await fs.readFile(saved)),sha);assert.equal(await get('claim',{id}),null);
  await wait(async()=>{try{await fs.stat(filename);return false;}catch(error){if(error.code!=='ENOENT')throw error;return true;}});
  t.diagnostic(`Verified ${data.length} bytes after abrupt receiver exit; durable checkpoint ${receipt.offset}, discarded real uncommitted tail ${tailEnd-receipt.offset} bytes, same owned file identity, no second offer downloaded.`);
});
