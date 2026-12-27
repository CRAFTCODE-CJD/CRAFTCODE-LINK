'use strict';
// A synthetic 1440p60 host renderer isolates network, input transport, encoding
// and playout from OS capture. No OS input, desktop pixels or WAN candidates.
const assert=require('node:assert/strict');
const {localNat,useTestNetwork}=require('./nat-fixture.cjs');
const {setTimeout:wait}=require('node:timers/promises');
const percentile=(numbers,p)=>[...numbers].sort((a,b)=>a-b)[Math.ceil(numbers.length*p)-1];
const ms=(xs,p=.5)=>Math.round(percentile(xs,p));
module.exports=async function playNetwork(){
  const nat=await localNat(),events=[];
  const usePad=process.env.LINK_QA_PLAY_NETWORK_PAD==='1';
  let held=false,lane=1;
  function input(state,display){
    if(usePad)assert([0,16].includes(state[0]),'opposed left stick must never steer the game');
    const down=!!(state[0]&16);
    if(held===down)return;
    held=down;events.push({down,at:performance.now()});
    if(down){lane=(lane+1)%5;void display(lane);}
  }
  async function install(page){
    await page.evaluate(useTestNetwork,{port:nat.port,forceCodec:process.env.LINK_QA_PLAY_CODEC});
    await page.evaluate(()=>{
      window.playStats={reports:0,changes:[],startup:[]};
      const send=RTCDataChannel.prototype.send,set=RTCRtpSender.prototype.setParameters;
      RTCDataChannel.prototype.send=function(data){
        if(typeof data==='string'&&data.includes('"game-video-v1"')){
          const {codec,ms,fps}=JSON.parse(data).control;
          playStats.reports++;
          if(playStats.startup.length<8)playStats.startup.push({codec,ms,fps});
        }
        return send.apply(this,arguments);
      };
      RTCRtpSender.prototype.setParameters=async function(p){
        const result=await set.apply(this,arguments);
        if(this.track?.kind==='video'){
          const name=this.getParameters().encodings[0]?.codec?.mimeType;
          if(name&&playStats.changes.at(-1)!==name)playStats.changes.push(name);
        }
        return result;
      };
      const latest=(rows,type,key)=>rows.filter(s=>s.type===type&&s.kind==='video'&&s[key]>0)
        .sort((a,b)=>(b.lastPacketReceivedTimestamp??b.timestamp)-(a.lastPacketReceivedTimestamp??a.timestamp))[0];
      window.measureSender=async()=>{
        const rows=[...await qaPC.getStats()].map(([,s])=>s);
        const tx=latest(rows,'outbound-rtp','framesEncoded');
        const {id,totalPacketSendDelay,packetsSent,totalEncodeTime,framesEncoded,encoderImplementation,powerEfficientEncoder,keyFramesEncoded}=tx;
        const params=qaPC.getSenders().find(s=>s.track?.kind==='video').getParameters();
        return {id,totalPacketSendDelay,packetsSent,totalEncodeTime,framesEncoded,encoderImplementation,powerEfficientEncoder,keyFramesEncoded,
          mode:tx.scalabilityMode,cap:params.encodings[0].maxBitrate,codec:rows.find(s=>s.id===tx.codecId)?.mimeType};
      };
      window.measureVideo=async()=>{
        const rows=[...await qaPC.getStats()].map(([,s])=>s);
        const rx=latest(rows,'inbound-rtp','framesDecoded');
        const {framesDecoded,frameWidth,frameHeight,bytesReceived,packetsLost,freezeCount,codecId,timestamp,jitterBufferDelay,jitterBufferEmittedCount}=rx;
        return {framesDecoded,frameWidth,frameHeight,bytesReceived,packetsLost,freezeCount,timestamp,
          id:rx.id,decoder:rx.decoderImplementation,decode:rx.totalDecodeTime,minimum:rx.jitterBufferMinimumDelay,
          target:rx.jitterBufferTargetDelay,dropped:rx.framesDropped,jitterBufferDelay,jitterBufferEmittedCount,codec:rows.find(s=>s.id===codecId)?.mimeType};
      };
      window.addEventListener('keydown',e=>{if(e.code==='ArrowRight')window.downAt=performance.now();},true);
      window.nextLane=i=>{
        window.downAt=null;window.measured=null;
        const v=document.querySelector('#remoteVideo');
        function observe(_,info){
          if(window.downAt&&info.expectedDisplayTime>window.downAt&&window.decodedLane(i)){
            window.measured=Math.max(info.expectedDisplayTime,performance.now())-window.downAt;
          }else v.requestVideoFrameCallback(observe);
        }
        v.requestVideoFrameCallback(observe);
      };
    });
  }
  async function source(page){
    await page.evaluate(()=>{
      navigator.mediaDevices.getDisplayMedia=async()=>{
        const c=document.createElement('canvas');c.width=2560;c.height=1440;
        const g=c.getContext('2d',{alpha:false});
        const tile=document.createElement('canvas');tile.width=256;tile.height=160;
        const t=tile.getContext('2d');t.fillStyle='#132031';t.fillRect(0,0,256,160);
        for(let i=0;i<600;i++){
          t.fillStyle='hsl('+i%360+' 40% '+(9+i%20)+'%)';
          t.fillRect(i*67%256,i*43%160,7+i%17,7+i%19);
        }
        const pattern=g.createPattern(tile,'repeat');
        let n=0,next=performance.now(),stream;
        function draw(){
          g.fillStyle=pattern;g.fillRect(0,0,c.width,c.height);
          for(let k=0;k<5;k++){
            g.fillStyle=window.testLane===k?'#62d8c9':'#1f2c39';
            g.fillRect(90+k*486,612,384,215);
          }
          for(let i=0;i<24;i++){
            const x=(i*127+n*(1+i%4))%c.width,y=i*86%530;
            g.fillStyle='#d3b164';g.fillRect(x,y,52,29);
            g.fillStyle='#4fd4d9';g.fillRect(x,y-6,31,4);
          }
          g.fillStyle='#ddeaff';g.fillRect(40,1120,260+n%230*9,12);
          n++;
        }
        draw();stream=c.captureStream(60);
        const tick=()=>{
          if(stream.getVideoTracks()[0].readyState!=='live')return;
          draw();next=Math.max(next+1000/60,performance.now());
          setTimeout(tick,Math.max(1,next-performance.now()));
        };
        tick();return stream;
      };
    });
  }
  async function measure(host,guest){
    assert(nat.stats().forwarded>0);
    const requested=await host.evaluate(()=>{
      const video=qaPC.getSenders().find(s=>s.track?.kind==='video');
      const {width,height,frameRate}=video.track.getSettings();
      return [width,height,frameRate,video.getParameters().encodings[0].maxFramerate];
    });
    assert.deepEqual(requested,[2560,1440,60,60]);
    console.log('Predicted',await host.evaluate(async()=>{
      const params=qaPC.getSenders().find(s=>s.track?.kind==='video').getParameters();
      const names=new Set(),modes=[];
      for(const {mimeType,sdpFmtpLine} of params.codecs){
        if(!/^video\/(vp8|vp9|h264|av1)$/i.test(mimeType)||names.has(mimeType))continue;
        names.add(mimeType);
        const contentType=mimeType+(sdpFmtpLine?';'+sdpFmtpLine:'');
        try{
          const {supported,smooth,powerEfficient}=await navigator.mediaCapabilities.encodingInfo({
            type:'webrtc',video:{contentType,width:2560,height:1440,framerate:60,bitrate:32000000}});
          modes.push([mimeType,supported,smooth,powerEfficient]);
        }catch{modes.push([mimeType,'unknown']);}
      }
      return modes;
    }));
    const phases=[['clear',null,16],['weak',{mbps:8,latencyMs:32,ordered:true},5],
      ['poor',{mbps:1.6,latencyMs:45,ordered:true},8],['recovered',null,15]];
    for(const [name,shape,settle] of phases){
      const startRx=await guest.evaluate(()=>measureVideo()),startTx=await host.evaluate(()=>measureSender());
      nat.shape(shape);
      console.log('Settling',name);
      await wait(settle*1000);
      if(name==='clear')console.log('Guest startup',JSON.stringify(await guest.evaluate(()=>playStats.startup)));
      const tx0=await host.evaluate(()=>measureSender());
      const before=await guest.evaluate(()=>measureVideo()),base=nat.stats(),lag=[],input=[];
      assert.equal(startRx.id,before.id,'receiver changed during adaptation');
      console.log('PHASE',JSON.stringify({name,tx:startTx.codec,rx:startRx.codec,settled:before.codec,
        frames:before.framesDecoded-startRx.framesDecoded,bytes:before.bytesReceived-startRx.bytesReceived,
        freezes:before.freezeCount-startRx.freezeCount}));
      for(let i=0;i<24;i++){
        const count=events.length,expected=(lane+1)%5;
        await guest.waitForSelector('#playSurface:visible',{timeout:1500});
        await guest.evaluate(n=>nextLane(n),expected);
        const sent=performance.now();
        if(usePad){
          // Simulate a 50 ms stick flick at the Gamepad API boundary. Use
          // opposite sticks so the selected profile matters end to end.
          await guest.evaluate(()=>{
            window.downAt=performance.now();
            window.qaPad.axes=[-.9,0,.9,0];
            setTimeout(()=>{window.qaPad.axes=[0,0,0,0];},50);
          });
        }else await guest.keyboard.press('ArrowRight',{delay:4});
        await guest.waitForFunction(()=>window.measured>0,null,{timeout:5000,polling:15});
        lag.push(await guest.evaluate(()=>window.measured));
        await wait(85);
        assert.deepEqual(events.slice(count).map(e=>e.down),[true,false]);
        input.push(events[count].at-sent);
      }
      const after=await guest.evaluate(()=>measureVideo()),route=nat.stats();
      const tx=await host.evaluate(()=>measureSender());
      assert.equal(tx0.id,tx.id,'cannot compare counters across sender replacement');
      assert.equal(before.id,after.id,'cannot compare counters across receiver replacement');
      const average=(total,count)=>count>0&&Number.isFinite(total)&&total>=0?Math.round(10000*total/count)/10:null;
      const emitted=after.jitterBufferEmittedCount-before.jitterBufferEmittedCount;
      const elapsed=after.timestamp-before.timestamp,bytes=after.bytesReceived-before.bytesReceived,
        frames=after.framesDecoded-before.framesDecoded;
      const stats={name,control:usePad?'right-stick':'key',codec:after.codec,bytes,frames,size:[after.frameWidth,after.frameHeight],fps:+(frames*1000/elapsed).toFixed(1),
        encoder:tx.encoderImplementation,efficient:tx.powerEfficientEncoder,decoder:after.decoder,mode:tx.mode,sending:tx.codec,cap:tx.cap,
        keys:tx.keyFramesEncoded-tx0.keyFramesEncoded,encodeMs:average(tx.totalEncodeTime-tx0.totalEncodeTime,tx.framesEncoded-tx0.framesEncoded),
        sendMs:average(tx.totalPacketSendDelay-tx0.totalPacketSendDelay,tx.packetsSent-tx0.packetsSent),decodeMs:average(after.decode-before.decode,frames),
        minimumMs:average(after.minimum-before.minimum,emitted),targetMs:average(after.target-before.target,emitted),dropped:after.dropped-before.dropped,
        loss:after.packetsLost-before.packetsLost,freezes:after.freezeCount-before.freezeCount,
        jitterBufferMs:Math.round(1000*(after.jitterBufferDelay-before.jitterBufferDelay)/(after.jitterBufferEmittedCount-before.jitterBufferEmittedCount)),
        networkDrops:route.dropped-base.dropped,inputMs:ms(input),inputP95:ms(input,.95),inputP99:ms(input,.99),
        samples:lag.length,displayMs:ms(lag),displayP95:ms(lag,.95),displayP99:ms(lag,.99)};
      console.log('PLAY',JSON.stringify(stats));
      assert(bytes>0&&frames>=24&&route.forwarded>base.forwarded);
      const forced=process.env.LINK_QA_PLAY_CODEC;
      if(forced)assert.equal(stats.codec.toLowerCase(),'video/'+forced.toLowerCase());
      if(shape)assert(stats.networkDrops>0);
    }
    const changes=await host.evaluate(()=>playStats.changes),reports=await guest.evaluate(()=>playStats.reports);
    console.log('Video feedback',JSON.stringify({changes,reports}));
    if(['video/H264','video/VP8'].includes((await guest.evaluate(()=>measureVideo())).codec))
      assert(reports>0,'active player reports fresh video cost');
    assert(changes.length<=4,'codec must not oscillate');
    assert.equal(events.length,192);
  }
  return {usePad,input,install,source,measure,nat,close:()=>nat.close()};
};
