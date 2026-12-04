'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {createCipheriv,createDecipheriv,randomBytes,randomUUID}=require('node:crypto');
const {Duplex}=require('node:stream');
const {DirectService}=require('../src/direct/service.cjs');
const {ProfileStore,publicCard,seed,friend,seal,unseal}=require('../src/direct/identity.cjs');
const {activeMute,readChatMutes,muteValue}=require('../src/direct/chat-mutes.cjs');
const profile=name=>({name,root:seed(),device:seed(),friends:[],dht:false,lan:''});
const DAY=86400000;
test('chat mute accepts fixed choices, expires exactly and rejects nonfriend or malformed saved data',()=>{
 const a={id:'a'.repeat(64),state:'friend'},b={id:'b'.repeat(64),state:'friend'},c={id:'c'.repeat(64),state:'invited'},now=2000000;
 assert.equal(muteValue('hour',now),now+3600000);
 assert.equal(muteValue('eightHours',now),now+28800000);
 assert.equal(muteValue('day',now),now+DAY);
 assert.equal(muteValue('forever',now),'forever');
 assert.equal(muteValue('off',now),0);
 for(const value of [42,null,'constructor','__proto__','hourly'])assert.equal(muteValue(value,now),undefined);
 assert.equal(activeMute(now,now),0);
 assert.equal(activeMute(now+1,now),now+1);
 assert.equal(activeMute(now+DAY+1,now),0);
 const saved={[a.id]:now+DAY,[b.id]:'forever',[c.id]:'forever',unknown:'forever'};
 assert.deepEqual(readChatMutes([a,b,c],saved,now),{[a.id]:now+DAY,[b.id]:'forever'});
 assert.deepEqual(readChatMutes([a,b,c],saved,now+DAY),{[b.id]:'forever'});
 assert.deepEqual(readChatMutes([a],Object.create({[a.id]:'forever'}),now),{});
});
async function wait(condition,timeout=5000){
 const until=Date.now()+timeout;
 while(!condition()){if(Date.now()>until)throw Error('Timed out waiting for fixture');await new Promise(r=>setTimeout(r,10));}
}
test('per-contact mute is local and scoped, persists encrypted, and does not discard messages or unread counts',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'link-notice-')),services=[];
 t.after(async()=>{try{await Promise.all(services.map(service=>service.stop()));}
   finally{await fs.rm(directory,{recursive:true,force:true,maxRetries:12,retryDelay:100});}});
 const key=randomBytes(32);
 const encryption={isEncryptionAvailable:()=>true,encryptString(text){
   const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
   return Buffer.concat([iv,cipher.update(text),cipher.final(),cipher.getAuthTag()]);
 },decryptString(bytes){
   const cipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));cipher.setAuthTag(bytes.subarray(-16));
   return Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString();
 }};
 const first=profile('Demo one'),second=profile('Demo two'),third=profile('Demo pending'),incoming=[];
 first.friends=[friend(publicCard(second),'friend'),friend(publicCard(third))];
 second.friends=[friend(publicCard(first),'friend')];
 function open(sub,p,chatEvent){
   const store=new ProfileStore(path.join(directory,sub),encryption);store.write(p);
   const s=new DirectService({store,nics:()=>[],chatEvent});services.push(s);s.start();return s;
 }
 const a=open('a',first,event=>incoming.push(event)),b=open('b',second),id=b.me.id;
 const cmd={owner:a.me.id,device:a.me.device,id,mode:'eightHours'};
 for(const bad of [{owner:b.me.id},{device:b.me.device},{id:publicCard(third).id},{id:'invalid'},{mode:'invalid'}])
   assert.throws(()=>a.setChatMute({...cmd,...bad}));
 a.setChatMute(cmd);
 assert(a.chatMutedUntil(id)>Date.now());
 assert.equal(a.snapshot().friends.find(f=>f.id===id).chat.mutedUntil,a.chatMutedUntil(id));
 assert.deepEqual(a.store.read().chatMutes,{[id]:a.chatMutedUntil(id)});
 assert.equal((await unseal(await seal(a.profile,'sample test passphrase'),'sample test passphrase')).chatMutes,undefined);
 assert.equal((await fs.readFile(a.store.file)).includes(Buffer.from('"chatMutes"')),false);
 assert.equal(b.chatMutedUntil(a.me.id),0);
 let left,right;
 const stream=get=>new Duplex({read(){},write(data,_encoding,done){get().push(Buffer.from(data));done();}});
 left=stream(()=>right);right=stream(()=>left);
 for(const s of [left,right])s.on('error',()=>{});
 left.on('close',()=>right.destroy());right.on('close',()=>left.destroy());
 const binding=seed();
 a.attach(left,'lan',binding,b.me.id,b.me.device);b.attach(right,'lan',binding,a.me.id,a.me.device);
 await wait(()=>a.snapshot().friends.find(f=>f.id===id).chat.supported);
 b.chats.send(a.me.id,'Demo message',randomUUID());
 await wait(()=>a.chats.summary(a.contact(id)).unread===1);
 assert(incoming.some(event=>event.incoming===true));
 const message=a.chats.history(id).messages[0];
 assert.equal(message.text,'Demo message');
 a.setChatMute({...cmd,mode:'off'});
 assert.equal(a.chatMutedUntil(id),0);assert.equal(a.chats.summary(a.contact(id)).unread,1);
 assert.equal(a.store.read().chatMutes[id],undefined);
 a.profile.chatMutes={[id]:Date.now()-1};a.tick();assert.equal(a.profile.chatMutes[id],undefined);
 a.setChatMute({...cmd,mode:'forever'});
 assert.equal(a.chatMutedUntil(id),'forever');
 a.forget(id,true);assert.equal(a.store.read().chatMutes[id],undefined);
 assert.throws(()=>a.setChatMute(cmd));
});
