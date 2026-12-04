import test from 'node:test';
import assert from 'node:assert/strict';
import {notificationSounds} from '../src/renderer/notification-sounds.mjs';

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
