'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),tls=require('node:tls');
const {randomBytes,randomUUID}=require('node:crypto');
const {DirectService}=require('../src/direct/service.cjs');
const {friend,seed}=require('../src/direct/identity.cjs');
const {createRoomCertificate,fingerprintOf}=require('../src/core/certificate.cjs');
const {BLOCK}=require('../src/files/storage.cjs');
const {GameFiles}=require('../src/game/files.cjs');
const {transferStatus,transferAction}=require('../src/direct/transfer-status.cjs');
async function until(fn){
  for(let i=0;i<800;i++){if(await fn())return;await new Promise(r=>setTimeout(r,10));}
  throw Error('Condition timed out');
}
test('LAN shelf pressure keeps published sources, current downloads and relayed reads alive',async t=>{
  const me={id:'host',device:'local'},peer={id:'peer',device:'guest',ticket:randomUUID()};
  const room={id:randomUUID(),host:true,messages:[],roster:[me,peer]};
  const game={active:room,link:()=>undefined,append(entry){
    room.messages.push(entry);if(room.messages.length>80)room.messages.shift();
  }};
  const files=new GameFiles({me,game,blocked:()=>false,update(){}},{downloads:()=>os.tmpdir()});
  files.reconcile();
  t.after(async()=>{game.active=null;files.reconcile();await Promise.all(files.work);});
  const offer=()=>files.offer(me.id,room.id,{name:'sample.bin',bytes:Buffer.from('data')});
  for(let i=0;i<24;i++)await offer();
  await assert.rejects(offer(),/Передачи файлов/);
  const local=room.messages[0],publish=()=>files.add(peer,randomUUID(),local.attachment,'',Date.now());
  const downloading=publish(),relaying=publish(),inactive=publish();
  files.downloads.set(downloading.id,{item:downloading});
  relaying.readers.set('guest-2',{until:Date.now()+60000});
  while(files.items.size<80)publish();
  publish();
  assert.equal(files.items.size,80);
  assert(!files.items.has(inactive.id));
  assert(files.shelf.sources.has(local.id));
  assert(files.downloads.has(downloading.id));
  assert.equal(files.items.get(relaying.id),relaying);
  for(const entry of files.items.values())if(entry.device===peer.device)entry.readers.set('guest-3',{busy:true});
  assert.throws(publish);
  assert.equal(files.items.size,80);
  files.command({op:'game-file',profileId:me.id,room:room.id,action:'withdraw',messageId:local.id});
  assert(!files.shelf.sources.has(local.id));
  await offer();
  assert(!files.items.has(local.id));
  assert.equal(files.shelf.sources.size,24);
  assert.equal(files.items.size,80);
});

test('three admitted LAN clients transfer consented files and clips through the host with adapters off',{timeout:35000},async t=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'link-lan-files-')),clients=[],servers=[];
  t.after(async()=>{
    await Promise.all(clients.map(s=>s.stop()));
    await Promise.all(servers.map(s=>new Promise(r=>s.close(r))));
    await fs.rm(base,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  const cert=await createRoomCertificate();
  async function client(name){
    const downloads=path.join(base,name);await fs.mkdir(downloads);
    let profile={name,root:seed(),device:seed(),friends:[],dht:false,lan:''};
    const s=new DirectService({store:{read:()=>profile,write:p=>{profile=p;}},nics:()=>[],
      attachmentIO:{downloads:()=>downloads,choose:()=>s.selected,reveal:file=>{s.revealed=file;}}});
    clients.push(s);s.start();return s;
  }
  async function connect(a,b){
    a.setFriend(friend(b.me,'friend'));b.setFriend(friend(a.me,'friend'));
    const attach=(s,other,socket)=>s.attach(socket,'lan',socket.exportKeyingMaterial(32,'CRAFTCODE LINK LAN').toString('hex'),other.me.id,other.me.device);
    const server=tls.createServer({key:cert.key,cert:cert.cert,minVersion:'TLSv1.3'},socket=>attach(a,b,socket));
    await new Promise(r=>server.listen(0,'127.0.0.1',r));servers.push(server);
    const socket=tls.connect({host:'127.0.0.1',port:server.address().port,rejectUnauthorized:false,minVersion:'TLSv1.3'});
    await new Promise((r,j)=>{socket.once('secureConnect',r);socket.once('error',j);});
    assert.equal(fingerprintOf(socket.getPeerCertificate(true).raw),cert.fingerprint);attach(b,a,socket);
    await until(()=>a.linksTo(b.me.id).some(l=>l.lanFiles)&&b.linksTo(a.me.id).some(l=>l.lanFiles));
  }
  const [host,alice,bob]=await Promise.all(['Host','Alice','Bob'].map(client));
  await connect(host,alice);await connect(host,bob);
  host.game.create('Local match');const room=host.game.active.id;
  async function invite(s){
    host.game.invite(s.me.id);await until(()=>s.game.invitations.size);
    s.game.answer(s.game.state().invitations[0].id,true);
    await until(()=>!s.game.active?.waiting&&s.game.files.supported());
  }
  await invite(alice);await invite(bob);
  const command=(s,action,messageId)=>s.game.files.command({op:'game-file',profileId:s.me.id,room,action,messageId});
  assert.equal(alice.contact(bob.me.id),undefined);
  assert(clients.every(s=>s.gameNet.phase==='off'));
  const bytes=randomBytes(4*BLOCK+17),filename=path.join(base,'selected.bin');await fs.writeFile(filename,bytes);
  await alice.game.files.offer(alice.me.id,room,{filename},'Карта матча');
  const id=alice.game.active.messages.at(-1).id;
  await until(()=>bob.game.active.messages.some(e=>e.id===id));
  assert.equal(host.game.files.shelf.incoming.size,0);assert.equal(bob.game.files.shelf.incoming.size,0);
  assert.equal(bob.game.active.messages.at(-1).text,'Карта матча');
  const scope=s=>({profileId:s.me.id,profileDevice:s.me.device});
  const rows=s=>transferStatus(s,{op:'transfer-status',...scope(s)});
  const transfer=(s,action,id)=>transferAction(s,{op:'transfer-action',...scope(s),scope:'lan',room,id,action});
  assert.equal(rows(bob).find(r=>r.id===id).status,'offered');
  const offered=host.game.files.items.get(id);
  await assert.rejects(host.game.files.remote(host.linksTo(bob.me.id)[0],'offer',{id,attachment:offered.attachment,text:'collision'}));
  assert.equal(host.game.files.items.get(id),offered);
  await assert.rejects(host.game.files.remote(host.linksTo(bob.me.id)[0],'offer',{id:randomUUID(),attachment:{...offered.attachment,name:'../secret'},text:''}));
  await assert.rejects(host.game.files.remote(host.linksTo(bob.me.id)[0],'read',{id,pos:BLOCK,token:randomUUID()}));
  const fake={kind:'game-file',op:'result',ok:true,id:randomUUID(),scope:room+'/'+bob.game.active.ticket,value:bytes.toString('base64')};
  await bob.game.files.receive(bob.linksTo(host.me.id)[0],fake);
  assert.equal(bob.game.files.shelf.incoming.size,0,'unsolicited bytes do not start a download');
  await transfer(bob,'download',id);assert.equal(rows(bob).find(r=>r.id===id).status,'saved');await transfer(bob,'reveal',id);
  assert.deepEqual(await fs.readFile(bob.revealed),bytes);
  assert.equal(host.game.files.receipts.size,0);
  await assert.rejects(host.game.files.remote(host.linksTo(bob.me.id)[0],'withdraw',{id}));
  await assert.rejects(command(alice,'download',id));
  alice.game.clearChat(room,id);
  assert.equal(alice.game.active.messages.length,0);
  assert.deepEqual(rows(alice).find(r=>r.id===id).actions,['withdraw'],'a completed transfer is still a live share');
  await assert.rejects(transfer(bob,'withdraw',id));
  await assert.rejects(transfer(host,'withdraw',id));
  await transfer(alice,'withdraw',id);await until(()=>bob.game.files.items.get(id).withdrawn);
  assert(!rows(alice).some(r=>r.id===id));
  await assert.rejects(transfer(alice,'withdraw',id));
  assert.equal(bob.game.state().room.messages.find(e=>e.id===id).attachment.state,'saved');
  await assert.rejects(command(host,'download',id));
  const last=bob.game.active.messages.at(-1).id;
  bob.game.clearChat(room,last);assert.equal(bob.game.state().room.hasDownloads,true);
  const previousDownloads=bob.game.files.io.downloads();
  const selectedDownloads=path.join(base,'new download location');await fs.mkdir(selectedDownloads);
  bob.game.files.io.downloads=()=>selectedDownloads;
  bob.game.files.io.downloadRoots=()=>[selectedDownloads,previousDownloads];
  assert.equal((await bob.game.files.clearDownloads(room,null)).removed,1);
  await assert.rejects(fs.stat(bob.revealed),{code:'ENOENT'});
  assert.deepEqual(await fs.readFile(filename),bytes,'selected original retained');

  // The host file channel disappears while this guest still holds its seat.
  await alice.game.files.offer(alice.me.id,room,{filename});
  const offline=alice.game.active.messages.at(-1).id,sourceLink=alice.linksTo(host.me.id)[0];
  await until(()=>bob.game.files.items.has(offline));
  for(let n=0;n<80;n++)alice.game.append({id:randomUUID(),text:'test'});
  assert(!alice.game.active.messages.some(entry=>entry.id===offline));
  sourceLink.lanFiles=false;
  assert(!alice.game.files.supported());
  assert.deepEqual(rows(alice).find(r=>r.id===offline).actions,['withdraw']);
  await transfer(alice,'withdraw',offline);
  assert(!alice.game.files.shelf.sources.has(offline));
  assert(!host.game.files.items.get(offline).withdrawn);
  sourceLink.lanFiles=true;
  await assert.rejects(alice.game.files.remote(sourceLink,'source',{reader:bob.me.device,id:offline,token:randomUUID(),pos:0}));
  alice.game.files.reconcile();
  await until(()=>bob.game.files.items.get(offline).withdrawn);
  assert.deepEqual(await fs.readFile(filename),bytes);

  // A single request transports 192 KiB between up-to-date LAN clients.
  // Simulate each old leg independently on the same real TLS connections.
  const large=randomBytes(80*BLOCK+37),sourcePath=path.join(base,'large.bin');
  await fs.writeFile(sourcePath,large);
  const publisher=host.linksTo(alice.me.id)[0],reader=bob.linksTo(host.me.id)[0];
  assert(publisher.lanChunks&&reader.lanChunks&&reader.extendedFiles);
  const round=bob.game.files.round.bind(bob.game.files);
  const feature=host.linksTo(bob.me.id)[0];
  await assert.rejects(host.game.files.remote(feature,'read',{id,pos:0,token:randomUUID(),chunk:2}));
  for(const mode of ['old-reader','current','old-source']){
    const legacy=mode==='old-reader',requests=[];
    reader.lanChunks=!legacy;publisher.lanChunks=mode!=='old-source';
    bob.game.files.round=(link,op,args)=>{
      if(op==='read')requests.push([args.pos,args.chunk]);
      return round(link,op,args);
    };
    await alice.game.files.offer(alice.me.id,room,{filename:sourcePath});
    const message=alice.game.active.messages.at(-1).id;
    await until(()=>bob.game.files.items.has(message));
    const started=performance.now();
    await command(bob,'download',message);
    const elapsed=performance.now()-started;
    await command(bob,'reveal',message);
    assert.deepEqual(await fs.readFile(bob.revealed),large,mode);
    assert.equal(host.game.files.receipts.size,0);
    const step=legacy?BLOCK:8*BLOCK;
    assert.equal(requests.length,Math.ceil(large.length/step));
    assert(requests.every(([pos,chunk],n)=>pos===step*n&&chunk===(legacy?undefined:1)));
    t.diagnostic(mode+'  '+large.length+' bytes, '+requests.length+' requests, '+Math.round(elapsed)+' ms');
    await command(alice,'withdraw',message);
    await until(()=>bob.game.files.items.get(message).withdrawn);
    assert.equal((await bob.game.files.clearDownloads(room,message)).removed,1);
  }
  publisher.lanChunks=reader.lanChunks=true;
  bob.game.files.round=round;

  const png=Buffer.from('89504e470d0a1a0a00000000','hex');
  await host.game.files.offer(host.me.id,room,{name:'picture.png',bytes:png},'Снимок');
  const photo=host.game.active.messages.at(-1).id;
  await until(()=>bob.game.files.items.has(photo));await command(bob,'download',photo);
  assert.deepEqual(Buffer.from((await command(bob,'preview',photo)).bytes),png);
  await command(bob,'reveal',photo);
  assert.equal(path.relative(await fs.realpath(selectedDownloads),bob.revealed).startsWith('..'),false,'new downloads use the selected location in the current LAN');
  await fs.writeFile(bob.revealed,'my edited file');
  const result=await bob.game.files.clearDownloads(room,photo);assert.equal(result.kept,1);
  assert.equal(await fs.readFile(bob.revealed,'utf8'),'my edited file');
  for(const kind of ['voice','circle']){
    const clip=Buffer.from('1a45dfa300000000','hex');
    await alice.game.files.offer(alice.me.id,room,undefined,'',kind,clip);
    const id=alice.game.active.messages.at(-1).id;
    await until(()=>bob.game.files.items.has(id));
    await command(bob,'download',id);
    const view=await command(bob,'preview',id);
    assert.equal(view.type,kind==='voice'?'audio/webm':'video/webm');assert.deepEqual(Buffer.from(view.bytes),clip);
    assert.equal(bob.game.state().room.messages.find(e=>e.id===id).attachment.played,false);
    await command(bob,'played',id);
    assert.equal(bob.game.state().room.messages.find(e=>e.id===id).attachment.played,true);
    assert.equal(alice.game.state().room.messages.find(e=>e.id===id).attachment.played,false);
    assert.throws(()=>command(alice,'played',id));
  }
  const listened=bob.game.active.messages.at(-1).id;
  assert.throws(()=>bob.game.files.command({op:'game-file',action:'played',profileId:alice.me.id,room,messageId:listened}));
  assert.throws(()=>bob.game.files.command({op:'game-file',action:'played',profileId:bob.me.id,room:randomUUID(),messageId:listened}));
  bob.game.clearChat(room,listened);assert.throws(()=>command(bob,'played',listened));
  const source=await fs.readFile(filename);
  await host.game.files.offer(host.me.id,room,{filename});
  const altered=host.game.active.messages.at(-1).id;
  await until(()=>bob.game.files.items.has(altered));await fs.writeFile(filename,Buffer.alloc(source.length));
  await assert.rejects(command(bob,'download',altered));assert(!bob.game.files.items.get(altered).saved);
  assert.notEqual(rows(host).find(r=>r.id===altered)?.status,'sending','failed source read cannot remain active');
  await fs.writeFile(filename,source);

  // The host grants five initial offers, then one per second. Wait for
  // ordinary credit for both remaining offers, even on a fast test machine.
  await until(()=>host.game.files.starts.get(publisher).take(0)&&host.game.files.starts.get(publisher).tokens>=2);
  // While the source read is in flight, clear the publisher's chat and revoke
  // via the transfer manager. Delayed bytes cannot complete the cancelled read.
  await alice.game.files.offer(alice.me.id,room,{filename});
  const revoked=alice.game.active.messages.at(-1).id;
  await until(()=>bob.game.files.items.has(revoked));
  const shelf=alice.game.files.shelf,original=shelf.read;
  let releaseRead;
  shelf.read=async(...args)=>{
    const data=await original.apply(shelf,args);
    await new Promise(resolve=>{releaseRead=resolve;});
    return data;
  };
  const blockedRead=command(bob,'download',revoked);blockedRead.catch(()=>{});
  try{
    await until(()=>releaseRead);
    alice.game.clearChat(room,revoked);
    assert.equal(rows(alice).find(row=>row.id===revoked).status,'sending');
    await transfer(alice,'withdraw',revoked);
    await until(()=>bob.game.files.items.get(revoked).withdrawn);
    assert(!bob.game.files.downloads.has(revoked));
  }finally{shelf.read=original;releaseRead?.();}
  assert.equal(await blockedRead,false);
  assert(!bob.game.files.receipts.has(revoked));
  assert.deepEqual(await fs.readFile(filename),source);

  // Capture delayed bytes at the relay, then revoke the reader's admission.
  await alice.game.files.offer(alice.me.id,room,{filename});
  const pending=alice.game.active.messages.at(-1).id;await until(()=>bob.game.files.items.has(pending));
  let release,readStarted=false;
  const read=alice.game.files.shelf.read.bind(alice.game.files.shelf);
  alice.game.files.shelf.read=async(...a)=>{readStarted=true;await new Promise(r=>{release=r;});return read(...a);};
  const job=command(bob,'download',pending);job.catch(()=>{});
  await until(()=>readStarted);
  bob.game.clearChat(room,pending);assert.equal(rows(bob).find(r=>r.id===pending)?.status,'receiving','an active download survives local text history clear');
  bob.game.leave();release();assert.equal(await job,false);
  assert.equal(rows(bob).length,0);
  assert.equal(bob.game.files.room,null);
  assert.equal(host.game.files.shelf.incoming.size,0);
  await until(()=>bob.game.files.work.size===0);
  assert.equal((await fs.readdir(path.join(selectedDownloads,'CRAFTCODE LINK','LAN-'+room))).some(n=>n.endsWith('.part')),false);
  await until(()=>!host.game.active.roster.some(p=>p.device===bob.me.device));
  await invite(bob);
  const peer=host.linksTo(bob.me.id)[0];
  await assert.rejects(host.game.files.remote(peer,'read',{id:pending,pos:0,token:randomUUID()}),'readmission does not grant old attachments');
  const count=host.game.files.items.size;
  await host.game.files.receive(peer,{kind:'game-file',scope:fake.scope,id:randomUUID(),op:'offer',
    args:{id:randomUUID(),attachment:offered.attachment,text:'stale admission'}});
  assert.equal(host.game.files.items.size,count);
  const current=bob.linksTo(host.me.id)[0];current.lanFiles=false;
  assert.equal(bob.game.state().room.canShareFiles,false);
  await assert.rejects(bob.game.files.offer(bob.me.id,room,{filename}));
  current.lanFiles=true;
  console.log('PASS three TLS LINK profiles, non-friend guests, adapters off; file bytes 98321, captions, image/voice/circle previews, explicit save, clear/retry, edited/original retention, leave during relay and stale admission.');
});
