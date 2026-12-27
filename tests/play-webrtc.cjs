'use strict';
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||__dirname]}));
const {PlaySession}=require('../src/play/session.cjs');

async function run(){
 const browser=await chromium.launch({channel:process.env.LINK_QA_BROWSER||undefined,args:['--allow-loopback-in-peer-connection']});
 const peers=['host','one','two'],clients=new Map(),uis=new Map(),actions=[],errors=[],packets=[],stops=[];
 const signal=new Map(peers.map(name=>[name,{}]));
 let timer,impairment;
 // Hold the first two ordered transitions as if queued for retransmission,
 // and lose both initial fast copies. Later fast repairs travel normally.
 const delayed=new Set();
 try{
  const pages=await Promise.all(peers.map(()=>browser.newPage()));
  const pageFor=id=>pages[peers.indexOf(id)];
  const module=await fs.readFile(path.join(__dirname,'../src/renderer/play-wire.mjs'),'utf8');
  for(const name of peers){
    const page=pageFor(name),host=name==='host';
    page.on('pageerror',e=>errors.push(e.message));
    const links=new Map(peers.map(n=>[n,{room:signal.get(name),link:{card:{id:n,device:n}},wire:{},role:host?'host':'guest'}]));
    const client=new PlaySession({route:peer=>links.get(peer),changed:s=>uis.set(name,s),
      send:(peer,channel,data,fast)=>{
        const {op,edge}=JSON.parse(data);
        packets.push({name,peer,fast,op});
        const deliver=()=>page.evaluate(packet=>wires.get(packet.peer)?.send(packet),{peer,channel,data,fast}).catch(e=>errors.push(e.message));
        if(name===impairment?.name){
          if(op==='realtime'&&impairment.legacy)return true;
          if(op==='quick'&&!impairment.lost.has(edge)){
            impairment.lost.add(edge);return true;
          }
          if(op==='edge'){
            const test=impairment;
            const handle=setTimeout(()=>{
              delayed.delete(handle);test.released=true;void deliver();
            },180);
            delayed.add(handle);return true;
          }
        }
        void deliver();
        return true;
      },open:async ({slot})=>({write:state=>{actions.push({slot,state,at:performance.now(),released:impairment?.released});return true;},close:()=>stops.push(slot)})});
    clients.set(name,client);
    await page.route('http://127.0.0.1:31614/**',route=>route.fulfill(route.request().url().endsWith('wire.mjs')?
      {contentType:'text/javascript',body:module}:{contentType:'text/html',body:'<title>LINK QA</title>'}));
    await page.exposeFunction('playMessage',({op,peer,channel,data,fast})=>{
      if(op==='bind')return client.bind(peer,channel);
      if(op==='drop')return client.drop(peer,channel);
      return client.receive(peer,channel,data,fast);
    });
    await page.goto('http://127.0.0.1:31614/');
    await page.evaluate(async host=>{
      const {PlayWire}=await import('./wire.mjs');
      window.wires=new Map();
      window.connect=async(peer,offer)=>{
        const pc=new RTCPeerConnection({iceServers:[]});
        const wire=new PlayWire({host,peer,pc,current:()=>true,notify:event=>void playMessage(event)});
        wires.set(peer,wire);
        pc.onconnectionstatechange=pc.oniceconnectionstatechange=()=>wire.sync();
        pc.ondatachannel=event=>wire.attach(event.channel);
        if(host)wire.create();else await pc.setRemoteDescription(offer);
        await pc.setLocalDescription(await (host?pc.createOffer():pc.createAnswer()));
        if(pc.iceGatheringState!=='complete')await new Promise(r=>{pc.onicegatheringstatechange=()=>{if(pc.iceGatheringState==='complete')r();};});
        return pc.localDescription.toJSON();
      };
    },host);
  }
  async function wait(fn){
    const until=Date.now()+6000;
    while(!fn()){if(errors.length)throw Error(errors[0]);if(Date.now()>until)throw Error('Timed out: '+fn);await new Promise(r=>setTimeout(r,12));}
  }
  for(const name of peers.slice(1)){
    const offer=await pages[0].evaluate(peer=>connect(peer),name);
    const answer=await pageFor(name).evaluate(offer=>connect('host',offer),offer);
    await pages[0].evaluate(([peer,a])=>wires.get(peer).pc.setRemoteDescription(a),[name,answer]);
  }
  const host=clients.get('host');
  host.select({game:true});timer=setInterval(()=>{for(const c of clients.values())c.poll();},40);
  await wait(()=>host.peers.size===2&&clients.get('one').peers.size===1&&clients.get('two').peers.size===1);
  const grant=(name)=>uis.get(name)?.peers[0];
  for(const [name,slot] of [['one',2],['two',3]]){
    impairment={name,legacy:name==='one',lost:new Set(),released:false};
    assert(host.offer(name,host.peers.get(name).channel,'pointer',slot));
    await wait(()=>grant(name)?.phase==='offered');
    const id=grant(name).grant,guest=clients.get(name);
    assert(guest.accept('host',id));
    await wait(()=>guest.peers.get('host')?.grant?.tick>0);
    const start=performance.now();
    guest.sample('host',id,[1,320,480]);guest.sample('host',id,[0,320,480]);
    await wait(()=>actions.length===2);
    assert.equal(impairment.lost.size,2);
    assert.equal(actions[0].released,impairment.legacy);
    console.log('Initial fast copies dropped, ordered lane held 180 ms,',impairment.legacy?'legacy':'realtime',
      'first action in ms',Math.round(actions[0].at-start));
    await wait(()=>delayed.size===0);
    impairment=null;
    guest.sample('host',id,[0,400,480]);
    await wait(()=>actions.at(-1)?.state[1]===400);
    assert.equal(actions.at(-1).slot,slot);
    assert.equal(uis.get(name==='one'?'two':'one').peers[0].phase,'watch');
    host.stop(name,id);await wait(()=>grant(name).phase==='watch');
    guest.sample('host',id,[1,20,20]);
    assert.deepEqual(actions.splice(-3).map(a=>a.state[0]),[1,0,0]);
  }
  assert.deepEqual(errors,[]);assert.deepEqual(stops,[2,3]);assert.equal(actions.length,0);
  // A controller is a local key source. Each guest asks for a seat and
  // reviews the host's counteroffer, with no second simultaneous owner.
  for(const [name,slot] of [['one',2],['two',8]]){
    const guest=clients.get(name),other=name==='one'?'two':'one';
    const endpoint=host.peers.get(name),remote=guest.peers.get('host');
    assert(guest.discover('host',remote.channel));
    await wait(()=>endpoint.commands&&remote.commands);
    assert(guest.requestSeat('host',remote.channel,'pad',slot));
    await wait(()=>endpoint.request?.mode==='pad');
    assert(!host.offer(name,endpoint.channel,'pad',slot,endpoint.request.id));
    assert(host.offer(name,endpoint.channel,'actions',slot,endpoint.request.id));
    await wait(()=>grant(name)?.phase==='offered');
    assert(grant(name).keysForPad&&!grant(name).text);
    const id=grant(name).grant;
    assert(guest.accept('host',id));
    await wait(()=>grant(name).phase==='active');
    assert(!host.offer(other,host.peers.get(other).channel,'actions',1));
    assert(guest.away('host',id));
    await wait(()=>grant(name).cause==='guest');
    guest.sample('host',id,[4,0,0],grant(name).round);
    host.hostState(true,false);await wait(()=>grant(name).cause==='host');
    await new Promise(resolve=>setTimeout(resolve,500));
    assert.deepEqual(actions,[]);
    host.hostState(true,true);await wait(()=>grant(name).cause==='guest');
    assert(guest.back('host',id,grant(name).round));
    await wait(()=>grant(name).phase==='active');
    guest.sample('host',id,[4,0,0],grant(name).round);
    await wait(()=>actions.length===1);
    assert.equal(actions.pop().slot,slot);
    host.stopAll('emergency');await wait(()=>grant(name).phase==='watch');
  }
  assert.deepEqual(stops,[2,3,2,2,8,8]);
  assert.deepEqual(errors,[]);
  assert(packets.some(p=>p.fast&&p.name==='host'&&p.op==='beat'));
  assert(!packets.some(p=>p.fast&&p.name==='host'&&p.op!=='beat'));
  console.log('PASS three isolated pages, two real WebRTC peers, separate reliable and fast channels, bilateral consent, turn transfer, controller requests, keyboard counteroffers, pause, resume and revoke. In-memory input sink.');
 }finally{clearInterval(timer);for(const handle of delayed)clearTimeout(handle);await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
