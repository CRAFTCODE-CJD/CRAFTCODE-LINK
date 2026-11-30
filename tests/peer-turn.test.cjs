'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs'),os=require('node:os'),net=require('node:net');
const {createPeerTurn,available,validPacket,MAX_PACKET}=require('../src/media/peer-turn.cjs');
test('paired media frame schema accepts only bounded allocation slots and opaque payload',()=>{
 assert(validPacket(Buffer.from([1,0,3,1])));assert(!validPacket(new Uint8Array([1,0,0,1])));
 for(const b of [Buffer.alloc(0),Buffer.from([1,0,0]),Buffer.from([1,4,0,1]),Buffer.from([1,0,4,1]),Buffer.from([2,0,0,1]),Buffer.alloc(MAX_PACKET+1)])assert(!validPacket(b));
});
test('unavailable helper and pre-cancelled start never create a relay',async()=>{
 const signal=AbortSignal.abort();assert.equal(available(path.join(os.tmpdir(),'absent-link-peer-turn-'+Date.now()+'.exe')),false);
 await assert.rejects(createPeerTurn({role:'host',send:()=>true,signal}),/cancelled/);
 await assert.rejects(createPeerTurn({role:'unknown',send:()=>true}),/unavailable/);
});
test('failed native spawn and abort during startup settle instead of leaking a child',{timeout:5000},async t=>{
 const folder=fs.mkdtempSync(path.join(os.tmpdir(),'link-turn-lifecycle-')),bad=path.join(folder,'broken.exe');fs.writeFileSync(bad,'not an executable');
 t.after(()=>{assert(path.resolve(folder).startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(folder).startsWith('link-turn-lifecycle-'));fs.rmSync(folder,{recursive:true,force:true});});
 await assert.rejects(createPeerTurn({role:'host',send:()=>true,binaryPath:bad}));
 const controller=new AbortController(),pending=createPeerTurn({role:'host',send:()=>true,binaryPath:process.execPath,signal:controller.signal});controller.abort();await assert.rejects(pending,/closed/);
});
test('native bridge exposes only loopback credentials and revocation closes its listener',{skip:!available(),timeout:8000},async()=>{
 const controller=new AbortController();let closed=0;
 const bridge=await createPeerTurn({role:'host',send:()=>true,signal:controller.signal,onClose:()=>closed++});
 const server=bridge.iceServers[0];assert.match(server.urls,/^turn:127\.0\.0\.1:\d+\?transport=tcp$/);assert.equal(server.username.length,32);assert.equal(server.credential.length,64);
 assert(!JSON.stringify(bridge.stats()).includes(server.credential));assert(!bridge.receive(Buffer.from([1,9,0,1])));
 controller.abort();await bridge.close();assert.equal(closed,1);assert(bridge.stats().closed);
 const port=Number(server.urls.match(/:(\d+)\?/)[1]);await new Promise((resolve,reject)=>{const socket=net.connect({host:'127.0.0.1',port});socket.once('error',()=>resolve());socket.once('connect',()=>{socket.destroy();reject(Error('listener survived revocation'));});});
});
