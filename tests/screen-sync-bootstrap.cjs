// The private launcher supplies an isolated profile, a synthetic screen and a
// stereo PCM source. Startup errors must reach the test log without opening a dialog.
const path=require('node:path');
const {app,desktopCapturer,session,dialog,Notification,Tray} = require('electron');
if(!process.env.QA_PROFILE_ROOT || !process.env.QA_APP_ENTRY)throw Error('Launch via screen-sync-desktop.cjs');
dialog.showErrorBox=(title,message)=>process.stderr.write(title+' '+message+'\n');
Notification.isSupported=()=>false;
Tray.prototype.displayBalloon=()=>{};
app.setPath('appData',process.env.QA_PROFILE_ROOT);
const downloads=path.join(process.env.QA_PROFILE_ROOT,'downloads');
require('node:fs').mkdirSync(downloads,{recursive:true});
app.setPath('downloads',downloads);
app.on('browser-window-created',(_event,win)=>{win.show=()=>{};win.showInactive=()=>{};});
desktopCapturer.getSources=async()=>[{id:'screen:1:0',name:'QA timing chart'}];
app.whenReady().then(()=>{
  const original=session.defaultSession.setDisplayMediaRequestHandler.bind(session.defaultSession);
  session.defaultSession.setDisplayMediaRequestHandler=(handler,options)=>{globalThis.qaDisplayRequest=handler;return original(handler,options);};
});
const {ProtectedAudio}=require(path.join(path.dirname(process.env.QA_APP_ENTRY),'protected-audio.cjs'));
const {pilot}=require('./screen-sync-signals.cjs');
const {PassThrough}=require('node:stream');
const {EventEmitter}=require('node:events');
const delayMs=Number(process.env.LINK_AV_TEST_SOURCE_DELAY_MS || 0);
if(!Number.isInteger(delayMs) || Math.abs(delayMs)>800)throw Error('Invalid fixture delay');
const continuous=process.env.LINK_AV_TEST_CONTINUOUS==='1';
function syntheticChild() {
  const started=Date.now();
  let frames=0, phase=0,rightPhase=0;
  let config={burstMs:0,driftPpm:0,readDelayMs:0,readDelayPeriodMs:300};
  let anchor=performance.now(),anchorFrame=0,lastEmit=anchor,lastDelay=anchor;
  let delayedReads=0,delayInjectedMs=0,blocks=0,peakBlockFrames=0;
  let productPeakFrames=null,productDiscardedFrames=null;
  const sourceFrame=now=>anchorFrame+(now-anchor)*48*(1+config.driftPpm/1e6);
  const stdout=new PassThrough();
  const ages=new Map();
  let firstReadMs=null,readFrames=0,skippedFrames=0;
  globalThis.qaReadAges=()=>{
    const rows=[...ages].sort((a,b)=>a[0]-b[0]);
    const n=rows.reduce((sum,[,count])=>sum+count,0);
    const at=fraction=>{
      let sum=0;
      for(const [age,count] of rows){sum+=count;if(sum>=n*fraction)return age;}
      return null;
    };
    return {n,firstReadMs,medianMs:at(.5),p95Ms:at(.95),readFrames,skippedFrames};
  };
  const tick=(flush=false)=>{
    // Supply complete 10 ms packets even if JS woke late. Windows produces
    // continuously and can have several packets ready after a scheduling stall.
    const now=performance.now();
    if(!flush&&config.burstMs&&now-lastEmit<config.burstMs)return;
    const end=Math.floor(sourceFrame(now)/480)*480;
    if(end<=frames)return;
    // The test fails rather than allocate unbounded memory after a suspended PC.
    if(end-frames>48000*3)throw Error('Synthetic PCM timer stalled for more than 3 seconds');
    const block=new Int16Array((end-frames)*2);
    lastEmit=now;blocks++;peakBlockFrames=Math.max(peakBlockFrames,block.length/2);
    for(let i=0;frames<end;frames++,i++){
      const ms=started+frames/48-delayMs,hz=continuous?720:400+64*(Math.floor(ms/100)%96);
      const tag=Math.floor(ms/pilot.period)%4, marker=ms%pilot.period<pilot.length ?
        4500*Math.sin(2*Math.PI*pilot.bins[tag]*(frames%pilot.fft)/pilot.fft) : 0;
      phase=(phase+2*Math.PI*hz/48000)%(2*Math.PI);
      block[i*2]=Math.round(8000*Math.sin(phase)+marker);
      if(continuous){
        rightPhase=(rightPhase+2*Math.PI*940/48000)%(2*Math.PI);
        block[i*2+1]=Math.round(6200*Math.sin(rightPhase)+marker);
      }else block[i*2+1]=block[i*2];
    }
    stdout.write(Buffer.from(block.buffer));
  };
  globalThis.qaPCMState=()=>({config,generatedFrames:frames,readFrames,skippedFrames,blocks,peakBlockFrames,productPeakFrames,productDiscardedFrames,
    delayedReads,delayInjectedMs,sourcePosition:Math.floor(sourceFrame(performance.now()))});
  // Change only the isolated capture-child delivery timing. The source clock
  // remains continuous across conditions; no artificial discontinuities in the
  // PCM itself, only controlled write batching and IPC completion delays.
  globalThis.qaConfigurePCM=({burstMs=0,driftPpm=0,readDelayMs=0,readDelayPeriodMs=300}={})=>{
    if(![burstMs,driftPpm,readDelayMs,readDelayPeriodMs].every(Number.isInteger)||burstMs<0||burstMs>100||
      Math.abs(driftPpm)>5000||readDelayMs<0||readDelayMs>45||readDelayPeriodMs<60||readDelayPeriodMs>5000)
      throw Error('Invalid synthetic PCM disturbance');
    tick(true);
    const now=performance.now();anchorFrame=sourceFrame(now);anchor=lastDelay=lastEmit=now;
    config={burstMs,driftPpm,readDelayMs,readDelayPeriodMs};peakBlockFrames=0;
    if(productPeakFrames!==null)productPeakFrames=0;
    return globalThis.qaPCMState();
  };
  let timer;
  const handshake=setImmediate(()=>{
    stdout.write(Buffer.from('CCPCM01\n'));
    tick();
    timer=setInterval(tick,8);
  });
  return Object.assign(new EventEmitter(),{stdout,stdin:new PassThrough(),
    readCompletionDelay(){
      const now=performance.now();
      if(!config.readDelayMs||now-lastDelay<config.readDelayPeriodMs)return 0;
      lastDelay=now;delayedReads++;delayInjectedMs+=config.readDelayMs;
      return config.readDelayMs;
    },
    recordRead(queuedAndReadBytes,bytesRead,{peakFrames,discardedFrames}={}){
      // Compare the product's queue to the absolute position of the fixture.
      skippedFrames=frames-queuedAndReadBytes/4-readFrames;
      readFrames+=bytesRead/4;
      const age=Math.round(Date.now()-started-(frames-queuedAndReadBytes/4)/48);
      firstReadMs ??= age;
      ages.set(age,(ages.get(age)||0)+1);
      if(Number.isFinite(peakFrames))productPeakFrames=Math.max(productPeakFrames??0,peakFrames);
      if(Number.isFinite(discardedFrames))productDiscardedFrames=discardedFrames;
    },
    kill(){clearImmediate(handshake);clearInterval(timer);stdout.end();}});
}
// Replace only the Windows capture child. The product owns all buffering,
// asynchronous reads and cleanup from the signature handshake onward.
const start=ProtectedAudio.prototype.start;
ProtectedAudio.prototype.start=function(...args){
  this.launch=syntheticChild;
  return start.apply(this,args);
};
const read=ProtectedAudio.prototype.read;
ProtectedAudio.prototype.read=async function(...args){
  const capture=this.current;
  const block=await read.apply(this,args);
  if(capture && capture===this.current && block.byteLength){
    capture.child.recordRead(capture.buffer.length+block.byteLength,block.byteLength,
      {peakFrames:capture.peakFrames,discardedFrames:capture.discardedFrames});
    const delay=capture.child.readCompletionDelay();
    if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
  }
  return block;
};
require(process.env.QA_APP_ENTRY);
