import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {GameFiles} from '../src/game/files.cjs';
import {randomUUID} from 'node:crypto';
import {RoomFiles} from '../src/renderer/room-files.mjs';
import {frame,unpack,FRAME,RANGE} from '../src/renderer/file-ranges.mjs';
import {ShelfStorage,BLOCK,MAX} from '../src/files/storage.cjs';
import {supportsSize,validMeta} from '../src/files/attachment-meta.cjs';
import {FileWire} from '../src/files/file-wire.cjs';
import {liveMeta} from '../src/groups/recovery.cjs';
import {PersonalAttachments} from '../src/direct/personal-attachments.cjs';

const meta={name:'Build.bin',size:256*1024**3,sha:'a'.repeat(64)};
test('chat files above 64 GiB require the extended client and preserve high disk and frame offsets',async()=>{
  assert.equal(MAX,meta.size);
  const old={largeFiles:true},current={...old,extendedFiles:true};
  assert(supportsSize({},256*1024**2));
  assert(!supportsSize({},256*1024**2+1));
  assert(supportsSize(old,64*1024**3));
  assert(!supportsSize(old,64*1024**3+1));
  assert(supportsSize(current,MAX));
  assert(!supportsSize(current,MAX+1));
  const id=randomUUID();
  assert(validMeta(meta)&&liveMeta({id,...meta}));
  assert(!validMeta({...meta,size:MAX+1})&&!liveMeta({id,...meta,size:MAX+1}));
  const pos=Math.floor(MAX/FRAME)*FRAME,source=new ShelfStorage();
  source.sources.set(id,{size:MAX,stamp:1,stat:async()=>({mtimeMs:1,size:MAX}),
    async read(bytes,start,length,offset){
      assert.equal(offset,pos);bytes.fill(0x71);return {bytesRead:length};
    }});
  try{
    const tail=await source.readBytes(id,pos,8*BLOCK);
    const packet=unpack(frame(id,pos,tail).buffer);
    assert.equal(packet.pos,pos);assert.equal(packet.bytes.length,MAX-pos);
    assert.deepEqual(Buffer.from(packet.bytes),Buffer.alloc(MAX-pos,0x71));
  }finally{await source.close();}
});

test('an older friend or LAN host rejects a 65 GiB build before reading it',async t=>{
  const old={largeFiles:true},selection={filename:'sample.bin'};
  t.mock.method(fs,'stat',async()=>({size:65*1024**3}));
  let reads=0,ended=0;
  const store={offer(){reads++;throw Error('Unexpected read');}};
  const dm={available:true,chats:{service:{}},task:()=>({store}),peers:()=>[old],fresh:()=>true,end:()=>ended++};
  await assert.rejects(PersonalAttachments.prototype.offer.call(dm,'peer',undefined,undefined,selection),/64 ГиБ/);
  const room={owner:{device:'primary'}},lan={require:()=>room,shelf:store,linkTo:()=>old};
  await assert.rejects(GameFiles.prototype.offer.call(lan,'local','room',selection),/обновите LINK/);
  assert.equal(ended,1);assert.equal(lan.selecting,null);assert.equal(reads,0);
});

test('room file priority extends a bounded window without downloading an offer or issuing duplicate requests',async t=>{
  const sent=[],shelf=new RoomFiles({role:'guest',hostId:'host',selfId:'self'},async()=>randomUUID());
  t.after(()=>shelf.close());
  const ch={label:'link-files-v1',readyState:'open',bufferedAmount:0,send:r=>sent.push(JSON.parse(r)),close(){}};
  shelf.attach('host',ch);ch.onopen();await shelf.message('host',{op:'capabilities',ranges:1});
  const id=randomUUID();
  await shelf.message('host',{op:'offer',id,author:'host',...meta});
  await shelf.message('host',{op:'offer',id:randomUUID(),author:'host',...meta,size:MAX+1});
  assert.equal(shelf.entries.size,1);
  const ranges=()=>sent.filter(m=>m.op==='range').map(m=>[m.pos,m.length]);
  assert.deepEqual(ranges(),[]);
  await shelf.start(shelf.entries.get(id));
  assert.deepEqual(ranges(),[[0,RANGE],[RANGE,RANGE]]);
  shelf.preferFiles=true;shelf.pull(shelf.downloads.get(id));shelf.pull(shelf.downloads.get(id));
  assert.deepEqual(ranges(),[[0,RANGE],[RANGE,RANGE],[2*RANGE,RANGE]]);
  shelf.preferFiles=false;shelf.pull(shelf.downloads.get(id));
  assert.equal(ranges().length,3);await shelf.cancel(id);
});

test('auto mode protects calls and screen shares, fast mode still requires shared contact credit',async()=>{
  const service={roomInfo:()=>({}),library:{streaming:true}};
  const pace=()=>PersonalAttachments.prototype.mediaPace.call({chats:{service}});
  assert.equal(pace(),750);service.library.streaming=false;assert.equal(pace(),375);
  service.preferFiles=true;assert.equal(pace(),0);
  let live=true,checks=0,writes=0;
  const wire=new FileWire('game-file',()=>live,async()=>'x'.repeat(96000),()=>1);
  const link={socket:{},reserveFile(){checks++;return false;},send(){writes++;return true;}};
  const job=wire.receive(link,{id:randomUUID(),op:'read',scope:1,args:{}});
  await new Promise(resolve=>setImmediate(resolve));
  assert(checks>0);live=false;
  await job;assert.equal(writes,0);assert.equal(wire.inflight.get(link),0);
});

test('chat attachment controls share actions and respect transport permissions',async()=>{
  const {attachmentCommands}=await import('../src/renderer/chat-attachments.mjs');
  const keys=(state,extra={},own=false,options)=>attachmentCommands({state,...extra},own,options).map(([key])=>key);
  assert.deepEqual(keys('offered'),['download']);
  assert.deepEqual(keys('offered',{},true),['withdraw']);
  assert.deepEqual(keys('receiving',{canPause:true}),['pause','cancel']);
  assert.deepEqual(keys('receiving'),['cancel']);
  assert.deepEqual(keys('paused'),['resume','cancel']);
  assert.deepEqual(keys('paused',{},false,{canResume:false}),['cancel']);
  assert.deepEqual(keys('saved'),['reveal']);
  assert.deepEqual(keys('withdrawn',{},true,{revealOriginal:true}),[]);
  assert.deepEqual(keys('reconnecting',{resumeAvailable:true}),['download','cancel']);
  assert.deepEqual(keys('preparing'),['cancel']);
});

test('media room rejects an old host before hashing, then allows a compatible host on the new channel',async t=>{
  const store=new ShelfStorage(),sent=[],calls=[];
  let reads=0,closes=0;
  t.mock.method(fs,'open',async()=>({
    stat:async()=>({size:65*1024**3,isFile:()=>true}),
    read:async()=>{reads++;throw Error('unexpected disk read');},
    close:async()=>{closes++;},
  }));
  const guest=new RoomFiles({role:'guest',hostId:'host',selfId:'self'},async r=>{
    if(r.op!=='offer')return;
    calls.push(r.extendedFiles);
    if(!r.extendedFiles)return store.offerRoom('build.bin',r.extendedFiles);
    return {...meta,id:randomUUID()};
  });
  t.after(async()=>{guest.close();await store.close();});
  const connect=()=>{
    const ch={label:'link-files-v1',readyState:'open',bufferedAmount:0,send:r=>sent.push(JSON.parse(r)),close(){}};
    guest.attach('host',ch);ch.onopen();return ch;
  };
  const old=connect(),caps={op:'capabilities',ranges:1,extendedFiles:true};
  assert.deepEqual(sent[0],caps);
  await guest.message('host',{...caps,extendedFiles:'true'});
  await assert.rejects(guest.offer(),/64 ГиБ/);
  assert.equal(guest.entries.size,0);assert.equal(store.sources.size,0);
  assert.equal(reads,0);assert.equal(closes,1);
  old.onclose();
  const next=connect();
  old.onmessage({data:JSON.stringify(caps)});
  assert.equal(guest.canOfferExtended(),false);
  await guest.message('host',caps);
  await guest.offer();
  assert.deepEqual(calls,[false,true]);
  const offers=()=>sent.filter(m=>m.op==='offer');
  assert.equal(offers().length,1);assert.equal(offers()[0].size,MAX);
  next.onclose();connect();
  assert.equal(guest.canOfferExtended(),false);
  await guest.message('host',{op:'capabilities',ranges:1});
  assert.equal(offers().length,1);
  await guest.message('host',caps);await guest.message('host',caps);
  assert.equal(offers().length,2);assert.equal(offers()[0].id,offers()[1].id);
});

test('host sends huge room offers only to compatible guests and keeps 64 GiB offers universal',async t=>{
  const host=new RoomFiles({role:'host',selfId:'host'},async()=>{});
  t.after(()=>host.close());
  const connect=peer=>{
    const messages=[],ch={label:'link-files-v1',readyState:'open',bufferedAmount:0,send:r=>messages.push(JSON.parse(r)),close(){}};
    host.attach(peer,ch);ch.onopen();
    return ()=>messages.filter(m=>m.op==='offer').map(m=>m.id);
  };
  const old=connect('old'),next=connect('next');
  await host.message('old',{op:'capabilities',ranges:1});
  const universal=randomUUID(),large=randomUUID(),guest=randomUUID();
  host.publish({...meta,id:universal,size:64*1024**3});
  host.publish({...meta,id:large});
  assert.deepEqual(next(),[universal]);
  await host.message('next',{op:'capabilities',ranges:1,extendedFiles:true});
  connect('other');
  await host.message('other',{op:'offer',...meta,id:guest});
  assert.deepEqual(next(),[universal,large,guest]);assert.deepEqual(old(),[universal]);
  assert.equal(host.downloads.size,0);
});
