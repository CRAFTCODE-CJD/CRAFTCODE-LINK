'use strict';
// A test-owned HWND only. Exercise native cancellation while Windows is
// opening, while a frame is still leased, and just after a GPU resize.
const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const {game}=require('./play-windows.cjs');

async function run(){
  process.env.LINK_QA_PLAY_QHD='1';
  process.env.LINK_QA_PLAY_MOTION='1';
  const wgc=require('../bin/link-wgc.node');
  assert.equal(typeof wgc.start,'function');
  const g=await game(),w=g.target;
  const data={cancel:[],live:[],drain:[],frames:0,late:0};
  let lease=0;
  try{
    const open=cb=>wgc.start(w.window,w.process,w.thread,BigInt(w.started),2560,1440,cb);
    for(let i=0;i<16;i++){
      const live=i%2!==0;
      let stopped=false,first;
      const frame=new Promise(resolve=>{first=resolve;});
      assert.equal(open((id,width,height)=>{
        if(stopped)data.late++;
        if(!id){first(false);return;}
        data.frames++;
        if(!lease&&live)lease=id;
        else wgc.release(id);
        first(width===2560&&height===1440);
      }),1);
      if(live){
        assert(await Promise.race([frame,wait(3500,false,{ref:false})]),'no fresh 1440p frame');
        assert.equal(wgc.resize(1280,720),1);
        await wait(8);
      }else if(i%4)await wait(i%8===2?80:3);
      stopped=true;
      const start=performance.now();
      wgc.stop();
      const elapsed=()=>Math.round(10*(performance.now()-start))/10;
      data[live?'live':'cancel'].push(elapsed());
      if(wgc.idle&&!wgc.idle()){
        assert.equal(open(()=>{}),0,'new worker while retiring');
        assert.equal(wgc.resize(1280,720),0);
        while(!wgc.idle()&&elapsed()<3500)await wait(5);
        assert(wgc.idle(),'worker failed to drain');
      }
      data.drain.push(elapsed());
      if(lease){assert.equal(wgc.release(lease),0);lease=0;}
      await wait(10);
    }
    assert.equal(data.late,0);
    console.log(JSON.stringify(data));
    if(process.env.LINK_QA_WGC_BASELINE!=='1'){
      assert.equal(typeof wgc.idle,'function');
      assert(Math.max(...data.live,...data.cancel)<50,'blocking native cancellation');
    }
  }finally{wgc.stop();if(lease)wgc.release(lease);await g.close();}
}

if(require.main===module)run().catch(error=>{console.error(error);process.exitCode=1;});
