'use strict';
const assert=require('node:assert/strict');

// Production third-player UI and both direct WebRTC endpoints. The room
// roster and main-process authorization snapshots are synthetic.
module.exports=async function directReturn(page,participants){
  await page.bringToFront();
  await page.evaluate(async participants=>{
    const {RoomMedia}=await import('./peer.mjs');
    const {DirectPlayPairs}=await import('./play-direct.mjs');
    const q=window.directQA={samples:[],resumes:[],stops:[],painting:true};
    const pcs=[];
    window.RTCPeerConnection=class extends window.RTCPeerConnection{
      constructor(...args){super(...args);pcs.push(this);}
    };
    const original=RoomMedia.prototype.updatePeers;
    RoomMedia.prototype.updatePeers=function(peers){q.room=this;return original.call(this,peers);};
    const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
    canvas.width=640;canvas.height=360;
    const track=canvas.captureStream(30).getVideoTracks()[0];
    let tick=0;
    const timer=setInterval(()=>{
      if(!q.painting)return;
      ctx.fillStyle=++tick%2?'#4c8574':'#5290b8';ctx.fillRect(0,0,640,360);
    },35);
    const emit=roomFixture.emit,player='qa-guest-pair-03';
    const video=document.querySelector('#remoteVideo');
    const status=(peers,recovering=[])=>emit({type:'play-status',snapshot:{peers,recovering,
      game:peers.length?{phase:'joined',peer:q.leader}:{phase:'watch'},sharing:false}});
    const phase=value=>{q.seat.phase=value;status([{...q.seat}]);};
    q.roster=leader=>{
      const peers=structuredClone(participants);
      peers[0].sharing=true;
      if(leader)peers.push({id:leader,slot:2,name:'Player',sharing:true,micMuted:true});
      emit({type:'roster',peers});
    };
    q.confirm=()=>{
      const sources=q.room.peers.map(p=>({peerId:p.id,slot:p.slot,source:'screen'}));
      q.room.receiveVideoSources(q.room.endpoints.get(participants[0].id),{kind:'video-sources',sources});
    };
    const send=(op,signal)=>emit({...q.session,op,signal});
    q.open=leader=>{
      q.channel=null;q.leader=leader;
      q.session={type:'play-pair',id:q.session?.id||crypto.randomUUID(),run:crypto.randomUUID(),host:false,peer:leader};
      const session=q.session;
      q.host=new DirectPlayPairs({config:()=>({iceServers:[]}),command:raw=>{
        if(session!==q.session)return false;
        if(raw.op==='pairSignal')send('signal',raw.signal);
        return true;
      }});
      if(q.painting)q.host.source(track,{fps:30,bitrate:2500000});
      send('start');q.host.handle({...session,host:true,peer:player,op:'start'});
    };
    q.grant=()=>{
      const previous=q.seat?.grant;
      q.seat={peer:q.leader,gameRole:'guest',direct:true,grant:crypto.randomUUID(),channel:q.channel,
        mode:'actions',slot:3,retain:true,resumable:true,round:1,
        ...(previous?{resumedFrom:previous,cause:'network',recoveryMs:90000}:{offerMs:40000})};
      phase(previous?'paused':'offered');
    };
    q.drop=()=>{
      status([],[{direct:true,active:true,prior:q.seat.grant,peer:q.leader,role:'guest',slot:3}]);
      send('close');q.host.close();
    };
    q.frames=async()=>{
      const current=video.srcObject?.getVideoTracks()[0];
      const rx=pcs.flatMap(pc=>pc.getReceivers()).find(r=>r.track===current);
      const report=rx&&await rx.getStats();
      const received=report&&[...report.values()].find(r=>r.kind==='video'&&r.type==='inbound-rtp');
      return {bytes:received?.bytesReceived||0,frames:received?.framesDecoded||0,track:current?.id};
    };
    craftlink.play=async raw=>{
      if(raw.op==='pairSignal')return q.host.handle({...q.session,host:true,peer:player,op:'signal',signal:raw.signal});
      if(raw.op==='bind'&&raw.pairId===q.session.id)q.channel=raw.channel;
      if(raw.op==='accept')phase('active');
      if(raw.op==='pause'){q.seat.cause='guest';phase('paused');}
      if(raw.op==='resume'){
        q.resumes.push({grant:raw.grant,direct:video.dataset.playDirect,ready:video.videoWidth>0,painting:q.painting});
        phase('active');
      }
      if(raw.op==='sample')q.samples.push(raw);
      if(raw.op==='stop'){q.stops.push(raw);status([]);}
      return true;
    };
    q.finish=()=>{clearInterval(timer);q.host?.close();track.stop();};
    q.paint=()=>{q.painting=true;q.host.source(track,{fps:30,bitrate:2500000});};
    window.qaRoomReturn=true;
    roomFixture.enter();
  },participants);
  const roster=async leader=>{
    await page.evaluate(leader=>directQA.roster(leader),leader);
    await page.waitForFunction(leader=>directQA.room?.peers.length===(leader?3:2),leader);
  };
  const connect=async leader=>{
    await page.evaluate(leader=>directQA.open(leader),leader);
    await page.waitForFunction(()=>!!directQA.channel);
    await page.evaluate(()=>directQA.grant());
  };
  const active=async()=>{
    await page.waitForFunction(()=>document.activeElement?.id==='playSurface');
    const before=await page.evaluate(()=>directQA.samples.length);
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(n=>directQA.samples.slice(n).some(s=>s.grant===directQA.seat.grant&&s.state[0]&16),before);
    return page.evaluate(()=>directQA.frames());
  };
  const drop=async rosterFirst=>{
    if(rosterFirst)await roster(null);
    await page.evaluate(()=>directQA.drop());
    if(!rosterFirst)await roster(null);
    await page.waitForSelector('#playPause:visible');
    assert(!await page.isVisible('#playSurface'));
  };
  try{
    await page.waitForFunction(()=>!!directQA.room);
    await roster('qa-guest-pair-01');
    await page.evaluate(()=>directQA.confirm());
    await connect('qa-guest-pair-01');
    await page.locator('.voice-tile[data-slot="2"] .tile-watch').click();
    await page.waitForFunction(()=>document.querySelector('#remoteVideo').dataset.playDirect==='true');
    await page.click('#playBtn');await page.click('#playAccept');
    const first=await active();
    await drop(true);
    await page.evaluate(()=>directQA.painting=false);
    await connect('qa-guest-pair-02');
    await roster('qa-guest-pair-02');
    await page.waitForTimeout(150);
    assert(!await page.evaluate(()=>directQA.room.screenSubscriptions.local),'wait for creator screen confirmation');
    await page.evaluate(()=>directQA.confirm());
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(()=>directQA.resumes.length),0,'never resume on the old video');
    await page.evaluate(()=>directQA.paint());
    const second=await active();
    assert.notEqual(first.track,second.track);
    assert(second.bytes>0&&second.frames>0);
    await drop(false);
    await page.click('#playPause');
    await page.click('#playBtn');
    await page.waitForSelector('#playCurrent:visible');
    await page.click('#playReturn');
    await page.waitForSelector('#playPause:visible');
    await page.click('#playReturn');
    await page.waitForSelector('#playResume:visible');
    await roster('qa-guest-pair-04');await page.evaluate(()=>directQA.confirm());
    await connect('qa-guest-pair-04');
    await page.waitForFunction(()=>document.querySelector('#remoteVideo').dataset.playDirect==='true');
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(()=>directQA.resumes.length),1,'manual pause survives a new peer');
    await page.click('#playResume');await active();
    await drop(false);
    await page.locator('.voice-tile[data-slot="0"] .tile-watch').click();
    await roster('qa-guest-pair-05');await page.evaluate(()=>directQA.confirm());
    await connect('qa-guest-pair-05');
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(()=>directQA.room.screenSubscriptions.local?.peerId),participants[0].id);
    assert.equal(await page.evaluate(()=>directQA.resumes.length),2,'a different selection cancels automatic return');
    await page.click('#playResume');await active();
    await page.click('#studioBtn');
    await page.waitForSelector('#studioTab[aria-selected="true"]');
    await page.waitForSelector('#playResume:visible');
    assert(!await page.isVisible('#playSurface'));
    const pausedAt=await page.evaluate(()=>directQA.samples.length);
    await page.keyboard.press('ArrowLeft');await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(()=>directQA.samples.length),pausedAt,'settings keyboard navigation stays local');
    await page.click('#closeSettingsDialog');
    await page.click('#playResume');await active();
    await drop(true);
    const prior=await page.evaluate(()=>directQA.seat.grant);
    if(!await page.isVisible('#playDialog'))await page.click('#playBtn');
    await page.click('#playGiveBack');
    await page.waitForFunction(()=>!!directQA.stops.length);
    assert.equal(await page.evaluate(()=>directQA.stops.at(-1).grant),prior);
    assert(await page.evaluate(()=>directQA.resumes.every(r=>r.direct==='true'&&r.ready&&r.painting)));
    console.log('PASS third participant across roster-first and pair-first disconnects, manual pause, another stream and cancellation',second.bytes,second.frames);
  }catch(error){
    console.error(await page.evaluate(()=>{
      const q=directQA,p=[...q.host?.pairs.values()??[]][0];
      return {phase:q.seat?.phase, leader:q.leader,room:q.room?.screenSubscriptions.local, peers:q.room?.peers.length,
        video:document.querySelector('#remoteVideo')?.dataset.playDirect, hostBound:p?.bound,hostWatching:p?.watching,
        pc:p?.pc?.connectionState,active:document.activeElement?.id,info:document.querySelector('#playDialog')?.innerText,
        error:document.querySelector('#roomError')?.textContent};
    }));
    throw error;
  }finally{await page.evaluate(()=>directQA.finish());}
};
