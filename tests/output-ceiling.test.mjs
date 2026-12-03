import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_OUTPUT_CEILINGS, OUTPUT_CEILING_CHOICES, normalizeOutputCeilings, peakCurve } from '../src/renderer/output-ceiling.mjs';
import { bindAudioOutputControls, OUTPUT_CEILINGS_KEY, readOutputCeilings } from '../src/renderer/audio-output-controls.mjs';

test('digital curves preserve quiet samples and remain monotonic, symmetric and below each selected ceiling',()=>{
  for(const role of ['voice','system'])for(const db of OUTPUT_CEILING_CHOICES){
    const curve=peakCurve(role,db),limit=10**(db/20);
    assert.equal(curve.length,8193);assert.equal(curve[4096],0);
    // At every supported ceiling the smallest nonzero sample is in the linear region.
    assert.equal(curve[4097],1/4096);
    for(let i=0;i<curve.length;i++){
      assert(Number.isFinite(curve[i])&&Math.abs(curve[i])<=limit+1e-7);
      assert(Math.abs(curve[i]+curve[curve.length-i-1])<1e-7);
      if(i)assert(curve[i]>=curve[i-1]);
    }
  }
});

test('default curves reproduce the previous audio policy sample for sample',()=>{
  for(const [role,knee,db] of [['voice',.25,-9],['system',.5,-3]]){
    const margin=10**(db/20)-knee;
    const expected=Float32Array.from({length:8193},(_,i)=>{const x=i/4096-1,m=Math.abs(x);return m<=knee?x:Math.sign(x)*(knee+margin*Math.tanh((m-knee)/margin));});
    assert.deepEqual(peakCurve(role,db),expected);
  }
  for(const invalid of [null,undefined,[],{}, {voice:0,system:-100}, {voice:'-9',system:NaN}])assert.deepEqual(normalizeOutputCeilings(invalid),DEFAULT_OUTPUT_CEILINGS);
});

test('local settings restore, save controls independently, reset and tolerate unavailable or corrupt storage',()=>{
  function fixture(raw){
    const data=new Map([[OUTPUT_CEILINGS_KEY,raw]]);
    const storage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};
    const applied=[],mixer={setOutputCeilings(value){const next=normalizeOutputCeilings(value);applied.push(next);return next;}};
    const voice=new EventTarget(),stream=new EventTarget(),reset=new EventTarget();
    const ui=bindAudioOutputControls({mixer,storage,voice,stream,reset});
    return {ui,voice,stream,reset,storage,applied};
  }
  const f=fixture('{"voice":-15,"system":-6}');
  assert.equal(f.voice.value,'-15');assert.equal(f.stream.value,'-6');
  f.voice.value='-24';f.voice.dispatchEvent(new Event('change'));
  assert.deepEqual(readOutputCeilings(f.storage),{voice:-24,system:-6});
  f.stream.value='-99';f.stream.dispatchEvent(new Event('change'));
  assert.deepEqual(f.ui.value,{voice:-24,system:-3});
  f.reset.dispatchEvent(new Event('click'));assert.deepEqual(f.ui.value,DEFAULT_OUTPUT_CEILINGS);
  assert.deepEqual(readOutputCeilings(f.storage),DEFAULT_OUTPUT_CEILINGS);
  assert.deepEqual(fixture('{bad json').ui.value,DEFAULT_OUTPUT_CEILINGS);
  assert.deepEqual(readOutputCeilings({getItem(){throw Error('disabled storage');}}),DEFAULT_OUTPUT_CEILINGS);
});
