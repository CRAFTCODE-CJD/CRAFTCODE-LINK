'use strict';
// A pair of real PlaySessions linked to the local browser test. The only
// sink is a marker in the test canvas. No native device or keyboard access.
const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const {PlaySession}=require('../src/play/session.cjs');

module.exports=async function testSession(page){
  let closed=false,held=false,requested=0,timer,failure,grant;
  let round=0,interrupt,opens=0,releases=0,changes=0;
  const call=(fn,value)=>{
    if(closed||failure)return false;
    page.evaluate(fn,value).then(ok=>{if(!closed&&!ok)failure=Error('test lane closed');},error=>{failure=error;});
    return true;
  };
  const make=host=>{
    const route={room:{},wire:{},link:{},role:host?'host':'guest'};
    return new PlaySession({route:()=>route,changed(){},
      send:(peer,channel,data,fast)=>{
        if(interrupt&&host&&fast&&JSON.parse(data).op==='beat'){
          interrupt();interrupt=null;
        }
        return call(packet=>window.emitPlay(packet),{host,peer,channel,data,fast});
      },
      open:({slot})=>{
        assert(host&&slot===2);opens++;
        return {write:([buttons])=>{
          const down=!!(buttons&16);
          if(down===held)return true;
          held=down;changes++;
          return call(value=>window.receivePlay(value),down?'down':'up');
        },close(){held=false;releases++;}};
      }});
  };
  const h=make(true),g=make(false);
  let hostPeer,guestPeer;
  await page.exposeFunction('acceptPacket',(host,{peer,channel,data,fast})=>{
    if(!closed)(host?h:g).receive(peer,channel,data,fast);
  });
  const sample=()=>g.sample(guestPeer,grant,[requested,0,0],round);
  await page.exposeFunction('testPress',()=>{
    if(closed||failure||requested||g.peers.get(guestPeer)?.grant?.phase!=='active')return false;
    requested=16;sample();
    setTimeout(()=>{if(!closed){requested=0;sample();}},4);
    return true;
  });
  const spin=async f=>{
    for(let i=0;i<200;i++){
      if(failure)throw failure;
      if(f())return;
      await wait(10);
    }
    throw Error('test session did not start');
  };
  return {
    async start(){
      const {peer,other,bindings}=await page.evaluate(()=>window.playBinding);
      hostPeer=other;guestPeer=peer;
      assert(h.bind(other,bindings.b)&&g.bind(peer,bindings.c));h.select({window:1});
      assert(g.discover(peer,bindings.c));
      await spin(()=>!!g.peers.get(peer)?.ticket);
      assert(h.offer(other,bindings.b,'actions',2));
      grant=h.peers.get(other).grant.id;
      await spin(()=>g.peers.get(peer)?.grant?.retain&&h.peers.get(other)?.grant?.realtime);
      assert(g.accept(peer,grant));
      await spin(()=>g.peers.get(peer)?.grant?.realtime);
      timer=setInterval(()=>{h.poll();g.poll();sample();},20);
    },
    async interruptResume(nat){
      this.verify();
      const host=()=>h.peers.get(hostPeer)?.grant;
      const guest=()=>g.peers.get(guestPeer)?.grant;
      const both=(phase,cause)=>[host(),guest()].every(s=>s?.id===grant&&s.slot===2&&s.phase===phase&&(!cause||s.cause===cause));
      const first=changes,prior=nat.stats().dropped;
      assert(g.away(guestPeer,grant));
      await spin(()=>both('paused','guest'));
      assert(!host().device&&opens===releases);
      let cutAt;
      // Only the local UDP fixture is interrupted. Stop at the first new
      // host beat, after the guest's "ready" has made the round trip.
      interrupt=()=>{cutAt=performance.now();nat.shape({offline:true});};
      try{
        assert(g.back(guestPeer,grant,guest().round));
        await spin(()=>cutAt!==undefined);
        await wait(480);
        assert(!host().device&&!held&&opens===releases);
        assert.equal(guest()?.phase,'paused');
      }finally{interrupt=null;nat.shape(null);}
      const duration=performance.now()-cutAt,drops=nat.stats().dropped-prior;
      assert(drops>0);
      await spin(()=>both('paused','network'));
      assert(!host().device&&opens===releases);
      round=guest().round;
      assert(round===host().round&&round===2);
      assert(g.back(guestPeer,grant,round));
      await spin(()=>both('active')&&guest().realtime);
      assert.equal(changes,first);
      assert(opens===3&&releases===2);
      this.verify();
      return {outageMs:Math.round(duration),drops,round,opens,releases};
    },
    verify(){
      if(failure)throw failure;
      assert(!held&&!requested);
      for(const [client,key] of [[h,hostPeer],[g,guestPeer]]){
        const seat=client.peers.get(key).grant;
        assert(seat?.id===grant&&seat.phase==='active'&&(seat.round||0)===round&&seat.realtime,'unexpected pause or recovery');
      }
    },
    close(){
      if(!closed){
        closed=true;clearInterval(timer);
        try{g.close();}finally{h.close();}
      }
      return {opens,releases,held,peers:h.peers.size+g.peers.size};
    }
  };
};
