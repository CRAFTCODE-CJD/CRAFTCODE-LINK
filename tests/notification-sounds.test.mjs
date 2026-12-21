import test from 'node:test';
import assert from 'node:assert/strict';
import {notificationSounds} from '../src/renderer/notification-sounds.mjs';

test('a live ring takes priority over previews, even if a stale player reports a late end',t=>{
  const players=[],updates=[],detached=[];
  class AudioStub {
    constructor(url){this.kind=String(url).split('/').pop();players.push(this);}
    async play(){this.playing=true;}
    pause(){this.playing=false;}
  }
  const previous=Object.getOwnPropertyDescriptor(globalThis,'Audio');
  Object.defineProperty(globalThis,'Audio',{value:AudioStub,configurable:true});
  t.after(()=>previous?Object.defineProperty(globalThis,'Audio',previous):delete globalThis.Audio);
  const settings={cueVolume:35,cueEnabled:true,cueJoined:false,cueEnded:true,cueMessages:true};
  const sound=notificationSounds({settings,state:{},routeCue:audio=>()=>detached.push(audio.kind),onPreview:kind=>updates.push(kind)});
  sound.play('joined');assert.equal(players.length,0);
  sound.play('joined',true);
  const ended=players[0].onended;
  sound.play('ring');ended();sound.stopPreview();
  sound.play('message',true);sound.play('ended');sound.play('message');
  assert.deepEqual(updates,['joined',null]);
  assert.deepEqual(detached,['joined.wav']);
  assert.equal(players.length,2);
  assert.equal(players[1].playing,true);
  settings.cueVolume=0;sound.refresh();assert.equal(players[1].playing,false);
  assert.deepEqual(detached,['joined.wav','ring.wav']);
});

test('quiet sharing suppresses notification audio during capture startup as well as an active screen or camera',async t=>{
  const played=[],paused=[];
  class FixtureAudio{
    constructor(url){this.url=String(url);}
    async play(){played.push(this.url);}
    pause(){paused.push(this.url);}
  }
  const previous=Object.getOwnPropertyDescriptor(globalThis,'Audio');
  Object.defineProperty(globalThis,'Audio',{value:FixtureAudio,configurable:true});
  t.after(()=>previous?Object.defineProperty(globalThis,'Audio',previous):delete globalThis.Audio);
  const state={captureBusy:false,sharing:false,deafened:false};
  const settings={cueVolume:35,cueMessages:true,cueEnabled:true,streamerPrivacy:true,dnd:false};
  const sound=notificationSounds({state,settings,routeCue:()=>null});
  sound.play('ring');assert.equal(played.length,1);
  state.captureBusy=true;sound.refresh();assert.equal(paused.length,1);
  sound.play('message');sound.play('ring');assert.equal(played.length,1);
  state.captureBusy=false;state.sharing=true;
  sound.play('message');assert.equal(played.length,1);
  state.sharing=false;
  sound.play('message');assert.equal(played.length,2);
  // Quiet sharing is local suppression, not a persistent Do not disturb state.
  assert.equal(settings.dnd,false);
  sound.hush();state.captureBusy=true;settings.streamerPrivacy=false;
  sound.play('ring');assert.equal(played.length,3);sound.hush();
});
