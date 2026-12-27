'use strict';
const {documentChannel}=require('../src/assistance/channel.cjs');

// Each process mints its own synthetic handles. No user profile, credentials
// or transport identifiers are read from disk, command line or messages.
function profile(role,send,close){
  const context={kind:'window',role,authenticated:true,trusted:true,sharing:true,
    focused:true,peerFocused:true,sensitive:false,system:false};
  for(const name of ['session','owner','ownerDevice','peer','peerDevice','route'])context[name]=Symbol();
  const {route}=context;
  const listeners=new Set();
  const channel=documentChannel({role,route,readLocal:selection=>({...context,...selection}),
    onInvalidate:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);},
    send:(source,wire)=>source===route&&send(wire),close:source=>{if(source===route)close();}});
  return {context,route,channel,listeners,invalidate:()=>listeners.forEach(fn=>fn())};
}
module.exports={profile};

if(require.main===module||process.parentPort){
  // The driver and the document frames share a private test pipe. Only
  // 'wire' messages are passed to the channel, always on the local route.
  let remoteClosed=false;
  const port=process.parentPort;
  const send=data=>{
    if(!port)return process.connected&&process.send(data,error=>{if(error)end();});
    port.postMessage(data);
    return true;
  };
  const {channel,route,context,invalidate}=profile('helper',raw=>send(['wire',raw]),()=>{
    if(!remoteClosed)send(['close']);
  });
  function end(){remoteClosed=true;invalidate();}
  if(port)port.on('message',event=>receive(event.data));
  else{
    process.on('disconnect',end);
    process.on('message',receive);
  }
  function receive([op,...args]){
    if(op==='exit'&&port){end();process.exit(0);}
    if(op==='wire'){channel.receive(route,args[0]);return;}
    if(op==='close'){end();return;}
    let value;
    switch(op){
      case 'state': value=channel.state();break;
      case 'invitation': value=channel.invitation();break;
      case 'reply': value=channel.replyLocal(...args);break;
      case 'edit': value=channel.editLocal(...args);break;
      case 'stop': value=channel.stop();break;
      case 'block': context.trusted=false;invalidate();value=channel.state();break;
      case 'change-device': context.peerDevice=Symbol();value=channel.state();break;
      default: throw Error('Unknown local test action');
    }
    send(['result',value]);
  }
}
