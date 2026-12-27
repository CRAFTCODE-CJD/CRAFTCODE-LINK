import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioMixer } from '../src/renderer/audio.mjs';

function fakeAudio(t) {
  const saved = { AudioContext: globalThis.AudioContext, MediaStream: globalThis.MediaStream };
  const previousAudio = globalThis.Audio;
  const players = [];
  globalThis.Audio = class {
    constructor() { players.push(this); this.paused = true; }
    async play() { this.paused = false; }
    pause() { this.paused = true; }
  };
  t.after(() => { globalThis.Audio = previousAudio; });
  const activeSources = new Set();
  let createdSources = 0;
  const param = () => ({ value: 0, setTargetAtTime(value) { this.value = value; } });
  const baseNode = () => ({ connect(target) { return target; }, disconnect() {} });
  class Context {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = baseNode(); }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
    async setSinkId() {}
    createWaveShaper() { return baseNode(); }
    createAnalyser() { return {...baseNode(), getFloatTimeDomainData(samples) { samples.fill(0.1); }}; }
    createGain() { return { ...baseNode(), gain: param() }; }
    createDynamicsCompressor() { return { ...baseNode(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() }; }
    createMediaStreamSource(stream) {
      createdSources++;
      const source = { stream, connect(target) { activeSources.add(source); return target; }, disconnect() { activeSources.delete(source); } };
      return source;
    }
  }
  globalThis.AudioContext = Context;
  globalThis.MediaStream = class { constructor(tracks) { this.tracks = tracks; } };
  t.after(() => { globalThis.AudioContext = saved.AudioContext; globalThis.MediaStream = saved.MediaStream; });
  return { activeSources, players, created: () => createdSources };
}

const systemTrack = () => Object.assign(new EventTarget(), {
  kind:'audio', enabled:true, readyState:'live', stop() { assert.fail('receiver-owned audio must never be stopped'); }
});

test('screen playback health follows the selected consumer, not silence or a different source', async t => {
  const {players}=fakeAudio(t);
  const errors=[], mixer=new AudioMixer({onError:error=>errors.push(error)}), track=systemTrack();
  t.after(()=>mixer.close());
  const play=Audio.prototype.play;
  Audio.prototype.play=async function(){this.paused=false;throw Error('play failed');};
  await mixer.attach('peer','system',track);
  Audio.prototype.play=play;
  const stalled=()=>mixer.screenPlaybackStalled('peer',track);
  assert.equal(errors.length,1);assert.equal(stalled(),true);
  assert.equal(mixer.screenPlaybackStalled('peer',systemTrack()),false);
  assert.equal(mixer.screenPlaybackStalled('other',track),false);
  await mixer.attach('peer','system',track);
  assert.equal(players.length,1,'ordinary attachment must not trigger a retry');
  assert.equal(await mixer.restartScreenAudio('peer',track),true);
  const current=players.at(-1);
  assert.equal(stalled(),false);
  for(const key of ['paused','ended','error']){
    current[key]=true;assert.equal(stalled(),true);current[key]=false;
  }
  mixer.context.state='suspended';assert.equal(stalled(),true);
  mixer.setSetting('peer','system',{active:false});assert.equal(stalled(),false);
  assert.equal(await mixer.restartScreenAudio('peer',track),false);
  mixer.setSetting('peer','system',{active:true});
  track.muted=true;assert.equal(stalled(),false);track.muted=false;
  assert.equal(await mixer.restartScreenAudio('peer',track),true);
  assert.equal(mixer.context.state,'running');assert.equal(stalled(),false);
});

test('screen restart confirms play before swapping, coalesces retries and keeps voice, output and current settings',async t=>{
  const {activeSources,players}=fakeAudio(t);
  const mixer=new AudioMixer(), track=systemTrack();
  t.after(()=>mixer.close());
  await mixer.attach('peer','voice',systemTrack());
  await mixer.attach('peer','system',track);
  const voice=mixer.sources.get('peer:voice'), old=mixer.sources.get('peer:system'), master=mixer.master;
  mixer.context.outputLatency=.042;assert.equal(mixer.screenOutputDelay('peer'),48);
  let ready;
  Audio.prototype.play=function(){this.paused=false;return new Promise(resolve=>{ready=resolve;});};
  const first=mixer.restartScreenAudio('peer',track), second=mixer.restartScreenAudio('peer',track);
  assert.equal(players.length,3);assert.equal(mixer.sources.get('peer:system'),old);
  assert.equal(old.playback.paused,false);assert.equal(players.at(-1).muted,true);
  assert.equal(activeSources.size,2);
  mixer.setOutputCeilings({system:-12});
  mixer.setSetting('peer','system',{volume:35,muted:true});
  mixer.setRoomVolume(67);mixer.setDeafened(true);
  ready();assert.deepEqual(await Promise.all([first,second]),[true,true]);
  const next=mixer.sources.get('peer:system');
  assert.notEqual(next,old);assert.equal(old.playback.srcObject,null);assert.equal(old.playback.paused,true);
  assert.equal(mixer.screenMeter,null);assert.equal(next.track,track);assert.equal(track.enabled,true);
  assert.equal(next.gain.gain.value,0);assert.equal(next.limiter.getCeiling(),-12);
  assert.equal(mixer.sources.get('peer:voice'),voice);assert.equal(mixer.master,master);
  assert.equal(master.gain.value,0);assert.equal(activeSources.size,2);
  mixer.setDeafened(false);mixer.setSetting('peer','system',{muted:false});
  assert.equal(master.gain.value,.67);assert.equal(next.gain.gain.value,.35);
  await mixer.close();assert.equal(activeSources.size,0);
});

test('a failed or hanging screen restart keeps the old graph and late completion cannot replace a retry',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {activeSources,players}=fakeAudio(t);
  const mixer=new AudioMixer(),track=systemTrack();
  t.after(()=>mixer.close());
  await mixer.attach('peer','system',track);
  const old=mixer.sources.get('peer:system'),play=Audio.prototype.play;
  const intact=()=>{
    assert.equal(mixer.sources.get('peer:system'),old);assert.equal(old.playback.paused,false);
    assert.equal(activeSources.size,1);assert.equal(players.at(-1).srcObject,null);
  };
  Audio.prototype.play=async()=>{throw Error('output busy');};
  assert.equal(await mixer.restartScreenAudio('peer',track),false);intact();
  Audio.prototype.play=async function(){this.paused=false;this.ended=true;};
  assert.equal(await mixer.restartScreenAudio('peer',track),false);intact();
  let complete;
  Audio.prototype.play=()=>new Promise(resolve=>{complete=resolve;});
  const pending=mixer.restartScreenAudio('peer',track);
  t.mock.timers.tick(3000);assert.equal(await pending,false);intact();
  Audio.prototype.play=play;
  const resume=mixer.context.resume;
  mixer.context.state='suspended';mixer.context.resume=()=>new Promise(()=>{});
  const blocked=mixer.restartScreenAudio('peer',track);
  t.mock.timers.tick(3000);assert.equal(await blocked,false);intact();
  mixer.context.resume=resume;
  const createGain=mixer.context.createGain;
  mixer.context.createGain=()=>{throw Error('graph failed');};
  assert.equal(await mixer.restartScreenAudio('peer',track),false);intact();
  mixer.context.createGain=createGain;
  assert.equal(await mixer.restartScreenAudio('peer',track),true);
  const current=mixer.sources.get('peer:system');
  complete();await Promise.resolve();
  assert.equal(mixer.sources.get('peer:system'),current);assert.equal(activeSources.size,1);
});

test('leaving a view, switching a track, ending a track and closing the room cancel pending screen playback',async t=>{
  const {activeSources,players}=fakeAudio(t);
  const play=Audio.prototype.play;
  for(const change of ['selection','deselect','replace','end','remove','close']){
    const mixer=new AudioMixer(),track=systemTrack();
    await mixer.attach('peer','system',track);
    assert.equal(await mixer.restartScreenAudio('peer',systemTrack()),false);
    let finish;
    Audio.prototype.play=()=>new Promise(resolve=>{finish=resolve;});
    const scope=new AbortController();
    const pending=mixer.restartScreenAudio('peer',track,scope.signal), candidate=players.at(-1);
    if(change==='selection')scope.abort();
    Audio.prototype.play=play;
    if(change==='deselect')mixer.setSetting('peer','system',{active:false});
    if(change==='replace')await mixer.attach('peer','system',systemTrack());
    if(change==='end'){track.readyState='ended';track.dispatchEvent(new Event('ended'));}
    if(change==='remove')mixer.removeParticipant('peer');
    if(change==='close')await mixer.close();
    assert.equal(await pending,false,change);assert.equal(candidate.srcObject,null);
    const current=mixer.sources.get('peer:system');
    finish();await Promise.resolve();
    assert.equal(mixer.sources.get('peer:system'),current);
    await mixer.close();assert.equal(activeSources.size,0);
  }
});

test('screen playout compensation follows the selected device and audible system track',async t=>{
  fakeAudio(t);
  const mixer=new AudioMixer(),track={kind:'audio',enabled:true,readyState:'live'};
  await mixer.attach('guest','system',track);
  assert.equal(mixer.screenOutputDelay('guest'),null);
  mixer.context.outputLatency=.042;assert.equal(mixer.screenOutputDelay('guest'),48);
  mixer.context.outputLatency=.012;assert.equal(mixer.screenOutputDelay('guest'),18);
  let now=mixer.screenMeter.lastSound;
  t.mock.method(performance,'now',()=>now);
  mixer.screenMeter.analyser.getFloatTimeDomainData=samples=>samples.fill(0);
  now+=2000;assert.equal(mixer.screenOutputDelay('guest'),18,'brief silence preserves picture timing');
  now+=5000;assert.equal(mixer.screenOutputDelay('guest'),null);
  mixer.screenMeter.analyser.getFloatTimeDomainData=samples=>samples.fill(.001);
  assert.equal(mixer.screenOutputDelay('guest'),18);
  mixer.setSetting('guest','system',{active:false});assert.equal(mixer.screenOutputDelay('guest'),null);
  mixer.setSetting('guest','system',{active:true});mixer.setDeafened(true);
  assert.equal(mixer.screenOutputDelay('guest'),null);
  mixer.setDeafened(false);mixer.setRoomVolume(0);assert.equal(mixer.screenOutputDelay('guest'),null);
  mixer.setRoomVolume(100);track.muted=true;assert.equal(mixer.screenOutputDelay('guest'),null);
  await mixer.close();assert.equal(mixer.screenOutputDelay('guest'),null);
});

test('speaking meter reads the current voice samples and clears with mute, stop, deafen or exit',async t=>{
  fakeAudio(t);const mixer=new AudioMixer(),voice={kind:'audio',enabled:true,readyState:'live'};
  await mixer.attach('speaker','system',voice);assert.equal(mixer.voiceLevel('speaker'),0);
  await mixer.attach('speaker','voice',voice);assert(Math.abs(mixer.voiceLevel('speaker')-0.4)<0.001);
  mixer.setSetting('speaker','voice',{muted:true});assert.equal(mixer.voiceLevel('speaker'),0);
  mixer.setSetting('speaker','voice',{muted:false});mixer.setDeafened(true);assert.equal(mixer.voiceLevel('speaker'),0);
  mixer.setDeafened(false);voice.muted=true;assert.equal(mixer.voiceLevel('speaker'),0);
  voice.muted=false;voice.readyState='ended';assert.equal(mixer.voiceLevel('speaker'),0);
  mixer.removeParticipant('speaker');assert.equal(mixer.voiceLevel('speaker'),0);await mixer.close();
});
test('concurrent same-track attachments produce one controllable graph, no orphan playback', async t => {
  const context = fakeAudio(t);
  const mixer = new AudioMixer();
  const track = { kind: 'audio', enabled: true };
  await Promise.all(Array.from({ length: 12 }, () => mixer.attach('peer', 'voice', track)));
  assert.equal(context.created(), 1);
  assert.equal(context.activeSources.size, 1);
  assert.equal(mixer.sources.size, 1);
  mixer.setSetting('peer', 'voice', { muted: true });
  assert.equal(mixer.sources.get('peer:voice').gain.gain.value, 0);
  assert.equal(track.enabled, true, 'local mute never mutates forwarded remote track');
  mixer.detach('peer', 'voice');
  assert.equal(context.activeSources.size, 0);
  await mixer.close();
});

test('participant removal cancels pending attachment before it can become audible', async t => {
  const context = fakeAudio(t);
  const mixer = new AudioMixer();
  const pending = mixer.attach('peer', 'system', { kind: 'audio' });
  mixer.removeParticipant('peer');
  await pending;
  assert.equal(context.activeSources.size, 0);
  assert.equal(mixer.sources.size, 0);
  await mixer.close();
});

test('closing mixer invalidates pending attachment and releases all source graphs', async t => {
  const context = fakeAudio(t);
  const mixer = new AudioMixer();
  const pending = mixer.attach('peer', 'voice', { kind: 'audio' });
  await mixer.close();
  await pending;
  assert.equal(context.activeSources.size, 0);
  assert.equal(mixer.sources.size, 0);
});

test('voice/system, users and master deafen remain independent', async t => {
  fakeAudio(t);
  const mixer = new AudioMixer();
  const a = { kind: 'audio', enabled: true }, b = { kind: 'audio', enabled: true };
  await mixer.attach('one', 'voice', a);
  await mixer.attach('one', 'system', b);
  await mixer.attach('two', 'voice', { kind: 'audio' });
  mixer.setSetting('one', 'voice', { volume: 25 });
  mixer.setSetting('one', 'system', { volume: 200 });
  assert.equal(mixer.sources.get('one:voice').gain.gain.value, 0.25);
  assert.equal(mixer.sources.get('one:system').gain.gain.value, 2);
  assert.equal(mixer.sources.get('two:voice').gain.gain.value, 1);
  mixer.setDeafened(true);
  assert.equal(mixer.master.gain.value, 0);
  mixer.setDeafened(false);
  assert.equal(mixer.master.gain.value, 1);
  assert.equal(mixer.sources.get('one:system').gain.gain.value, 2);
  assert.equal(a.enabled && b.enabled, true);
  await mixer.close();
});

test('playback ceilings change on existing and future sources without replacing capture, gain or the fixed master bus', async t => {
  const context=fakeAudio(t),mixer=new AudioMixer();
  const voice={kind:'audio',enabled:true},system={kind:'audio',enabled:true};
  await mixer.attach('first','voice',voice);await mixer.attach('first','system',system);
  const before=mixer.sources.get('first:voice');
  assert.equal(before.limiter.getCeiling(),-9);assert.equal(mixer.sources.get('first:system').limiter.getCeiling(),-3);
  mixer.setSetting('first','voice',{volume:35});
  mixer.setOutputCeilings({voice:-18,system:-12});
  assert.equal(mixer.sources.get('first:voice'),before);assert.equal(before.gain.gain.value,.35);
  assert.equal(before.limiter.getCeiling(),-18);assert.equal(mixer.sources.get('first:system').limiter.getCeiling(),-12);
  assert.equal(mixer.output.getCeiling(),-3);assert.equal(context.created(),2);
  await mixer.attach('second','voice',{kind:'audio'});
  assert.equal(mixer.sources.get('second:voice').limiter.getCeiling(),-18);
  assert.equal(voice.enabled&&system.enabled,true);
  await mixer.close();assert.equal(context.activeSources.size,0);
  await mixer.attach('new-room','system',{kind:'audio'});
  assert.equal(mixer.sources.get('new-room:system').limiter.getCeiling(),-12);
  mixer.setOutputCeilings({voice:'-12',system:100});
  assert.equal(mixer.sources.get('new-room:system').limiter.getCeiling(),-3);
  await mixer.close();
});

test('a removed output device cannot block joining the next room', async t => {
  fakeAudio(t);
  let unplugged = false;
  globalThis.AudioContext.prototype.setSinkId = async id => {
    if (id && unplugged) throw new Error('device unavailable');
  };
  const mixer = new AudioMixer();
  await mixer.setOutput('headset');
  await mixer.close();
  unplugged = true;
  await mixer.start();
  await assert.rejects(mixer.setOutput('headset'), /unavailable/);
  await mixer.setOutput('');
  await mixer.close();
});
