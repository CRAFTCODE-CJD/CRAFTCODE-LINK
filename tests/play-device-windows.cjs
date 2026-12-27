'use strict';
// Manual Windows QA. Only the opt-in fixture from play-windows.cjs
// receives game actions. No desktop/window enumeration or global input.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {game}=require('./play-windows.cjs');
const {openDevice}=require('../src/play/device.cjs');

async function check(){
  const g=await game();
  try{
    {
      g.child.stdin.write('minimize\n');
      await g.expect(/^minimized$/);
      await new Promise(resolve=>setTimeout(resolve,200));
      g.child.stdin.write('restore\n');
      await g.expect(/^restored$/);
    }
    const slot=2;
    for(const how of ['close','crash','abort','focus']){
      const controller=new AbortController(),workers=[],lost=[];
      let barrier;
      try{
        const opening=openDevice({target:g.target,mode:'actions',slot,signal:controller.signal,
          trackClose:p=>{barrier=p;},lost:reason=>lost.push(reason)},(...args)=>{
          const child=spawn(...args);workers.push(child);return child;
        });
        assert.ok(barrier instanceof Promise);
        if(how==='abort'){
          controller.abort();
          await assert.rejects(opening,/closed/);
        }else{
          const device=await opening;
          assert.equal(device.write([16,0,0]),true);
          await g.expect(/^state \d+ 2 0$/);
          if(how==='focus'){
            g.child.stdin.write('minimize\n');
            await g.expect(/^minimized$/);
          }else if(how==='crash')workers[0].kill();
          else device.close();
        }
        assert.equal(await barrier,true,how);
        if(how!=='abort')await g.expect(/^state \d+ 0 0$/);
        assert.equal(workers.length,how==='crash'?2:1);
        assert.deepEqual(lost,how==='crash'?['device']:how==='focus'?['focus']:[]);
        console.log('PASS','window',how,'neutral, closed',workers.length);
      }catch(error){
        controller.abort();
        if(lost.includes('focus'))throw Error('BLOCKED: the test window must be in the foreground');
        console.error('Window QA','window',how,'lost',lost,'neutral',await barrier);
        throw error;
      }finally{
        controller.abort();
        await barrier;
      }
    }
  }finally{await g.close();}
}
check().catch(e=>{console.error(e);process.exitCode=1;});
