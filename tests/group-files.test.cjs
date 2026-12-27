'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),tls=require('node:tls');
const {randomBytes,randomUUID,createHash}=require('node:crypto');
const {DirectService}=require('../src/direct/service.cjs');
const {friend,seed}=require('../src/direct/identity.cjs');
const {createRoomCertificate,fingerprintOf}=require('../src/core/certificate.cjs');
const {GroupFiles}=require('../src/groups/files.cjs');
const {GroupBlobs,validMeta,MAX}=require('../src/groups/file-blobs.cjs');
const {BLOCK}=require('../src/files/storage.cjs');
const {transferStatus,transferAction}=require('../src/direct/transfer-status.cjs');
async function until(fn,attempts=700){for(let i=0;i<attempts;i++){const v=await fn();if(v)return v;await new Promise(r=>setTimeout(r,12));}throw Error('Condition timed out');}

test('an authenticated connection without a current trusted device cannot read group history or join voice',async t=>{
  const {publicCard}=require('../src/direct/identity.cjs');
  const root=seed(),trusted=publicCard({root,device:seed(),name:'Member'}),other=publicCard({root,device:seed(),name:'Member'});
  const contact=friend(trusted,'friend');
  for(let i=1;i<16;i++)contact.devices.push(publicCard({root,device:seed(),name:'Member'}).device);
  let profile={root:seed(),device:seed(),name:'Host',friends:[contact],dht:false,lan:''};
  const service=new DirectService({store:{read:()=>profile,write:p=>{profile=p;}},nics:()=>[]});
  service.start();t.after(()=>service.stop());
  const groups=service.groups,{id}=await groups.command({op:'group-create',name:'Group'});
  await groups.command({op:'group-invite',id,person:trusted.id});
  await groups.perform(groups.records.get(id),trusted.id,trusted.device,'join',{});
  const [text,voice]=groups.authority(id).channels;
  await groups.command({op:'group-send',id,channel:text.id,nonce:randomUUID(),text:'private group text'});
  const received=[],link={card:other,groups:true,socket:{destroyed:false},send:p=>{received.push(p);return true;}};
  service.links.add(link);
  await groups.receive(link,{op:'request',id,epoch:1,req:randomUUID(),action:'history',args:{channel:text.id}});
  service.voiceChannels.receive(link,{message:{op:'join',group:id,channel:voice.id,ticket:randomUUID(),epoch:1}});
  assert(!received.some(p=>p.ok&&p.data?.messages?.length),'unlisted device read channel history');
  assert.equal(service.voiceChannels.rooms.size,0,'unlisted device acquired a voice seat');
  assert(!groups.fileAllowed({...link,card:trusted}),'detached link must be rejected');
});

test('unaccepted invitations and attachment offers from one friend cannot exhaust other groups',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'link-group-spam-'));
  let profile={root:seed(),device:seed(),name:'Recipient',friends:[],dht:false,lan:''};
  const service=new DirectService({store:{read:()=>profile,write:p=>{profile=p;}},nics:()=>[]});
  service.start();t.after(async()=>{await service.stop();await fs.rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const peer=(name)=>{
    const card=require('../src/direct/identity.cjs').publicCard({root:seed(),device:seed(),name});
    service.setFriend(friend(card,'friend'));
    const link={card,groups:true,socket:{destroyed:false,destroy(){}},send:()=>true};
    service.links.add(link);return link;
  };
  const sender=peer('Sender'),other=peer('Other'),groups=service.groups;
  groups.files=new GroupFiles(groups,{directory});
  const invite=(link)=>groups.receive(link,{op:'invite',id:randomUUID(),epoch:1,name:'Group'});
  for(let i=0;i<48;i++)await invite(sender);
  await invite(other);
  assert(groups.snapshot().invites.some(g=>g.owner===other.card.id),'another friend can still invite');
  const {id}=await groups.command({op:'group-create',name:'Owned'});
  const record=groups.records.get(id),channel=record.group.channels[0].id;
  for(const link of [sender,other]){
    await groups.perform(groups.records.get(id),service.me.id,service.me.device,'invite',{person:link.card.id});
    await groups.perform(groups.records.get(id),link.card.id,link.card.device,'join',{},link);
  }
  const offer=(link)=>groups.files.remote(link,'offer',{group:id,channel,meta:{id:randomUUID(),name:'note.txt',size:0,sha:'0'.repeat(64)}});
  for(let i=0;i<16;i++)await offer(sender).catch(()=>{});
  assert.equal(await offer(other),true,'another member can still offer a file');
});
async function groupFileFixture(t,durable=false,temporaryRoot=os.tmpdir(),qa){
  const root=await fs.realpath(temporaryRoot);
  const base=qa?.base??await fs.mkdtemp(path.join(root,'link-group-test-')),peers=[],servers=[];
  assert.equal(path.dirname(base),root);assert.equal(await fs.realpath(base),base);
  assert.match(path.basename(base),/^link-group-test-[a-zA-Z0-9]{6}$/);
  t.after(async()=>{
    await Promise.allSettled(peers.map(p=>p.stop()));
    await Promise.all(servers.map(s=>new Promise(r=>s.close(r))));
    if(qa)return; // A restart test owns and cleans its shared directory.
    assert.equal(path.dirname(base),root);assert.equal(await fs.realpath(base),base);
    assert.match(path.basename(base),/^link-group-test-[a-zA-Z0-9]{6}$/);
    await fs.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:100});
  });
  const cert=await createRoomCertificate(),key=qa?.key??randomBytes(32);
  const encryption={
    isEncryptionAvailable:()=>true,
    encryptString(value){
      const nonce=randomBytes(12),cipher=require('node:crypto').createCipheriv('aes-256-gcm',key,nonce);
      return Buffer.concat([nonce,cipher.update(value,'utf8'),cipher.final(),cipher.getAuthTag()]);
    },
    decryptString(bytes){
      const decipher=require('node:crypto').createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
      decipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([decipher.update(bytes.subarray(12,-16)),decipher.final()]).toString('utf8');
    }
  };
  async function client(name){
    const directory=path.join(base,name),downloads=path.join(directory,'Downloads');await fs.mkdir(downloads,{recursive:true});
    let p={name,root:seed(),device:seed(),friends:[],dht:false,lan:''};
    const store=durable?new (require('../src/direct/identity.cjs').ProfileStore)(directory,encryption):{read:()=>p,write:x=>{p=x;}};
    if(durable&&!store.read())store.write(p);
    const s=new DirectService({store,nics:()=>[]});
    const journal=new (require('../src/files/partial-journal.cjs').PartialJournal)(directory);
    const io={directory,downloads:()=>downloads,choose:()=>s.selected,reveal:file=>{s.revealed=file;},journal:()=>journal};
    if(durable)await journal.recover(downloads,require('../src/groups/store.cjs').groupResumeClaims(store,s.me||require('../src/direct/identity.cjs').publicCard(store.read())));
    s.groups.files=new GroupFiles(s.groups,io);peers.push(s);s.start();return s;
  }
  async function connect(a,b){
    if(!a.contact(b.me.id))a.setFriend(friend(b.me,'friend'));
    if(!b.contact(a.me.id))b.setFriend(friend(a.me,'friend'));
    const attach=(s,other,socket)=>s.attach(socket,'lan',socket.exportKeyingMaterial(32,'CRAFTCODE LINK LAN').toString('hex'),other.me.id,other.me.device);
    const listener=tls.createServer({key:cert.key,cert:cert.cert,minVersion:'TLSv1.3'},socket=>attach(a,b,socket));
    await new Promise(r=>listener.listen(0,'127.0.0.1',r));servers.push(listener);
    const socket=tls.connect({host:'127.0.0.1',port:listener.address().port,rejectUnauthorized:false,minVersion:'TLSv1.3'});
    await new Promise((r,j)=>{socket.once('error',j);socket.once('secureConnect',r);});
    assert.equal(fingerprintOf(socket.getPeerCertificate(true).raw),cert.fingerprint);attach(b,a,socket);
    await until(()=>a.groups.link(b.me.id,b.me.device)&&b.groups.link(a.me.id,a.me.device));
  }
  const owner=await client('Host'),member=await client('Member'),outsider=await client('Other');
  await connect(owner,member);await connect(owner,outsider);
  const act=(s,op,args={})=>s.groups.command({op:'group-'+op,...args});
  const {id}=qa?.restore?[...owner.groups.records.values()][0]:await act(owner,'create',{name:'Friends'}),channel=owner.groups.authority(id).channels[0].id;
  if(!qa?.restore){
    await act(owner,'invite',{id,person:member.me.id});await until(()=>member.groups.snapshot().invites.length);
    await act(member,'answer',{id,accept:true});await until(()=>owner.groups.authority(id).members.length===2);
  }
  const fileAction=(s,op,extra={})=>s.groups.files.command(op,{group:id,channel,...extra});
  return {base,owner,member,outsider,connect,act,id,channel,fileAction,client};
}

test('group files require host acceptance and recipient download, and the next owner really receives the verified bytes',{timeout:40000},async t=>{
  const {base,owner,member,outsider,connect,act,id,channel,fileAction}=await groupFileFixture(t);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1EAAAAASUVORK5CYII=','base64');
  await owner.groups.files.offer(id,channel,{name:'Picture.png',bytes:png},'Готово');
  const [photo]=await fileAction(owner,'list'),photoId={file:photo.id};
  assert.deepEqual((await fileAction(owner,'preview',photoId)).bytes,png);
  await assert.rejects(fileAction(member,'preview',photoId));await assert.rejects(fileAction(outsider,'preview',photoId));
  await fileAction(member,'download',photoId);
  const preview=await fileAction(member,'preview',photoId);assert.equal(preview.type,'image/png');assert.deepEqual(preview.bytes,png);
  await fileAction(member,'reveal',photoId);await fs.writeFile(member.revealed,Buffer.alloc(png.length));
  await assert.rejects(fileAction(member,'preview',photoId));
  await fileAction(owner,'withdraw',photoId);await assert.rejects(fileAction(member,'preview',photoId));
  await fs.unlink(member.revealed);
  const data=randomBytes(196625),sha=createHash('sha256').update(data).digest('hex');
  member.selected=path.join(base,'build.bin');await fs.writeFile(member.selected,data);
  await fileAction(member,'offer');const [declined]=await fileAction(owner,'list');
  assert(declined.canAccept);assert.equal(owner.groups.authority(id).messages[channel]?.length||0,0);
  await fileAction(owner,'decline',{file:declined.id});await until(()=>!member.groups.files.tasks.size);
  const wire=member.groups.files.wire,request=wire.request;
  wire.request=function(l,op,a){return request.call(this,l,op,op==='offer'?{...a,meta:{...a.meta,sha:'0'.repeat(64)}}:a);};
  try{await fileAction(member,'offer');}finally{wire.request=request;}
  const [damaged]=await fileAction(owner,'list');await assert.rejects(fileAction(owner,'accept',{file:damaged.id}),/Контрольная сумма/);
  await until(()=>!member.groups.files.tasks.size);assert.equal((await fileAction(owner,'list')).length,0);
  await fileAction(member,'offer');const [offer]=await fileAction(owner,'list');
  const scope=s=>({profileId:s.me.id,profileDevice:s.me.device});
  const rows=s=>transferStatus(s,{op:'transfer-status',...scope(s)});
  const transfer=(s,action,file)=>transferAction(s,{op:'transfer-action',...scope(s),scope:'group',group:id,channel,id:file,action});
  assert(offer.canAccept);assert.deepEqual(rows(owner).find(r=>r.id===offer.id).actions,['accept','cancel']);
  assert.equal(rows(outsider).length,0);await assert.rejects(transfer(outsider,'accept',offer.id));
  await transfer(owner,'accept',offer.id);assert.equal(rows(owner).find(r=>r.id===offer.id).status,'published');
  await until(()=>!member.groups.files.tasks.size);const [ready]=await fileAction(member,'list');
  assert.equal(ready.sha,sha);assert.equal(ready.status,'available');
  assert.deepEqual((await fs.readdir(path.join(base,'Member','Downloads'),{recursive:true,withFileTypes:true})).filter(e=>e.isFile()),[]);
  const blob=path.join(await owner.groups.files.blobs.directoryFor(id),ready.id+'.blob');
  const ciphertext=await fs.readFile(blob);assert(!ciphertext.includes(data.subarray(0,64)));
  const stranger=outsider.groups.link(owner.me.id,owner.me.device);
  await assert.rejects(outsider.groups.files.wire.request(stranger,'read',{group:id,channel,file:ready.id,pos:0}));
  await fileAction(member,'download',{file:ready.id});assert.equal(rows(member).find(r=>r.id===ready.id).status,'saved');await transfer(member,'reveal',ready.id);
  assert.deepEqual(await fs.readFile(member.revealed),data);
  // Deny unapproved handoffs; the group owner has not offered one yet.
  const toMember=owner.groups.link(member.me.id,member.me.device);
  await assert.rejects(owner.groups.files.wire.request(toMember,'move-start',{group:id,token:randomUUID(),meta:ready}));
  await connect(member,outsider);await act(owner,'invite',{id,person:outsider.me.id});
  await until(()=>outsider.groups.snapshot().invites.length);await act(outsider,'answer',{id,accept:true});
  await act(owner,'role',{id,person:member.me.id,role:'admin'});
  await act(owner,'transfer',{id,person:member.me.id,device:member.me.device});
  await until(()=>member.groups.snapshot().transfers.length);
  await act(member,'transfer-answer',{id,accept:true});
  await until(()=>member.groups.authority(id)&&owner.groups.host(id)?.owner===member.me.id&&!owner.groups.records.get(id).move);
  const newBlob=path.join(await member.groups.files.blobs.directoryFor(id),ready.id+'.blob');
  assert.notDeepEqual(await fs.readFile(newBlob),ciphertext);await assert.rejects(fs.stat(blob),{code:'ENOENT'});
  await fileAction(owner,'download',{file:ready.id});await fileAction(owner,'reveal',{file:ready.id});
  assert.deepEqual(await fs.readFile(owner.revealed),data);
  await owner.stop();await until(()=>!outsider.linksTo(owner.me.id).length && outsider.groups.host(id)?.owner===member.me.id);
  await fileAction(outsider,'download',{file:ready.id});await fileAction(outsider,'reveal',{file:ready.id});
  assert.deepEqual(await fs.readFile(outsider.revealed),data);
  await fileAction(member,'withdraw',{file:ready.id});await until(async()=>!(await fileAction(member,'list')).length);
  await assert.rejects(fileAction(outsider,'download',{file:ready.id}));assert.deepEqual(await fs.readFile(outsider.revealed),data);
  console.log('TLS group transfer verified on three profiles with the previous owner stopped, bytes='+data.length+', sha256='+sha);
});
test('group downloads share four requests over one authenticated link; blocks can arrive out of order',{timeout:35000},async t=>{
  const {owner,member,id,channel,fileAction}=await groupFileFixture(t);
  const data=randomBytes(1024*1024),other=Buffer.from(data).reverse();
  const host=owner.groups.files,peer=member.groups.files;
  await host.offer(id,channel,{name:'first.bin',bytes:data});
  await host.offer(id,channel,{name:'second.bin',bytes:other});
  const listed=await fileAction(member,'list');
  const first=listed.find(row=>row.name==='first.bin'),second=listed.find(row=>row.name==='second.bin');
  const request=peer.wire.request.bind(peer.wire);
  const delay=require('node:timers/promises').setTimeout;
  let active=0,peak=0;
  const completed=[];
  peer.wire.request=async(link,op,args,signal)=>{
    if(op!=='read')return request(link,op,args,signal);
    active++;peak=Math.max(peak,active);
    try{
      const bytes=await request(link,op,args,signal);
      // Delay the first block to force a later response to arrive first.
      await delay(120+(args.pos===0?70:0),undefined,{signal});
      completed.push(args.pos);return bytes;
    }finally{active--;}
  };
  const download=async row=>{
    await fileAction(member,'download',{file:row.id});
    await fileAction(member,'reveal',{file:row.id});
    return fs.readFile(member.revealed);
  };
  const start=performance.now();
  assert.deepEqual(await download(first),data);
  const elapsed=Math.round(performance.now()-start);
  assert.equal(peak,4);assert.notEqual(completed[0],0);assert.equal(completed.length,Math.ceil(data.length/BLOCK));
  console.log('Group download at 120 ms added RTT: '+data.length+' bytes in '+elapsed+' ms ('+completed.length+' blocks).');

  peak=0;completed.length=0;
  const both=performance.now();
  await Promise.all([fileAction(member,'download',{file:first.id}),fileAction(member,'download',{file:second.id})]);
  console.log('Two simultaneous group downloads on the same link: '+2*data.length+' bytes in '+Math.round(performance.now()-both)+' ms.');
  assert.equal(peak,4);assert.equal(completed.length,2*Math.ceil(data.length/BLOCK));assert.equal(active,0);
  for(const [row,expected] of [[first,data],[second,other]]){
    await fileAction(member,'reveal',{file:row.id});assert.deepEqual(await fs.readFile(member.revealed),expected);
  }
  assert.equal(peer.wire.pending.size,0);
});

test('in-flight group file reads stop on corrupt data, local cancellation and channel revocation',{timeout:20000},async t=>{
  const {owner,member,id,channel,act,fileAction,base}=await groupFileFixture(t);
  const host=owner.groups.files,peer=member.groups.files;
  const size=256*1024;
  await host.offer(id,channel,{name:'verify.bin',bytes:randomBytes(size)});
  const [meta]=await fileAction(member,'list'),file={file:meta.id};
  const entries=async()=>(await fs.readdir(path.join(base,'Member','Downloads'),{recursive:true,withFileTypes:true})).filter(entry=>entry.isFile());
  const request=peer.wire.request.bind(peer.wire);
  peer.wire.request=async(link,op,args,signal)=>{
    const result=await request(link,op,args,signal);
    if(op==='read'&&args.pos===BLOCK)return 'malformed';
    return result;
  };
  await assert.rejects(fileAction(member,'download',file));
  assert.deepEqual(await entries(),[]);assert.equal(peer.wire.pending.size,0);
  const transferRows=()=>transferStatus(member,{op:'transfer-status',profileId:member.me.id,profileDevice:member.me.device});
  assert.equal(transferRows().find(r=>r.id===meta.id)?.status,'failed');
  const lookup=member.groups.link;
  member.groups.link=()=>undefined;
  try{assert.deepEqual(transferRows().find(r=>r.id===meta.id)?.actions,[]);assert.equal(transferRows().find(r=>r.id===meta.id)?.status,'failed');}
  finally{member.groups.link=lookup;}
  assert.equal(transferRows().find(r=>r.id===meta.id)?.status,'failed','a lost route does not erase the terminal status');
  peer.wire.request=request;
  const read=host.blobs.read.bind(host.blobs);
  for(const revoke of [false,true]){
    const gate=Promise.withResolvers();let waiting=0;
    host.blobs.read=async(...args)=>{waiting++;try{await gate.promise;return await read(...args);}finally{waiting--;}};
    const download=assert.rejects(fileAction(member,'download',file));
    try{
      await until(()=>waiting===4);
      if(revoke){
        await act(owner,'channel-access',{id,channel,access:'staff'});
        await until(()=>!member.groups.records.get(id).view.channels.some(c=>c.id===channel));
        assert.equal(peer.wire.pending.size,0,'local revocation aborts requests even while the server is still reading');
        assert(!transferRows().some(r=>r.id===meta.id),'revocation removes previous and active file metadata');
      }else{
        await fileAction(member,'cancel',file);
        assert.equal(peer.wire.pending.size,0);
      }
    }finally{gate.resolve();}
    await download;await until(()=>!waiting);
    assert.deepEqual(await entries(),[]);assert.equal(peer.reader.active,0);
    assert.equal(peer.tasks.size,0);assert.equal(peer.wire.pending.size,0);
  }
});

test('file metadata bounds reject oversized files and unsafe names',()=>{
  const meta={id:randomUUID(),size:0,name:'notes',sha:'a'.repeat(64)};
  assert(validMeta(meta));for(const name of ['../../x','NUL','trailing.','a:b'])assert(!validMeta({...meta,name}));
  assert(!validMeta({...meta,size:MAX+1}));assert(!validMeta({...meta,sha:'A'.repeat(64)}));
});
test('cancelling while an encrypted blob is being committed leaves neither temporary nor published data',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'link-blob-cancel-')),secret=seed(),group=randomUUID();
  t.after(()=>fs.rm(directory,{recursive:true,force:true,maxRetries:8,retryDelay:100}));
  const blobs=new GroupBlobs(directory,()=>secret),data=Buffer.from('unfinished attachment');
  const m={id:randomUUID(),size:data.length,name:'notes',sha:createHash('sha256').update(data).digest('hex')};
  const w=await blobs.begin(group,m);await blobs.write(w,0,data);
  let resume;const sync=w.handle.sync.bind(w.handle);
  w.handle.sync=async()=>{await new Promise(r=>{resume=r;});await sync();};
  const commit=blobs.finish(w);const aborted=blobs.abort(w);resume();
  await assert.rejects(commit);await aborted;
  assert.deepEqual(await fs.readdir(await blobs.directoryFor(group)),[]);
});
test('restart cleans unreferenced group bytes and abandoned staging while retaining a fenced backup until ACK',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'link-blob-recover-')),secret=seed(),id=randomUUID(),stage=randomUUID();
  t.after(()=>fs.rm(directory,{recursive:true,force:true,maxRetries:8,retryDelay:100}));
  const original=new GroupBlobs(directory,()=>secret),size=0,sha=createHash('sha256').digest('hex');
  const m={id:randomUUID(),name:'empty.bin',size,sha};
  for(const token of [undefined,stage])await original.finish(await original.begin(id,m,token));
  const groups={s:{profile:{device:secret}},records:new Map([[id,{move:{side:'retired'}}]])};
  const make=()=>new GroupFiles(groups,{directory}).blobs;
  const fenced=make();await fenced.verify(id,m);await assert.rejects(fenced.verify(id,m,stage),{code:'ENOENT'});
  groups.records.delete(id);await assert.rejects(make().verify(id,m),{code:'ENOENT'});
});

test('live group files cross two TLS connections without copying into owner storage',{timeout:240000},async t=>{
  const {base,owner,member,outsider,act,id,channel,fileAction}=await groupFileFixture(t);
  const source=process.env.LINK_QA_LOCAL_ARCHIVE||path.join(base,'large.bin');
  if(!process.env.LINK_QA_LOCAL_ARCHIVE){
    await fs.writeFile(source,randomBytes(1024));await fs.truncate(source,MAX+97);
  }
  member.selected=source;
  await until(()=>member.groups.records.get(id)?.view);
  await fileAction(member,'offer');
  const [offer]=await fileAction(owner,'list'),ref={file:offer.id};
  assert(offer.canAccept);
  await fileAction(owner,'accept',ref);
  assert.equal(owner.groups.authority(id).messages[channel]?.length||0,0);
  await assert.rejects(fileAction(outsider,'list'));
  await act(owner,'invite',{id,person:outsider.me.id});await until(()=>outsider.groups.snapshot().invites.length);
  await act(outsider,'answer',{id,accept:true});await until(()=>outsider.groups.records.get(id)?.view);
  const [f]=await fileAction(outsider,'list');assert(f.live&&f.canDownload);
  await fileAction(outsider,'download',ref);await fileAction(outsider,'reveal',ref);
  const hash=async filename=>{
    const h=createHash('sha256');for await(const chunk of require('node:fs').createReadStream(filename))h.update(chunk);
    return h.digest('hex');
  };
  assert.equal(await hash(source),await hash(outsider.revealed));
  await fileAction(member,'withdraw',ref);await until(()=>!owner.groups.files.live.size);
  assert.equal((await fileAction(outsider,'list')).length,0);
});

test('live offers respect host consent, source disconnect and legacy hosts',async t=>{
  const {base,owner,member,id,fileAction}=await groupFileFixture(t);
  member.selected=path.join(base,'large.bin');await fs.writeFile(member.selected,'sample');await fs.truncate(member.selected,MAX+1);
  await until(()=>member.groups.records.get(id)?.view);
  const link=member.groups.files.ownerLink(id);
  link.largeGroupFiles=false;await assert.rejects(fileAction(member,'offer'),/LINK/);
  link.largeGroupFiles=true;await fileAction(member,'offer');
  const [pending]=await fileAction(owner,'list');
  assert(!pending.canDownload&&pending.canAccept);
  await fileAction(owner,'decline',{file:pending.id});
  await until(()=>!member.groups.files.live.size);
  await fileAction(member,'offer');
  const [second]=await fileAction(owner,'list');await fileAction(owner,'accept',{file:second.id});
  assert.equal(owner.groups.files.live.size,1);
  link.socket.destroy();
  await until(()=>!member.groups.files.live.size&&!owner.groups.files.live.size);
});

async function liveFixture(t){
  const lab=await groupFileFixture(t,true);
  const {base,owner,member,outsider,act,id,fileAction}=lab;
  await act(owner,'invite',{id,person:outsider.me.id});await until(()=>outsider.groups.snapshot().invites.length);
  await act(outsider,'answer',{id,accept:true});await until(()=>outsider.groups.records.get(id)?.view);
  const source=path.join(base,'large-fixture.bin');
  const handle=await fs.open(source,'wx');
  try{
    for(let i=0;i<33;i++)await handle.writeFile(randomBytes(1024**2));
    await handle.writeFile(randomBytes(71));
  }finally{await handle.close();}
  member.selected=source;await fileAction(member,'offer');
  const [offer]=await fileAction(owner,'list'),ref={file:offer.id};
  await fileAction(owner,'accept',ref);
  const hash=async filename=>{
    const h=createHash('sha256');for await(const chunk of require('node:fs').createReadStream(filename))h.update(chunk);
    return h.digest('hex');
  };
  return {...lab,source,ref,hash};
}
test('three-device group resume restores approved source, preserves pause and recovers after a second outage',{timeout:180000},async t=>{
  let {owner,member,outsider,source,ref,fileAction,connect,client,hash,id,channel}=await liveFixture(t);
  const rows=()=>outsider.groups.files.transferSnapshot();
  const claim=()=>outsider.groups.files.recovery.get('download',ref.file);
  const task=()=>outsider.groups.files.tasks.get(ref.file);
  const journal=()=>outsider.groups.files.io.journal();
  const download=fileAction(outsider,'download',ref);
  await until(()=>task()?.done>=1024*1024);
  await fileAction(outsider,'pause',ref);await download;
  const offset=claim().claim.offset;
  assert(offset>=1024*1024);assert(claim().paused);assert.equal(rows()[0].status,'paused');
  assert.equal((await journal().pendingSummary()).pendingDownloads,1);
  assert(!JSON.stringify(rows()).includes(source));
  assert(!(await fs.readFile(member.groups.store.file)).includes(Buffer.from(source)));
  assert(!(await fs.readFile(owner.groups.store.file)).includes(Buffer.from(source)));
  assert.equal(owner.groups.files.recovery.get('share',ref.file).path,undefined);
  await Promise.all([owner.stop(),member.stop(),outsider.stop()]);
  owner=await client('Host');member=await client('Member');outsider=await client('Other');
  assert.equal(claim().claim.offset,offset);
  assert.equal((await journal().pendingSummary()).pendingDownloads,1);
  const reads=[],peer=outsider.groups.files,original=peer.wire.request.bind(peer.wire);
  peer.wire.request=(link,op,a,signal)=>{if(op==='read')reads.push(a.pos);return original(link,op,a,signal);};
  await connect(owner,outsider);
  const [offline]=await fileAction(outsider,'list');
  assert.equal(offline.sourceOnline,false);assert.equal(offline.canDownload,false);
  await connect(owner,member);await until(()=>owner.groups.files.live.has(ref.file));
  assert(!task());assert.deepEqual(reads,[]);assert.equal(rows()[0].status,'paused');
  const resumed=fileAction(outsider,'resume',ref);
  await until(()=>task()?.done>=offset+1024*1024);
  assert.equal(reads[0],offset);
  member.groups.files.ownerLink(id).socket.destroy();
  await resumed;
  assert.equal(rows()[0].status,'reconnecting');
  const second=claim().claim.offset;assert(second>offset);reads.length=0;
  await connect(owner,member);await until(()=>owner.groups.files.live.has(ref.file));
  await until(()=>reads.length);assert.equal(reads[0],second);
  // Most of the 33 MiB still has to cross two TLS links and be hashed
  // on disk. Keep the short reconnect check above, but allow a slower
  // Windows runner to finish transferring and verifying the bytes.
  await until(()=>peer.saved.has([id,channel,ref.file].join('/')),3000);
  await fileAction(outsider,'reveal',ref);
  assert.equal(await hash(source),await hash(outsider.revealed));
  assert.equal((await journal().pendingSummary()).pendingDownloads,0);
  assert(!claim());
});
test('paused live downloads release partial files on cancellation, revocation, block, corruption or withdrawal',{timeout:240000},async t=>{
  for(const reason of ['cancel','channel','tampered','withdraw','block','withdraw-offline'])await t.test(reason,async t=>{
    const {owner,member,outsider,ref,fileAction,id,act,channel,connect}=await liveFixture(t);
    const peer=outsider.groups.files,journal=peer.io.journal();
    const started=fileAction(outsider,'download',ref);
    await until(()=>peer.tasks.get(ref.file)?.done>512*1024);
    await fileAction(outsider,'pause',ref);await started;
    const {claim}=peer.recovery.get('download',ref.file);
    const {filename}=await journal.part(peer.io.downloads(),claim.token,claim.room);
    if(reason==='cancel')await fileAction(outsider,'cancel',ref);
    if(reason==='channel')await act(owner,'channel-access',{id,channel,access:'staff',allow:[member.me.id]});
    if(reason==='withdraw')await fileAction(member,'withdraw',ref);
    if(reason==='block'){
      outsider.setFriend(friend(member.me,'friend'));outsider.forget(member.me.id,true);
      assert(!(await fileAction(outsider,'list')).some(m=>m.id===ref.file));
    }
    if(reason==='withdraw-offline'){
      const link=outsider.groups.link(owner.me.id,owner.me.device);
      link.socket.destroy();
      await until(()=>!owner.groups.link(outsider.me.id,outsider.me.device));
      await fileAction(member,'withdraw',ref);
      await until(()=>!owner.groups.files.live.has(ref.file));
      await connect(owner,outsider);
    }
    if(reason==='tampered'){
      const h=await fs.open(filename,'r+');
      try{await h.write(Buffer.alloc(1024),0,1024,0);}finally{await h.close();}
      await assert.rejects(fileAction(outsider,'resume',ref));
    }
    await until(async()=>!(await journal.pendingSummary()).pendingDownloads);
    assert(!peer.recovery.get('download',ref.file));
    await assert.rejects(fs.stat(filename),{code:'ENOENT'});
    await assert.rejects(fileAction(outsider,'resume',ref));
  });
});


test('pause during final group disk hash retains the last synchronized prefix',{timeout:120000},async t=>{
  const {outsider,source,ref,fileAction,hash}=await liveFixture(t);
  const peer=outsider.groups.files;
  const started=fileAction(outsider,'download',ref);
  const transfer=await until(()=>peer.tasks.get(ref.file)?.resume&&peer.tasks.get(ref.file));
  const handle=transfer.shelf.incoming.get(transfer.file).file;
  const stream=handle.createReadStream.bind(handle);
  let paused;
  handle.createReadStream=opts=>{
    assert(transfer.finalizing);
    paused=fileAction(outsider,'pause',ref);
    return stream(opts);
  };
  await started;assert(paused);await paused;
  const row=peer.recovery.get('download',ref.file);
  assert(row.paused&&row.claim.offset>=28*1024**2);
  assert.equal((await peer.io.journal().pendingSummary()).pendingDownloads,1);
  await fileAction(outsider,'resume',ref);await fileAction(outsider,'reveal',ref);
  assert.equal(await hash(source),await hash(outsider.revealed));
});

// Optional multi-process stress run. The caller creates a dedicated mkdtemp
// directory containing only a random large-fixture.bin, reuses the same
// disposable test key on each restart and removes its directory afterwards.
if(process.env.LINK_QA_GROUP_SEGMENT)test('group payload survives process termination',{timeout:6*3600000},async t=>{
  const base=await fs.realpath(process.env.LINK_QA_GROUP_SEGMENT);
  const source=path.join(base,'large-fixture.bin'),stat=await fs.lstat(source);
  assert(stat.isFile()&&stat.size>MAX);
  const key=Buffer.from(process.env.LINK_QA_GROUP_TEST_KEY,'hex');assert.equal(key.length,32);
  const restore=(await fs.readdir(base)).includes('Host');
  const {owner,member,outsider,act,id,fileAction,channel}=await groupFileFixture(t,true,path.dirname(base),{base,key,restore});
  const peer=outsider.groups.files;
  if(!restore){
    await act(owner,'invite',{id,person:outsider.me.id});await until(()=>outsider.groups.snapshot().invites.length);
    await act(outsider,'answer',{id,accept:true});await until(()=>outsider.groups.records.get(id)?.view);
    member.selected=source;await fileAction(member,'offer');
    const [offer]=await fileAction(owner,'list');assert.equal(offer.size,stat.size);
    await fileAction(owner,'accept',{file:offer.id});
  }
  const [offer]=await fileAction(owner,'list'),ref={file:offer.id};
  assert.equal(offer.size,stat.size);
  assert.equal(owner.groups.files.recovery.get('share',offer.id).path,undefined);
  const started=Date.now();let peak=0,last=0;
  const original=peer.recovery.get('download',ref.file);
  console.log('Initial checkpoint: '+(original?.claim.offset||0));
  const index=[id,channel,ref.file].join('/');
  const timer=setInterval(()=>{
    const task=peer.tasks.get(ref.file);
    const n=task?.done||0;peak=Math.max(peak,process.memoryUsage().rss);
    if(n-last>=256*1024**2){last=n;console.log('Checkpoint run: '+n+' bytes');}
  },1000);
  try{
    if(!original)await fileAction(outsider,'download',ref);
    while(!peer.saved.has(index)){
      assert(peer.recovery.get('download',ref.file));
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
  }finally{clearInterval(timer);}
  await fileAction(outsider,'reveal',ref);
  assert.equal((await fs.stat(outsider.revealed)).size,stat.size);
  const actual=createHash('sha256');
  for await(const chunk of require('node:fs').createReadStream(outsider.revealed,{highWaterMark:1024**2}))actual.update(chunk);
  assert.equal(actual.digest('hex'),offer.sha);
  assert.equal((await peer.io.journal().pendingSummary()).pendingDownloads,0);
  t.diagnostic('Bytes='+stat.size+' elapsedMsSinceRestart='+(Date.now()-started)+' SHA-256='+offer.sha+' peakRSS='+peak);
});

if(process.env.LINK_QA_GROUP_LARGE_ROOT)test('actual large group payloads cross two TLS connections in sequence',{timeout:6*3600000},async t=>{
  const root=await fs.realpath(process.env.LINK_QA_GROUP_LARGE_ROOT);
  for(const gib of [10,20])await t.test(gib+' GiB verified download',{timeout:3*3600000},async t=>{
    const amount=gib*1024**3,space=await fs.statfs(root);
    assert(space.bavail*space.bsize>=amount*2+8*1024**3,'Not enough free space for both files and reserve');
    const {base,owner,member,outsider,act,id,fileAction}=await groupFileFixture(t,true,root);
    await act(owner,'invite',{id,person:outsider.me.id});await until(()=>outsider.groups.snapshot().invites.length);
    await act(outsider,'answer',{id,accept:true});await until(()=>outsider.groups.records.get(id)?.view);
    member.selected=path.join(base,'large-fixture.bin');
    const handle=await fs.open(member.selected,'wx'),expected=createHash('sha256');
    try{
      for(let pos=0;pos<amount;pos+=4*1024**2){
        const bytes=randomBytes(4*1024**2);expected.update(bytes);
        await handle.writeFile(bytes);
      }
      await handle.sync();
    }finally{await handle.close();}
    const sha=expected.digest('hex');
    await fileAction(member,'offer');
    const [offer]=await fileAction(owner,'list'),ref={file:offer.id};
    assert.equal(offer.size,amount);assert.equal(offer.sha,sha);
    await fileAction(owner,'accept',ref);
    const start=Date.now();
    let peak=0,last=0;
    const timer=setInterval(()=>{
      peak=Math.max(peak,process.memoryUsage().rss);
      const n=outsider.groups.files.tasks.get(ref.file)?.done||0;
      if(n-last>=512*1024**2){last=n;console.log('Group '+gib+' GiB: '+Math.floor(n/1024**2)+' MiB saved');}
    },1000);
    try{await fileAction(outsider,'download',ref);}
    finally{clearInterval(timer);}
    const elapsed=Date.now()-start;
    await fileAction(outsider,'reveal',ref);
    assert.equal((await fs.stat(outsider.revealed)).size,amount);
    const actual=createHash('sha256');
    for await(const chunk of require('node:fs').createReadStream(outsider.revealed,{highWaterMark:1024**2}))actual.update(chunk);
    assert.equal(actual.digest('hex'),sha);
    assert.equal(owner.groups.files.recovery.get('share',offer.id).path,undefined);
    assert.equal((await outsider.groups.files.io.journal().pendingSummary()).pendingDownloads,0);
    t.diagnostic('Bytes='+amount+' elapsedMs='+elapsed+' SHA-256='+sha+' peakRSS='+peak);
  });
});

test('live group routing obeys publisher permissions, pending approvals and caption pagination',async t=>{
  const {owner,member,outsider,ref,act,id,channel,fileAction}=await liveFixture(t);
  await assert.rejects(act(member,'channel-access',{id,channel,access:'all',largePublish:'staff'}));
  await act(owner,'role',{id,person:outsider.me.id,role:'admin'});
  await until(()=>outsider.groups.records.get(id)?.view?.role==='admin');
  await act(outsider,'channel-access',{id,channel,access:'all',largePublish:'staff'});
  await until(()=>!member.groups.files.live.has(ref.file));
  assert.equal((await fileAction(owner,'list')).length,0);
  await assert.rejects(fileAction(member,'offer'));
  const link=member.groups.files.ownerLink(id);
  const spoof={id:randomUUID(),size:MAX+1,name:'pending.bin',sha:'a'.repeat(64)};
  await assert.rejects(member.groups.files.wire.request(link,'live-offer',{group:id,channel,meta:spoof}));
  await act(owner,'channel-access',{id,channel,access:'all',largePublish:'all'});
  await until(()=>!member.groups.records.get(id).view.channels[0].largePublish);
  await fileAction(member,'offer');
  const [pending]=await fileAction(owner,'list');assert(pending.canAccept);
  await act(owner,'channel-access',{id,channel,access:'all',largePublish:'staff'});
  await assert.rejects(fileAction(owner,'accept',{file:pending.id}));
  await act(owner,'channel-access',{id,channel,access:'all',largePublish:'all'});
  const caption='界'.repeat(1024);
  for(let i=0;i<16;i++){
    const meta={...spoof,id:randomUUID()};
    await member.groups.files.wire.request(link,'live-offer',{group:id,channel,meta,caption});
    await fileAction(owner,'accept',{file:meta.id});
  }
  const list=await fileAction(outsider,'list');
  assert.equal(list.length,16);assert(list.every(r=>r.caption===caption));
  await act(owner,'clear',{id,channel});assert.equal((await fileAction(outsider,'list')).length,0);
});
test('a live download limits bandwidth during streaming and cancels pending pacing on pause',{timeout:120000},async t=>{
  const {owner,member,outsider,ref,fileAction,hash,source}=await liveFixture(t);
  const peer=outsider.groups.files;
  const previous=outsider.library.streaming;
  outsider.library.streaming=true;
  const requested=[],call=peer.wire.request.bind(peer.wire);
  peer.wire.request=(link,op,a,signal)=>{
    if(op==='read')requested.push(performance.now());
    return call(link,op,a,signal);
  };
  const started=fileAction(outsider,'download',ref);
  await until(()=>requested.length>=4);
  const delta=requested[3]-requested[0];
  assert(delta>=1000,'Four 96 KiB requests must be paced during a stream');
  await fileAction(outsider,'pause',ref);await started;
  assert.equal(peer.reader.active,0);assert.equal(peer.wire.pending.size,0);
  outsider.library.streaming=previous;
  member.roomInfo=()=>null;owner.roomInfo=()=>null;
  await fileAction(outsider,'resume',ref);await fileAction(outsider,'reveal',ref);
  assert.equal(await hash(source),await hash(outsider.revealed));
  t.diagnostic('First four requests with active stream: '+Math.round(delta)+' ms.');
});
