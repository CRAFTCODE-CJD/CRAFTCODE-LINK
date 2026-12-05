'use strict';
const {tr}=require('../native-language.cjs');
const crypto=require('node:crypto'),os=require('node:os'),tls=require('node:tls'),udp=require('node:dgram');
const {createRoomCertificate,fingerprintOf}=require('../core/certificate.cjs');
const {validCard,publicCard,sign,verify}=require('./identity.cjs');
const {readSeeds}=require('./discovery-seeds.cjs');
const PORT=45864,GROUP='239.255.42.97';
// Includes finding the peer, exchanging keys and HyperDHT's ~35s NAT probe.
const DHT_DIAL_TIMEOUT=60000;
// Merge bursts from adapter enumeration and NAT updates, without letting a
// soft notification delay a confirmed binding replacement or a wakeup.
const ROUTE_SETTLE_MS=1000,ROUTE_COOLDOWN_MS=12000;
// Store a small, short-lived diagnosis, never raw errors, peer addresses or keys in UI reports.
const DIAL_ISSUE_AGE=120000;
const dialReason=code=>code==='HOLEPUNCH_DOUBLE_RANDOMIZED_NATS'?'double-nat':
  ['CANNOT_HOLEPUNCH','HOLEPUNCH_ABORTED','REMOTE_NOT_HOLEPUNCHABLE','REMOTE_NOT_HOLEPUNCHING'].includes(code)?'nat':
  ['HOLEPUNCH_PROBE_TIMEOUT','LINK_CONNECT_TIMEOUT','ETIMEDOUT'].includes(code)?'timeout':
  code==='PEER_NOT_FOUND'?'not-found':'unavailable';
const topic=id=>crypto.createHash('sha256').update('CRAFTCODE LINK friends v1:'+id).digest();
function interfaces(){
  let addresses;try{addresses=os.networkInterfaces();}catch{return [];}
  return Object.entries(addresses).flatMap(([name,entries])=>entries.filter(e=>e.family==='IPv4'&&!e.internal && !e.address.startsWith('169.254.')).map(e=>({name,address:e.address,netmask:e.netmask})));
}
function routeBindings(nics){
  try{
    // Keep virtual and user-selected LAN interfaces eligible. We cannot infer
    // the actual internet route from an adapter's name, subnet or netmask.
    // These identities stay in memory and are never exported to diagnostics.
    return new Set(nics().map(n=>JSON.stringify([n.name,n.address,n.netmask])));
  }catch{return new Set();}
}
const ipNum=s=>s.split('.').reduce((n,x)=>(n<<8)|Number(x),0)>>>0;
function localTo(ip,nic){return (ipNum(ip)&ipNum(nic.netmask))===(ipNum(nic.address)&ipNum(nic.netmask));}
class Networks {
  constructor({profile,canDiscover=()=>true,hasDhtLinks=()=>false,rememberNodes,routeChanged,attach,seen,issue,changed,dhtFactory,nics=interfaces}){
    Object.assign(this,{profile,canDiscover,hasDhtLinks,rememberNodes,routeChanged,attach,seen,issue,changed,nics,dhtFactory});this.lookups=new Map();this.dialing=new Map();this.dialIssues=new Map();this.epoch=0;
  }
  // One publication attempt per generation. Disabling discovery invalidates old callbacks.
  startDht(force=false){
    if(!this.canDiscover()||!this.profile()?.dht||this.profile().privacy?.status==='invisible')return;
    if(this.retiringListener)return this.retiringListener;
    if(this.dhtAttempt || (!force&&Date.now()<(this.dhtDue||0)))return this.dhtAttempt;
    const epoch=this.dhtEpoch||0;
    const attempt=this.publishDht(epoch);
    this.dhtAttempt=attempt;
    attempt.finally(()=>{if(this.dhtAttempt===attempt)this.dhtAttempt=null;});
    return attempt;
  }
  async publishDht(epoch){
    let node=this.dht, listening=Boolean(node&&this.dhtListening), timer;
    const current=()=>(this.dhtEpoch||0)===epoch;
    if(!listening||this.discovery==='retry'){this.discovery='connecting';this.changed?.();}
    try{
      const DHT=require('hyperdht');
      if(!listening){
        const options={ephemeral:true,nodes:readSeeds(this.profile().discoverySeeds)?.nodes||[]};
        node=this.dht=this.dhtFactory?this.dhtFactory(options):new DHT(options);
        // HyperDHT refreshes its own routing table. An unrelated adapter can
        // appear while the existing route remains usable. Keep slow pending
        // handshakes until there is stronger evidence that their path changed.
        let bindings=routeBindings(this.nics);
        const changedRoute=reason=>{
          if(!this.routeChangeLive(node))return false;
          const next=routeBindings(this.nics);
          const replaced=bindings.size>0&&next.size>0&&![...next].some(key=>bindings.has(key));
          // An empty enumeration can be transient. Retain the last known
          // bindings so a following actual replacement is still recognized.
          if(next.size)bindings=next;
          this.queueRouteChange(node,{soft:reason!=='wakeup'&&!replaced,reason});
          return true;
        };
        this.observeRoute=changedRoute;
        node.on?.('network-change',()=>changedRoute('interface'));
        node.on?.('wakeup',()=>changedRoute('wakeup'));
        // A tunnel can change the observed public IP without adding an interface.
        // Port variation alone is normal on some NATs. Keep this address in memory.
        let publicHost=node.host;
        node.on?.('nat-update',host=>{
          if(!host)return;
          if(publicHost&&host!==publicHost)changedRoute('nat');
          publicHost=host;
        });
        this.server=node.createServer({shareLocalAddress:false},s=>{
          if(this.dht!==node){s.on('error',()=>{});s.destroy();return;}this.noise(s);
        });
      }
      const deadline=new Promise((_,reject)=>{this.cancelPublication=()=>reject(Error('discovery stopped'));timer=setTimeout(()=>reject(Error('discovery timeout')),35000);timer.unref();});
      if(!listening){
        const keys=DHT.keyPair(Buffer.from(this.profile().device,'hex'));
        await Promise.race([this.server.listen(keys),deadline]);
        if(!current())return;
        listening=this.dhtListening=true;
      }
      await Promise.race([this.announce(),deadline]);
      if(!current())return;
      this.discovery='ready';this.dhtFailures=0;this.dhtDue=Date.now()+180000;
    }catch{
      if(!current())return;
      this.query?.destroy();this.query=null;
      const failures=Math.min(5,(this.dhtFailures||0)+1);
      // A bound listener may have lost its route. Keep live calls/files, but
      // bootstrap a fresh node after repeated publication failures on an idle one.
      // Publication and a pending handshake are separate. A few failed
      // announcements alone need not kill a slow dial; bounded repeated
      // failures still retire an idle/broken node even under pending traffic.
      const pending=this.lookups.size||this.dialing.size;
      if(!listening||(failures>=2&&!this.hasDhtLinks()&&(!pending||failures>=5))){
        this.clearRouteChanges();
        this.observeRoute=null;
        this.cancelLookups();this.cancelDials();
        this.dht=null;this.server=null;this.dhtListening=false;
        if(node)await node.destroy({force:true}).catch(()=>{});
      }
      if(!current())return;
      this.discovery='retry';
      this.dhtFailures=failures;
      this.dhtDue=Date.now()+Math.min(60000,5000*2**(this.dhtFailures-1));
    }finally{clearTimeout(timer);if(current()){this.cancelPublication=null;this.changed?.();}}
  }
  queueRouteChange(node,event){
    // All callers belong to the current node. Retain hard severity and its
    // reason when later soft notifications arrive during the debounce.
    if(!this.pendingRoute||this.pendingRoute.soft)this.pendingRoute=event;
    this.scheduleRouteChange(node);
  }
  notifyResume(){
    // The operating system can resume with identical NIC bindings. Use the
    // same coalesced hard notification as HyperDHT's own wakeup event.
    const node=this.dht;
    if(!this.routeChangeLive(node))return false;
    this.queueRouteChange(node,{soft:false,reason:'wakeup'});
    return true;
  }
  notifyRouteHint(reason){
    // The Windows route observer can see a VPN route change even if the
    // library's interface list and public address are unchanged. Reuse its
    // normal generation, binding and debounce checks, never change the OS.
    return ['interface','route-table'].includes(reason)&&this.observeRoute?.(reason)===true;
  }
  routeChangeLive(node){return this.dht===node&&this.dhtListening&&this.canDiscover()&&this.profile()?.dht;}
  scheduleRouteChange(node){
    if(!this.routeChangeLive(node)||!this.pendingRoute||this.routeTimer)return;
    if(this.routeCooldown&&(this.cooldownHard||this.pendingRoute.soft))return;
    const timer=setTimeout(()=>{
      if(this.routeTimer!==timer)return;
      this.routeTimer=null;
      if(!this.routeChangeLive(node))return this.clearRouteChanges();
      const change=this.pendingRoute;this.pendingRoute=null;
      if(!change)return;
      this.coolRouteChanges(node,!change.soft);
      this.routeChanged?.(change);
    },ROUTE_SETTLE_MS);
    this.routeTimer=timer;timer.unref();
  }
  coolRouteChanges(node,hard){
    clearTimeout(this.routeCooldown);this.cooldownHard=hard;
    const timer=setTimeout(()=>{
      if(this.routeCooldown!==timer)return;
      this.routeCooldown=null;this.cooldownHard=false;
      if(!this.routeChangeLive(node))return this.clearRouteChanges();
      this.scheduleRouteChange(node);
    },ROUTE_COOLDOWN_MS);
    this.routeCooldown=timer;timer.unref();
  }
  manualRouteRefresh(){
    // The user's explicit retry already covers events waiting in the debounce.
    // Do not cancel the fresh attempts again one second later.
    this.clearRouteChanges();
    if(this.routeChangeLive(this.dht))this.coolRouteChanges(this.dht,true);
  }
  clearRouteChanges(){
    clearTimeout(this.routeTimer);clearTimeout(this.routeCooldown);
    this.routeTimer=null;this.routeCooldown=null;this.pendingRoute=null;this.cooldownHard=false;
  }
  noise(s,expected,node=this.dht){
    s.on('error',()=>{});
    const accept=()=>{
      if(node!==this.dht)return s.destroy();
      const device=s.remotePublicKey.toString('hex');
      if(this.dialIssues.delete(device))this.changed?.();
      this.attach(s,'dht',Buffer.from(s.handshakeHash).toString('hex'),expected,device);
    };
    if(s.handshakeHash)accept();else s.once('open',accept);
  }
  async announce(){
    const node=this.dht;if(!node||!this.server?.listening)return;
    const p=this.profile(),keys=require('hyperdht').keyPair(Buffer.from(p.device,'hex'));
    const q=node.announce(topic(publicCard(p).id),keys,this.server.relayAddresses);
    this.query=q;
    try{
      await q.finished();
      const replies=q.closestNodes;
      if(!replies.length)throw Error('no discovery nodes replied');
      if(this.dht===node&&this.query===q&&this.canDiscover()&&this.profile()?.device===p.device)
        this.rememberNodes?.(replies);
    }
    finally{if(this.query===q)this.query=null;}
  }
  async lookup(id,found){
    const node=this.dht;
    if(!node)return;
    const query=node.lookup(topic(id));
    const cancel=()=>{
      if(this.lookups.get(id)!==cancel)return;
      this.lookups.delete(id);clearTimeout(timer);query.destroy();
    };
    const timer=setTimeout(cancel,35000);timer.unref();this.lookups.set(id,cancel);
    try{
      for await(const result of query){
        if(this.dht!==node||this.lookups.get(id)!==cancel)break;
        for(const item of (result.peers||[]).slice(0,12))found(item.publicKey.toString('hex'));
      }
    }finally{clearTimeout(timer);if(this.lookups.get(id)===cancel)this.lookups.delete(id);}
  }
  cancelLookups(){
    for(const cancel of this.lookups.values())cancel();
  }
  recordDialIssue(device,id,code){
    this.dialIssues.delete(device);
    if(this.dialIssues.size>=128)this.dialIssues.delete(this.dialIssues.keys().next().value);
    this.dialIssues.set(device,{id,reason:dialReason(code),time:performance.now()});
    this.changed?.();
  }
  connectionIssue(id){
    let result;
    for(const [key,issue] of this.dialIssues){
      if(performance.now()-issue.time>DIAL_ISSUE_AGE){this.dialIssues.delete(key);continue;}
      if(issue.id===id && (!result||issue.reason==='double-nat'||result.reason!=='double-nat'&&issue.time>result.time))result=issue;
    }
    return result?.reason||null;
  }
  dialDht(device,id){
    if(!this.dht||this.dialing.has(device)||this.dialing.size>=12)return;
    const keys=require('hyperdht').keyPair(Buffer.from(this.profile().device,'hex'));
    const node=this.dht;
    // HyperDHT's client option differs from the listener's shareLocalAddress.
    const s=node.connect(Buffer.from(device,'hex'),{keyPair:keys,localConnection:false});
    this.dialing.set(device,s);
    s.on('error',error=>{
      if(this.dht===node&&this.dialing.get(device)===s)this.recordDialIssue(device,id,error.code);
    });
    const timeout=setTimeout(()=>{
      if(this.dht===node&&this.dialing.get(device)===s)this.recordDialIssue(device,id,'LINK_CONNECT_TIMEOUT');
      if(this.dialing.get(device)===s)this.dialing.delete(device);
      s.destroy();
    },DHT_DIAL_TIMEOUT);timeout.unref();
    const done=()=>{
      clearTimeout(timeout);
      if(this.dialing.get(device)===s)this.dialing.delete(device);
      s.off('close',done);s.off('open',done);
    };
    s.once('open',done);s.once('close',done);this.noise(s,id,node);
  }
  cancelDials(){
    const sockets=[...this.dialing.values()];
    this.dialing.clear();
    for(const socket of sockets)socket.destroy();
  }
  stopDht(retain=[]){
    const old=this.dht,server=this.server;
    this.clearRouteChanges();
    this.observeRoute=null;
    this.dialIssues.clear();
    this.cancelLookups();this.cancelDials();
    this.dhtEpoch=(this.dhtEpoch||0)+1;this.dhtAttempt=null;this.dhtDue=0;this.dhtFailures=0;this.dhtListening=false;
    this.cancelPublication?.();this.cancelPublication=null;this.query?.destroy();this.query=null;this.dht=null;this.server=null;this.discovery='off';
    if(!old)return;
    if(!retain.length)return old.destroy({force:true}).catch(()=>{});
    // Closing the listening identity leaves established Noise streams alive.
    // The old node belongs only to these streams until their last socket closes.
    const profile=this.profile(),keys=require('hyperdht').keyPair(Buffer.from(profile.device,'hex'));
    const retired=Promise.allSettled([old.unannounce?.(topic(publicCard(profile).id),keys),server?.close?.()]);
    this.retiringListener=retired;
    // A new listener using the same keys must not race these unannouncements.
    retired.then(()=>{if(this.retiringListener===retired)this.retiringListener=null;});
    const sockets=new Set(retain);
    for(const socket of sockets)socket.once('close',()=>{
      sockets.delete(socket);
      if(!sockets.size)old.destroy({force:true}).catch(()=>{});
    });
  }
  async startLan(name){
    this.stopLan();const epoch=this.epoch;if(!name||!this.canDiscover())return;
    const current=()=>epoch===this.epoch&&this.canDiscover();
    const nic=this.nics().find(i=>i.name===name);if(!nic)throw Error(tr('Выбранная сеть сейчас недоступна.'));
    const cert=await createRoomCertificate();if(!current())return;
    const {signal}=this.lanController=new AbortController();
    const server=this.lanServer=tls.createServer({key:cert.key,cert:cert.cert,minVersion:'TLSv1.3',handshakeTimeout:5000},s=>{
      s.on('error',()=>{});
      if(!current()||!localTo(s.remoteAddress,nic))return s.destroy();
      this.attach(s,'lan',s.exportKeyingMaterial(32,'CRAFTCODE LINK LAN').toString('hex'));
    });
    server.maxConnections=48;
    const bind=(obj,fn)=>new Promise((resolve,reject)=>{
      const cleanup=()=>{obj.off('error',failed);signal.removeEventListener('abort',done);};
      const failed=error=>{cleanup();reject(error);};
      const done=()=>{cleanup();resolve();};
      obj.once('error',failed);signal.addEventListener('abort',done,{once:true});fn(done);
    });
    try{
      await bind(server,cb=>server.listen({port:0,host:nic.address,signal},cb));if(!current())return;
      const listen=this.listen=udp.createSocket({type:'udp4',reuseAddr:true,signal}),send=this.sender=udp.createSocket({type:'udp4',signal});
      await bind(listen,cb=>listen.bind(PORT,'0.0.0.0',cb));if(!current())return;
      await bind(send,cb=>send.bind(0,nic.address,cb));if(!current())return;
      listen.addMembership(GROUP,nic.address);send.setMulticastInterface(nic.address);send.setMulticastTTL(1);send.setBroadcast(true);
      this.nic=nic;
      let window=0,count=0;
      listen.on('message',(raw,r)=>{
        if(!current() || raw.length!==21 || !raw.subarray(0,5).equals(Buffer.from('CCLQ1')) || !localTo(r.address,nic))return;
        if(Date.now()-window>2000){window=Date.now();count=0;}if(++count>32)return;
        const nonce=raw.subarray(5).toString('hex'),p=this.profile(),card=publicCard(p),port=server.address()?.port;
        if(!port)return;
        const proof=sign(p.device,['lan-v1',nonce,port,cert.fingerprint,card.name]);
        send.send(Buffer.from(JSON.stringify({v:1,nonce,card,port,pin:cert.fingerprint,proof})),r.port,r.address,()=>{});
      });
      send.on('message',(raw,r)=>{
        if(!current() || raw.length>1250 || !localTo(r.address,nic) || Date.now()>this.scanUntil || ++this.responses>160)return;
        try{
          const d=JSON.parse(raw);if(d.v!==1||d.nonce!==this.nonce||!Number.isInteger(d.port)||d.port<1||d.port>65535||!/^[a-f0-9]{64}$/.test(d.pin)||!validCard(d.card)||
            !verify(d.card.device,['lan-v1',d.nonce,d.port,d.pin,d.card.name],d.proof))return;
          this.seen(d.card,{host:r.address,port:d.port,pin:d.pin});
        }catch{}
      });
      for(const sock of [server,listen,send])sock.on('error',()=>{
        if(!current())return;
        this.stopLan();this.issue(tr('Локальная сеть стала недоступна.'));
      });
      this.refresh();
    }catch(e){if(epoch!==this.epoch)return;this.stopLan();throw e;}
  }
  refresh(){
    if(!this.canDiscover()||!this.sender||!this.nic)return;
    const epoch=this.epoch,sender=this.sender;
    this.nonce=crypto.randomBytes(16).toString('hex');this.scanUntil=Date.now()+5000;this.responses=0;
    const n=this.nic,b=(ipNum(n.address)|~ipNum(n.netmask))>>>0;
    const addr=[24,16,8,0].map(i=>(b>>>i)&255).join('.');
    const q=Buffer.concat([Buffer.from('CCLQ1'),Buffer.from(this.nonce,'hex')]);
    const targets=new Set([GROUP,addr]);
    let failures=0;
    const sent=error=>{
      if(error&&++failures===targets.size&&this.epoch===epoch){
        this.stopLan();this.issue(tr('Локальная сеть стала недоступна.'));
      }
    };
    for(const to of targets){
      try{sender.send(q,PORT,to,sent);}catch(error){sent(error);}
    }
  }
  dialLan(route,id){
    if(!this.canDiscover()||!this.nic||!localTo(route.host,this.nic))return;
    const epoch=this.epoch;
    const s=tls.connect({host:route.host,port:route.port,localAddress:this.nic.address,minVersion:'TLSv1.3',rejectUnauthorized:false});
    const t=setTimeout(()=>s.destroy(),5000);s.on('error',()=>{});s.once('close',()=>clearTimeout(t));
    s.once('secureConnect',()=>{
      clearTimeout(t);if(this.epoch!==epoch||fingerprintOf(s.getPeerCertificate(true).raw)!==route.pin)return s.destroy();
      this.attach(s,'lan',s.exportKeyingMaterial(32,'CRAFTCODE LINK LAN').toString('hex'),id);
    });
  }
  stopLan(){
    ++this.epoch;this.nic=null;
    this.lanController?.abort();this.lanController=null;
    for(const key of ['listen','sender','lanServer']){try{this[key]?.close();}catch{}this[key]=null;}
  }
  stop(){this.stopLan();return this.stopDht();}
}
module.exports={Networks,interfaces};
