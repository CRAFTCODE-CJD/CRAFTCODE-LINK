import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {createGraphics} from '../src/graphics.cjs';
import {localCaptureFormat,outgoingScreens,videoFormat,senderPipelineLabel} from '../src/renderer/stream-inspector.mjs';
import {localPreviewMode,visualSinkAllowed} from '../src/renderer/player-controls.mjs';
import {bitrateChoice,streamProfile} from '../src/renderer/stream-profile.mjs';

test('automatic screen limits follow the requested format and saved manual limits survive upgrades',()=>{
  for(const [format,mbps] of [['720p30',8],['720p60',12],['1080p30',8],['1080p60',20],['1440p30',20],['1440p60',32]]){
    const auto=streamProfile(format,'motion',0);
    assert.equal(auto.bitrate,mbps*1e6);
    assert.equal(auto.height+'p'+auto.fps,format);
    for(const saved of [2,4,8,12,20,32]){
      assert.equal(bitrateChoice(saved),saved);
      assert.equal(streamProfile(format,'detail',saved).bitrate,saved*1e6);
    }
  }
  assert.deepEqual(streamProfile('1440p60','motion',undefined),
    {width:2560,height:1440,fps:60,content:'motion',bitrate:32000000});
  assert.equal(bitrateChoice(999),0);
  assert.equal(streamProfile('unknown',null,0).bitrate,8e6);
});

test('only CPU mode changes the encoder launch switch, pending changes are reversible and invalid values rejected',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cc-graphics-'));
 const flags=[];
 const app=Object.assign(new EventEmitter(),{getPath:()=>dir,commandLine:{appendSwitch:s=>flags.push(s)},getGPUFeatureStatus:()=>({video_encode:'disabled_software'}),isHardwareAccelerationEnabled:()=>true});
 try {
  const original=createGraphics(app);assert(original.snapshot().automatic);assert.equal(flags.length,0);assert.throws(()=>original.set('yes'));
  original.set(false);assert(original.snapshot().applied);assert.equal(flags.length,0);
  const next=createGraphics(app);assert(!next.snapshot().applied);assert.deepEqual(flags,['disable-accelerated-video-encode']);
  app.emit('gpu-info-update');assert.equal(next.snapshot().encode,'disabled_software');
  next.set(true);assert(createGraphics(app).snapshot().applied);assert.equal(flags.length,1);
  fs.writeFileSync(path.join(dir,'graphics.json'),'{bad');assert(createGraphics(app).snapshot().automatic);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('inspector selects only own fresh outbound tracks for each endpoint and separates zero from missing samples',()=>{
 const session={role:'guest',selfId:'guest',hostId:'host'};
 const peers=[{id:'host',slot:0,name:'Анна'},{id:'guest',slot:1,name:'Иван'},{id:'third',slot:2,name:'Борис'}];
 const now=Date.now(),sample={sampledAt:new Date(now).toISOString(),state:'connected',video:[
  {direction:'in',mid:'4',mbps:33},{direction:'out',mid:'1',mbps:28},{direction:'out',mid:'4',fps:24,width:1280,height:720,mbps:2.5,encoder:'libvpx private-test-details',pipeline:{powerEfficient:false}}]};
 const stats=new Map([['host',sample]]);const view=()=>outgoingScreens(peers,session,stats,now-2000,now);
 assert.deepEqual(view(),[{name:'Анна',value:'1280 × 720 · 24 FPS · 2,5 Мбит/с',encoder:'libvpx',powerEfficient:false}]);
 sample.video[2].mbps=0;assert.match(view()[0].value,/Новых видеоданных/);assert.equal(view()[0].encoder,null);
 sample.sampledAt=new Date(now-10000).toISOString();assert(!view()[0].value.includes('Мбит'));
 assert.equal(outgoingScreens([peers[1]],session,stats,now,now).length,0);
 assert.equal(videoFormat(1280,720,null),'1280 × 720');
});
test('local capture shows measured source FPS, including zero, and labels the ceiling without a recent measurement',()=>{
  const now=Date.now(), settings={width:1920,height:1080,frameRate:60}, stats=new Map();
  const display=()=>localCaptureFormat(settings,1,stats,now-2000,now);
  const sample=(age,state,video)=>({sampledAt:new Date(now-age).toISOString(),state,video});
  const source=(mid,sourceFps)=>({direction:'out',mid,sourceWidth:1920,sourceHeight:1080,width:320,height:180,fps:5,sourceFps});
  stats.set('before switch',sample(3000,'connected',[source('4',57)]));
  stats.set('other streams',sample(150,'connected',[source('1',50),{...source('4',21),direction:'in'}]));
  stats.set('disconnected',sample(100,'disconnected',[source('4',25)]));
  assert.equal(display(),'1920 × 1080 · ≤ 60 FPS');
  stats.set('latest',sample(100,'connected',[source('4',29)]));
  stats.set('older',sample(500,'connected',[source('4',18)]));
  assert.equal(display(),'1920 × 1080 · 29 FPS');
  stats.set('latest',sample(50,'connected',[source('4',0)]));
  assert.equal(display(),'1920 × 1080 · 0 FPS');
  stats.set('latest',sample(40,'connected',[{...source('4',60),mbps:0,pipeline:{seconds:2,captureFps:0,encodedFps:0}},
    {...source('4',60),mbps:2,pipeline:{seconds:2,captureFps:37,encodedFps:36}}]));
  assert.equal(display(),'1920 × 1080 · 37 FPS','visible capture uses fresh actual source interval after codec change');
});
test('broadcast panel reports independent measured stages and never invents missing frames',()=>{
  assert.equal(senderPipelineLabel({seconds:2,captureFps:59.7,encodedFps:42,sentFps:40}),
    'захват 59,7 FPS → кодирование кадров 42 FPS → отправка кадров 40 FPS');
  assert.equal(senderPipelineLabel({seconds:2,captureFps:0,encodedFps:null,sentFps:0}),
    'захват 0 FPS → кодирование кадров — → отправка кадров 0 FPS');
  assert.equal(senderPipelineLabel({seconds:15,captureFps:60,encodedFps:58,sentFps:58}),'');
  assert.equal(senderPipelineLabel({seconds:2,captureFps:null,encodedFps:60,sentFps:null}),'');
});
test('economy preview policy is local-only, respects visibility and keeps remote and camera sinks',()=>{
  const screen={visible:true,own:true,source:'screen',mode:'auto',focused:true};
  assert(visualSinkAllowed(screen));
  assert(!visualSinkAllowed({...screen,focused:false}));
  assert(visualSinkAllowed({...screen,focused:false,mode:'always'}));
  assert(!visualSinkAllowed({...screen,mode:'off'}));
  assert(!visualSinkAllowed({...screen,mode:'always',visible:false}));
  assert(visualSinkAllowed({...screen,own:false,mode:'off',focused:false}));
  assert(visualSinkAllowed({...screen,source:'camera',mode:'off',focused:false}));
  assert(!visualSinkAllowed({...screen,own:false,mode:'always',visible:false}));
  assert.equal(localPreviewMode('other'),'auto');assert.equal(localPreviewMode('off'),'off');
});

test('steady game capture is opt-in, keeps source size and tolerates a rejected minimum',async()=>{
  const {gameCadence}=await import('../src/renderer/stream-profile.mjs');
  const profile=streamProfile('1440p60','motion',4);
  const old={width:{max:2560},height:{max:1440},frameRate:{ideal:60,max:60}};
  let calls=0;
  const track={readyState:'live',getConstraints:()=>old,applyConstraints:async c=>{
    calls++;assert.deepEqual(c,{...old,frameRate:{ideal:60,max:60,min:60}});
    if(calls>1)throw Error('overconstrained');
  }};
  assert.equal(await gameCadence(track,{...profile,content:'detail'}),false);
  assert.equal(await gameCadence(track,{...profile,fps:30}),false);
  assert.equal(calls,0);
  assert.equal(await gameCadence(track,profile),true);
  assert.equal(await gameCadence(track,profile),false);
  assert.equal(old.frameRate.min,undefined);
  assert.equal(calls,2);assert.equal(profile.bitrate,4000000);
});
