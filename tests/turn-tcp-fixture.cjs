'use strict';
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomBytes}=require('node:crypto');
const path=require('node:path');

module.exports=async()=>{
  const binary=process.env.LINK_QA_TURN_BINARY;
  if(!binary || !path.isAbsolute(binary))throw Error('Set LINK_QA_TURN_BINARY to the compiled tests/fixtures/turn executable.');
  const username='local-qa',credential=randomBytes(24).toString('hex');
  const child=spawn(binary,[],{windowsHide:true,stdio:['pipe','pipe','pipe'],
    env:{...process.env,LINK_QA_TURN_USER:username,LINK_QA_TURN_PASSWORD:credential}});
  let stdout='',stderr='';child.stderr.on('data',b=>{stderr+=b;});
  const port=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill();reject(Error('TURN fixture startup timed out'));},10000);
    child.once('error',e=>{clearTimeout(timer);reject(e);});
    child.once('exit',()=>{clearTimeout(timer);reject(Error('TURN fixture exited: '+stderr.slice(0,500)));});
    child.stdout.on('data',b=>{stdout+=b;const line=stdout.split('\n').find(s=>s.startsWith('{'));
      if(!line)return;try{const p=JSON.parse(line).port;if(p){clearTimeout(timer);resolve(p);}}catch{}
    });
  });
  return {servers:[{urls:`turn:127.0.0.1:${port}?transport=tcp`,username,credential}],async close(){
    if(child.exitCode!==null)return;
    const exit=once(child,'exit');child.stdin.end();
    const timer=setTimeout(()=>child.kill(),3000);await exit;clearTimeout(timer);
  }};
};
