'use strict';
const {spawn}=require('node:child_process'),{randomBytes}=require('node:crypto'),path=require('node:path'),fs=require('node:fs');
const MAX_PACKET=2051,MAX_QUEUE=64*1024;
const validPacket=b=>Buffer.isBuffer(b)&&b.length>=4&&b.length<=MAX_PACKET&&b[0]===1&&b[1]<4&&b[2]<4;
function helperPath(){return path.resolve(__dirname,'../../bin/link-peer-turn.exe');}
function available(binaryPath=helperPath()){try{return fs.statSync(binaryPath).isFile();}catch{return false;}}
async function createPeerTurn({role,send,onClose=()=>{},binaryPath=helperPath(),signal}){
 if(signal?.aborted)throw Error('Local media relay cancelled');
 if(!['host','guest'].includes(role)||typeof send!=='function'||!path.isAbsolute(binaryPath)||!available(binaryPath))throw Error('Local media relay unavailable');
 const username=randomBytes(16).toString('hex'),credential=randomBytes(32).toString('hex');
 const child=spawn(binaryPath,[],{windowsHide:true,stdio:['pipe','pipe','ignore']});
 let closed=false,ready=false,buffer=Buffer.alloc(0),resolveReady,rejectReady;
 const counts={sent:0,received:0,dropped:0};
 const startup=new Promise((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
 // Failed spawn emits error/close without necessarily emitting exit.
 const exited=new Promise(resolve=>child.once('close',resolve));
 const deadline=setTimeout(()=>{rejectReady(Error('Local media relay startup timed out'));void close();},8000);deadline.unref();
 const abort=()=>{void close();};signal?.addEventListener('abort',abort,{once:true});
 function finish(){if(closed)return;closed=true;clearTimeout(deadline);signal?.removeEventListener('abort',abort);buffer=Buffer.alloc(0);rejectReady(Error('Local media relay closed'));try{onClose();}catch{}}
 child.once('error',()=>{finish();});child.once('exit',finish);child.stdin.on('error',()=>{void close();});child.stdout.on('error',()=>{void close();});
 function write(bytes){
  if(closed||child.stdin.destroyed||child.stdin.writableLength+bytes.length+4>MAX_QUEUE)return false;
  const frame=Buffer.allocUnsafe(bytes.length+4);frame.writeUInt32BE(bytes.length);bytes.copy(frame,4);child.stdin.write(frame);return true;
 }
 async function close(){
  if(!closed){finish();child.stdin.end();}
  if(child.exitCode===null){const kill=setTimeout(()=>child.kill(),1500);kill.unref();await exited;clearTimeout(kill);}
 }
 child.stdout.on('data',chunk=>{
  if(closed)return;
  if(buffer.length+chunk.length>128*1024){void close();return;}
  buffer=buffer.length?Buffer.concat([buffer,chunk]):chunk;
  while(buffer.length>=4){
   const n=buffer.readUInt32BE();if(n<1||n>MAX_PACKET){void close();return;}if(buffer.length<n+4)return;
   const frame=buffer.subarray(4,n+4);buffer=buffer.subarray(n+4);
   if(!ready){
    try{if(frame[0]!==0)throw Error();const m=JSON.parse(frame.subarray(1));if(m.v!==1||!Number.isInteger(m.port)||m.port<1||m.port>65535)throw Error();
     ready=true;clearTimeout(deadline);resolveReady([{urls:`turn:127.0.0.1:${m.port}?transport=tcp`,username,credential}]);
    }catch{void close();}continue;
   }
   if(!validPacket(frame)){void close();return;}
   try{if(send(Buffer.from(frame))===false)counts.dropped++;else counts.sent++;}catch{counts.dropped++;}
  }
 });
 write(Buffer.from(JSON.stringify({role,username,password:credential})));
 let iceServers;try{iceServers=await startup;if(closed)throw Error('Local media relay cancelled');}catch(error){await close();throw error;}
 return {iceServers,receive(bytes){if(!ready||!validPacket(bytes)||!write(bytes)){counts.dropped++;return false;}counts.received++;return true;},close,stats:()=>({...counts,closed})};
}
module.exports={createPeerTurn,available,MAX_PACKET,validPacket};
