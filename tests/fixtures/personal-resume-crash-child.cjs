'use strict';
// Dedicated synthetic peer for the abrupt process-exit resume test. This is
// intentionally neither Electron nor a process with the user's profile.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),tls=require('node:tls');
const crypto=require('node:crypto'),{once}=require('node:events');
const {DirectService}=require('../../src/direct/service.cjs');
const {ProfileStore,publicCard}=require('../../src/direct/identity.cjs');
const {chatCommand}=require('../../src/direct/personal-chats.cjs');
const {transferStatus}=require('../../src/direct/transfer-status.cjs');
const {fingerprintOf}=require('../../src/core/certificate.cjs');
const {FILE_CHUNK,FILE_WINDOW}=require('../../src/direct/links.cjs');
const {PartialJournal}=require('../../src/files/partial-journal.cjs');

const send=m=>process.send?.(m);
async function main(){
  assert(process.send);const root=await fs.realpath(process.argv[2]),tmp=await fs.realpath(os.tmpdir());
  assert.equal(path.dirname(root),tmp);assert(path.basename(root).startsWith('link-crash-resume-'));
  const dir=path.join(root,'receiver'),downloads=path.join(root,'downloads');
  for(const p of [dir,downloads])assert.equal(await fs.realpath(p),p);
  const key=Buffer.from(process.env.LINK_FIXTURE_RESUME_KEY||'','hex');assert.equal(key.length,32);
  const encryption={isEncryptionAvailable:()=>true,
    encryptString(text){
      const nonce=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,nonce);
      return Buffer.concat([nonce,cipher.update(text,'utf8'),cipher.final(),cipher.getAuthTag()]);
    },
    decryptString(b){
      const dec=crypto.createDecipheriv('aes-256-gcm',key,b.subarray(0,12));dec.setAuthTag(b.subarray(-16));
      return Buffer.concat([dec.update(b.subarray(12,-16)),dec.final()]).toString('utf8');
    }
  };
  const store=new ProfileStore(dir,encryption),journal=new PartialJournal(dir),profile=store.read();
  // Match Electron's startup sequence for this isolated profile/root.
  let claims=new Map();if(profile){store.chatHistory.open(publicCard(profile));try{claims=store.chatHistory.resumeClaims(profile);}finally{store.chatHistory.close();}}
  await journal.recover(downloads,claims);
  const service=new DirectService({store,attachmentIO:{downloads:()=>downloads,reveal:p=>p,journal:()=>journal},nics:()=>[]});
  if(profile)service.start();else service.create('Receiver');
  const action=(peer,op,more={})=>chatCommand(service,{op:'chat-attachment',profileId:service.me.id,id:peer,action:op,...more});
  const claim=(peer,id)=>service.chats.storage.resumeFor(service.chats.storage.message(peer,service.chats.epoch(service.contact(peer)),id));
  let armed=false;
  const put=service.chats.files.putBlock.bind(service.chats.files);
  service.chats.files.putBlock=async(t,pos,bytes)=>{
    const result=await put(t,pos,bytes);
    // Let the first full window reach its real fsync + SQLite checkpoint.
    // Then write one actual TLS chunk beyond it and pause before advancing
    // the in-memory prefix or committing the next checkpoint. The parent
    // kills only this fixture process; no synthetic tail is appended.
    if(armed&&pos===FILE_CHUNK*FILE_WINDOW){
      armed=false;const receipt=claim(t.person,t.id);assert.equal(receipt.offset,pos);
      send({event:'crash-ready',receipt,tailEnd:result.pos});
      await new Promise(()=>{});
    }
    return result;
  };
  send({event:'ready',id:service.me.id,device:service.me.device,card:service.card(),recovered:claims.size});
  process.on('message',async m=>{
    try{
      let value;
      switch(m.op){
        case 'connect':{
          const sock=tls.connect({host:'127.0.0.1',port:m.port,minVersion:'TLSv1.3',rejectUnauthorized:false});
          await once(sock,'secureConnect');assert.equal(fingerprintOf(sock.getPeerCertificate().raw),m.fingerprint);
          service.attach(sock,'lan',sock.exportKeyingMaterial(32,'CRAFTCODE LINK LAN').toString('hex'),m.peer,m.device);break;
        }
        case 'request':value=service.requests.has(m.peer);break;
        case 'answer':service.answer(m.peer,true);break;
        case 'linked':value=service.linksTo(m.peer).some(l=>l.fileWindows===true&&l.fileResume===true);break;
        case 'history':value=chatCommand(service,{op:'chat-history',id:m.peer});break;
        case 'claim':value=claim(m.peer,m.id);break;
        case 'transfers':value=transferStatus(service,{op:'transfer-status',profileId:service.me.id,profileDevice:service.me.device});break;
        case 'download':armed=!!m.crash;value=await action(m.peer,'download',{messageId:m.id});break;
        case 'reveal':value=await action(m.peer,'reveal',{messageId:m.id});break;
        case 'close':await service.stop();send({reply:m.seq,value});process.disconnect();return;
        default:throw Error('Unknown fixture command');
      }
      send({reply:m.seq,value});
    }catch(error){send({reply:m.seq,error:error.message});}
  });
}
main().catch(error=>{send({event:'error',error:error.message});process.exitCode=1;process.disconnect?.();});
