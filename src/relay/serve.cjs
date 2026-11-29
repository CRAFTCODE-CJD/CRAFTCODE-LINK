'use strict';
const fs=require('node:fs'),http=require('node:http'),https=require('node:https');
const {createRelay}=require('./server.cjs');
const port=Number(process.env.LINK_RELAY_PORT||8443),host=process.env.LINK_RELAY_HOST||'127.0.0.1';
if(!Number.isInteger(port)||port<1||port>65535)throw Error('Invalid relay port');
const tls=process.env.LINK_RELAY_CERT&&process.env.LINK_RELAY_KEY?{
  cert:fs.readFileSync(process.env.LINK_RELAY_CERT),key:fs.readFileSync(process.env.LINK_RELAY_KEY),minVersion:'TLSv1.2'
}:null;
if(!tls&&process.env.LINK_RELAY_TRUST_PROXY!=='1')throw Error('Configure relay TLS or a trusted loopback TLS proxy');
const server=(tls?https:http).createServer(tls||{},(req,res)=>{
  if(req.method==='GET'&&req.url==='/healthz'){
    res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end('{"ok":true,"protocol":1}');
  }else{res.writeHead(404);res.end();}
});
server.headersTimeout=10000;server.requestTimeout=15000;server.maxHeadersCount=32;
if(process.env.TURN_SHARED_SECRET&&process.env.TURN_SHARED_SECRET_FILE)throw Error('Choose one TURN secret source');
const turnSecret=process.env.TURN_SHARED_SECRET_FILE?fs.readFileSync(process.env.TURN_SHARED_SECRET_FILE,'utf8').trim():process.env.TURN_SHARED_SECRET;
const relay=createRelay({server,audience:process.env.LINK_RELAY_AUDIENCE,trustedProxy:process.env.LINK_RELAY_TRUST_PROXY==='1',
  turn:{secret:turnSecret,urls:JSON.parse(process.env.TURN_URLS||'[]')},limits:JSON.parse(process.env.LINK_RELAY_LIMITS||'{}')});
server.listen(port,host,()=>console.log('LINK relay listening'));
let shuttingDown=false;
async function stop(){if(shuttingDown)return;shuttingDown=true;await relay.close();await new Promise(resolve=>server.close(resolve));}
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>stop().catch(()=>{process.exitCode=1;}));
server.on('error',()=>{console.error('LINK relay server error');stop().finally(()=>{process.exitCode=1;});});
