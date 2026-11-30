'use strict';
// No loopback, fake-device, sandbox, web-security or autoplay command-line flags.
// Two real Electron renderers use the ordinary production WebRTC IP policy.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {_electron}=require(require.resolve('playwright',{paths:[__dirname,process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||__dirname]}));
const {testRuntime}=require('./electron-runtime.cjs');
const {createPeerTurn}=require('../src/media/peer-turn.cjs');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function run(){
 const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'link-peer-turn-')),apps=[],bridges=[];
 try{
  const launcher=path.join(temporary,'main.cjs'),html=path.join(temporary,'index.html');
  await fs.writeFile(launcher,`const {app,BrowserWindow}=require('electron');app.setPath('userData',process.env.LINK_PEER_TURN_DATA);app.whenReady().then(()=>{const win=new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true}});win.webContents.setWebRTCIPHandlingPolicy('default_public_and_private_interfaces');win.loadFile(${JSON.stringify(html)});});app.on('window-all-closed',()=>app.quit());`);
  await fs.writeFile(html,'<!doctype html><title>Isolated media bridge QA</title><button id="start">Start generated media</button><video autoplay muted playsinline></video>');
  const binaryPath=path.resolve(process.env.LINK_QA_PEER_TURN_BINARY||'bin/link-peer-turn.exe');
  let host,guest;
  host=await createPeerTurn({role:'host',binaryPath,send:p=>guest?.receive(p)??false});bridges.push(host);
  guest=await createPeerTurn({role:'guest',binaryPath,send:p=>host.receive(p)});bridges.push(guest);
  const clients=[];
  for(const [i,bridge] of bridges.entries()){
   const app=await _electron.launch({executablePath:testRuntime(),args:[launcher],env:{...process.env,LINK_PEER_TURN_DATA:path.join(temporary,'profile-'+i)}});apps.push(app);
   const page=await app.firstWindow();page.setDefaultTimeout(20000);
   await page.evaluate(iceServers=>{
    window.pc=new RTCPeerConnection({iceServers,iceTransportPolicy:'relay',bundlePolicy:'max-bundle',rtcpMuxPolicy:'require'});
    window.peerErrors=[];pc.onicecandidateerror=e=>peerErrors.push({code:e.errorCode,text:e.errorText});
    document.querySelector('#start').onclick=async()=>{
     const context=window.audioContext=new AudioContext({sinkId:{type:'none'}});await context.resume();
     const tone=context.createOscillator(),gain=context.createGain(),destination=context.createMediaStreamDestination();
     tone.frequency.value=440;gain.gain.value=.2;tone.connect(gain).connect(destination);tone.start();
     const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;
     const ctx=canvas.getContext('2d');let frame=0;
     window.drawTimer=setInterval(()=>{ctx.fillStyle=++frame%2?'#ff00aa':'#00bbff';ctx.fillRect(0,0,640,360);ctx.fillStyle='#fff';ctx.fillText(String(frame),20,30);},33);
     const stream=canvas.captureStream(30);stream.addTrack(destination.stream.getAudioTracks()[0]);
     window.localStream=stream;for(const track of stream.getTracks())pc.addTrack(track,stream);
     pc.ontrack=e=>{
      if(e.track.kind==='video'){document.querySelector('video').srcObject=new MediaStream([e.track]);document.querySelector('video').play().catch(()=>{});}
      else{const stream=new MediaStream([e.track]),source=context.createMediaStreamSource(stream),analyser=window.meter=context.createAnalyser(),silent=context.createGain();silent.gain.value=0;source.connect(analyser).connect(silent).connect(context.destination);
       // Match AudioMixer: Chromium needs a playing media element to pull remote Opus.
       const playback=window.audioPlayback=new Audio();playback.muted=true;playback.srcObject=stream;playback.play().catch(()=>{});
      }
     };
     window.started=true;
    };
   },bridge.iceServers);
   await page.click('#start');await page.waitForFunction(()=>window.started);clients.push({app,page});
  }
  async function exchange(restart=false){
   await clients[0].page.evaluate(async restart=>{await pc.setLocalDescription(await pc.createOffer({iceRestart:restart}));},restart);
   await clients[0].page.waitForFunction(()=>pc.iceGatheringState==='complete');
   const hostSdp=await clients[0].page.evaluate(()=>pc.localDescription.toJSON());
   // Complete candidate-bearing descriptions are exchanged through authenticated signaling in LINK.
   await clients[1].page.evaluate(async sdp=>{await pc.setRemoteDescription(sdp);await pc.setLocalDescription(await pc.createAnswer());},hostSdp);
   await clients[1].page.waitForFunction(()=>pc.iceGatheringState==='complete');
   const guestSdp=await clients[1].page.evaluate(()=>pc.localDescription.toJSON());
   await clients[0].page.evaluate(sdp=>pc.setRemoteDescription(sdp),guestSdp);
  }
  async function sample(page){return page.evaluate(async()=>{
   const stats=await pc.getStats(),rows=[...stats.values()],transport=rows.find(s=>s.type==='transport'&&s.selectedCandidatePairId),pair=stats.get(transport?.selectedCandidatePairId),candidate=stats.get(pair?.localCandidateId),remote=stats.get(pair?.remoteCandidateId);
   const audio=rows.find(s=>s.type==='inbound-rtp'&&s.kind==='audio'),video=rows.find(s=>s.type==='inbound-rtp'&&s.kind==='video');
   let rms=0;if(window.meter){const data=new Float32Array(meter.fftSize);meter.getFloatTimeDomainData(data);rms=Math.sqrt(data.reduce((s,x)=>s+x*x,0)/data.length);}
   return {state:pc.connectionState,local:candidate?.candidateType,remote:remote?.candidateType,address:candidate?.address,remoteAddress:remote?.address,protocol:candidate?.relayProtocol,audio:audio?.bytesReceived||0,samples:audio?.totalSamplesDuration||0,samplesReceived:audio?.totalSamplesReceived,context:audioContext.state,clock:audioContext.currentTime,frames:video?.framesDecoded||0,rms,errors:window.peerErrors};
  });}
  await exchange();
  for(let attempt=0;attempt<100;attempt++){
   const results=await Promise.all(clients.map(c=>sample(c.page)));
   if(results.every(s=>s.state==='connected'&&s.frames>0&&s.audio>0&&s.samples>0&&s.rms>.005))break;
   if(attempt===99)throw Error('No decoded media: '+JSON.stringify(results));await delay(200);
  }
  const before=await Promise.all(clients.map(c=>sample(c.page)));await delay(1000);const after=await Promise.all(clients.map(c=>sample(c.page)));
  after.forEach((s,i)=>{assert.equal(s.local,'relay');assert.equal(s.remote,'relay');assert.equal(s.protocol,'tcp');assert.match(s.address,/^198\.18\.0\.[12]$/);assert.match(s.remoteAddress,/^198\.18\.0\.[12]$/);assert(s.audio>before[i].audio&&s.frames>before[i].frames&&s.samples>before[i].samples&&s.rms>.005);});
  console.log('PASS production Electron policy: paired virtual TURN allocations, TCP localhost, bidirectional decoded audio/video',JSON.stringify(after));
  for(let retry=0;retry<3;retry++){await exchange(true);await delay(500);}
  const renewed=await Promise.all(clients.map(c=>sample(c.page)));
  renewed.forEach((s,i)=>{assert.equal(s.state,'connected');assert(s.frames>after[i].frames&&s.audio>after[i].audio);});
  console.log('PASS three ICE restarts keep paired allocation media',JSON.stringify(bridges.map(b=>b.stats())));
  for(const c of clients)await c.page.evaluate(()=>{pc.close();localStream.getTracks().forEach(t=>t.stop());clearInterval(drawTimer);return audioContext.close();});
 }finally{
  await Promise.allSettled(apps.map(app=>app.close()));await Promise.allSettled(bridges.map(b=>b.close()));
  const resolved=path.resolve(temporary);assert(resolved.startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(resolved).startsWith('link-peer-turn-'));await fs.rm(resolved,{recursive:true,force:true,maxRetries:5,retryDelay:100});
 }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
