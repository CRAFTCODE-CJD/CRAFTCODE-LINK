import test from 'node:test';
import assert from 'node:assert/strict';
import {RoomMedia} from '../src/renderer/peer.mjs';
import {LinkQuality} from '../src/renderer/link-quality.mjs';
import {gameCadence} from '../src/renderer/stream-profile.mjs';

// Both participants may be sharing a screen. Only the authenticated game
// host's own screen is eligible, even if a forwarded track reports better FPS.
async function fixture(t,role,gameRole){
  const creator={id:'creator',slot:0,sharing:true},member={id:'member',slot:3,sharing:true};
  const [self,remote]=role==='host'?[creator,member]:[member,creator];
  const turn={peer:remote.id,channel:'current',gameRole,grant:'turn-a',phase:'active',round:2};
  const room=new RoomMedia({session:{role,direct:true,selfId:self.id,hostId:creator.id},
    sendSignal(){},playTurn:()=>turn,codecOptimization:false});
  t.after(()=>room.close());
  room.peers=[creator,member];room.fps=60;
  const packets=[],samples=[],reviews=[];
  const transceivers=Array.from({length:12},(_,i)=>({mid:String(i),receiver:{jitterBufferTarget:null},sender:{track:null}}));
  const local=self.slot*3+1,incoming=remote.slot*3+1;
  const track={kind:'video',readyState:'live',getConstraints:()=>({}),applyConstraints:async()=>{}};
  assert.ok(await gameCadence(track,{content:'motion',fps:60}));
  room.tracks.set(self.slot+':screen',track);
  transceivers[local].sender={track,getParameters:()=>({encodings:[{active:true,maxFramerate:60}]})};
  let interval=0;
  const report=()=>{
    const ticks=++interval;
    const row={kind:'video',codecId:'codec',timestamp:2000*ticks,frameHeight:1440,frameWidth:2560,packetsLost:0};
    return new Map([
      ['codec',{type:'codec',mimeType:'video/H264'}],
      ['input',{...row,id:'input',type:'inbound-rtp',mid:String(incoming),ssrc:10,framesDecoded:120*ticks,
        bytesReceived:900000*ticks,totalDecodeTime:.24*ticks,jitterBufferDelay:6*ticks,
        jitterBufferEmittedCount:120*ticks,packetsReceived:800*ticks}],
      ['other',{...row,id:'other',type:'inbound-rtp',mid:'4',ssrc:11,framesDecoded:240*ticks,
        bytesReceived:1900000*ticks,totalDecodeTime:2.4*ticks,jitterBufferDelay:15*ticks,
        jitterBufferEmittedCount:240*ticks,packetsReceived:1600*ticks}],
      ['output',{...row,id:'output',type:'outbound-rtp',mid:String(local),ssrc:20,
        framesEncoded:120*ticks,bytesSent:900000*ticks,totalEncodeTime:.2*ticks}]
    ]);
  };
  const pc={connectionState:'connected',iceConnectionState:'connected',signalingState:'stable',remoteDescription:{},
    getStats:async()=>report(),getTransceivers:()=>transceivers,getConfiguration:()=>({}),close(){}};
  const ep={id:remote.id,remoteSlot:remote.slot,pc,videoHistory:new Map(),quality:new LinkQuality(),
    encodingQueue:Promise.resolve(),play:{channel:'current',live:()=>true,dispose(){}}};
  ep.quality.sample=sample=>{samples.push(sample);return false;};
  room.screenCodec={needsAdvice:()=>false,needsFallback:()=>false,reviewGame:(_,review)=>reviews.push(review),close(){}};
  room.endpoints.set(ep.id,ep);
  room.installChat(ep,{label:'room-chat',readyState:'open',bufferedAmount:0,close(){},
    send:data=>packets.push(JSON.parse(data).control)});
  const receive=control=>ep.channel.onmessage({data:JSON.stringify({control})});
  return {room,turn,ep,packets,samples,reviews,track,receive,transceivers,incoming,local};
}

test('a live screen can grow into 1440p60 after initial negotiation and expose the new size to codec advice',async t=>{
  const {room,track}=await fixture(t,'host','host');
  let height=720;
  track.getSettings=()=>({width:Math.round(height*16/9),height});
  const seen=[];
  room.screenCodec.needsAdvice=(sender,_at,size)=>{if(sender.track===track)seen.push(size.height);return false;};
  await room.collectStats();height=1440;await room.collectStats();
  assert.deepEqual(seen,[720,1440]);
});

for(const role of ['guest','host']){
  test('room '+role+' drains only a locally accepted offer before start and restores the viewing buffer on cancellation',async t=>{
    const {room,turn,ep,packets,samples,transceivers:ts,incoming:i}=await fixture(t,role,'guest');
    const targets=()=>ts.slice(i-1,i+2).map(t=>t.receiver.jitterBufferTarget);
    turn.phase='offered';
    const offer={...turn};
    // Match playPanel.playing, which publishes only active turns.
    room.playTurn=()=>turn.phase==='active'?turn:null;
    room.watch(ep.id,2000);
    room.gameView(ep.id);
    assert.deepEqual(targets(),[null,2000,2000]);
    for(const bad of [{channel:'old'},{peer:'other'},{grant:''},{gameRole:'host'},{phase:'waiting'}]){
      room.gameView(ep.id,{...offer,...bad});
      assert.deepEqual(targets(),[null,2000,2000]);
    }
    room.gameView(ep.id,offer);
    assert.deepEqual(targets(),[null,0,0]);
    assert.equal(room.gameTurn(ep,'guest'),null);
    turn.phase='waiting';
    await room.collectStats();await room.collectStats();
    assert.equal(packets.length,0);
    assert.equal(samples.at(-1).gameTrack,null);
    assert.equal(room.watchBuffer.preferences.get(ep.id),2000);
    // Failed accept, withdrawal and superseding grant all disarm the surface.
    room.gameView(null);
    assert.deepEqual(targets(),[null,2000,2000]);
    turn.phase='offered';
    room.gameView(ep.id,offer);
    const closed=[];
    ep.play.close=reason=>{
      assert.equal(room.watchBuffer.interactive,ep.id,'revoke the wire before reconfiguring media');
      closed.push(reason);
    };
    room.playLost({peer:ep.id,channel:'retired'});
    assert.deepEqual(targets(),[null,0,0]);
    room.playLost({peer:ep.id,channel:ep.play.channel});
    assert.deepEqual(closed,['access']);
    assert.deepEqual(targets(),[null,2000,2000]);
    ep.play.channel='replacement';
    room.gameView(ep.id,offer);
    assert.deepEqual(targets(),[null,2000,2000]);
    const next={...offer,channel:ep.play.channel,grant:'turn-b'};
    room.gameView(ep.id,next);
    Object.assign(turn,next,{phase:'active'});
    room.gameView(ep.id);
    assert.deepEqual(targets(),[null,0,0]);
    assert.equal(room.gameTurn(ep,'guest'),turn);
    room.gameView(null);
    assert.deepEqual(targets(),[null,2000,2000]);
  });

  test('room '+role+' can play with direct-screen buffering and send only the correct game report',async t=>{
    const {room,turn,ep,packets,samples,transceivers:ts,incoming:i}=await fixture(t,role,'guest');
    const targets=()=>ts.slice(i-1,i+2).map(t=>t.receiver.jitterBufferTarget);
    room.watch(ep.id,1000);assert.deepEqual(targets(),[null,1000,1000]);
    room.gameView(ep.id);assert.deepEqual(targets(),[null,0,0]);
    await room.collectStats();await room.collectStats();
    assert.deepEqual(packets,[{kind:'game-video-v1',grant:'turn-a',round:2,codec:'H264',fps:60,ms:52}]);
    assert.equal(samples.at(-1).gameTrack,null);
    room.watch(null);await room.collectStats();
    room.watch(ep.id);room.videoSources.set(ep.id,'camera');await room.collectStats();
    room.videoSources.clear();turn.phase='paused';await room.collectStats();
    turn.phase='active';turn.gameRole='host';await room.collectStats();
    assert.equal(packets.length,1);
    room.gameView(ep.id);assert.deepEqual(targets(),[null,1000,1000]);
  });

  test('room '+role+' can stream a game, accepting evidence only for the current channel and turn',async t=>{
    const {room,turn,ep,receive,samples,reviews,track}=await fixture(t,role,'host');
    const good={kind:'game-video-v1',grant:'turn-a',round:2,codec:'H264',fps:60,ms:60};
    for(const bad of [{round:1},{grant:'old'},{gameRole:'host'},{fps:241},{ms:-1}])receive({...good,...bad});
    assert.ok(!ep.gameReport);
    receive(good);await room.collectStats();
    assert.equal(samples.at(-1).gameTrack,track);assert.deepEqual(reviews.at(-1).report,good);
    ep.lastGameReport=-Infinity;receive(good);
    ep.encodingQueue=Promise.resolve().then(()=>{turn.round=3;});
    await room.collectStats();assert.equal(reviews.at(-1).report,null);
    turn.round=2;
    for(const bad of [{gameRole:'guest'},{phase:'paused'},{channel:'obsolete'},{peer:'other'}]){
      const previous={...turn};
      Object.assign(turn,bad);receive(good);assert.ok(!ep.gameReport);
      await room.collectStats();assert.equal(samples.at(-1).gameTrack,null);
      assert.equal(reviews.at(-1).turn,null);assert.equal(reviews.at(-1).eligible,false);
      Object.assign(turn,previous);
    }
    room.videoSources.set(room.session.selfId,'camera');receive(good);assert.ok(!ep.gameReport);
    await room.collectStats();assert.equal(samples.at(-1).gameTrack,null);
  });
}

test('a shared room forwarder keeps native timing and restores personal preferences when the turn ends',async t=>{
  const {room,ep,transceivers:ts,incoming:i}=await fixture(t,'host','guest');
  room.watch(ep.id,500);room.gameView(ep.id);
  assert.equal(ts[i].receiver.jitterBufferTarget,0);
  room.peers.push({id:'spectator',slot:1});
  const state=room.watch(ep.id);
  assert.ok(state.forwarding&&state.interactive);
  assert.equal(ts[i].receiver.jitterBufferTarget,null);assert.equal(ts[i+1].receiver.jitterBufferTarget,null);
  room.gameView(null);room.peers.pop();room.watch(ep.id);assert.equal(ts[i].receiver.jitterBufferTarget,500);
  room.gameView(ep.id);room.watchBuffer.prune([room.peers[0]]);
  assert.equal(room.watchBuffer.interactive,null);
});
