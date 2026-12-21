'use strict';
const assert=require('node:assert/strict');
const {game}=require('./play-windows.cjs');
const {openDevice}=require('../src/play/device.cjs');
const {setTimeout:wait}=require('node:timers/promises');

(async()=>{
  const g=await game(),lost=[];
  let dev;
  try{
    dev=await openDevice({target:g.target,mode:'actions',slot:2,signal:new AbortController().signal,lost:reason=>lost.push(reason)});
    for(let i=0;i<6;i++){
      g.child.stdin.write('render\n');await g.expect(/^rendering$/);
      assert(dev.write([16,0,0]));
      await wait(60);
      assert.deepEqual(lost,[],'a single slow game frame should not revoke the turn');
      const lane=(i+2)%5;
      await g.expect(new RegExp('^state '+lane+' 2 0$'));
      assert(dev.write([0,0,0]));
      await g.expect(new RegExp('^state '+lane+' 0 0$'));
    }
    await wait(450);assert.deepEqual(lost,['timeout']);
    console.log('PASS | 6 delayed frames, 6 presses + releases, stalled sender revoked');
  }finally{dev?.close();await g.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
