'use strict';
const assert=require('node:assert/strict');
const {game}=require('./play-windows.cjs');
const {openDevice,availableSeats}=require('../src/play/device.cjs');
const {setTimeout:wait}=require('node:timers/promises');

(async()=>{
  const board=await game(true);
  const target=board.target,devices=[],reasons=[];
  let timer;
  try{
    const seats=await availableSeats(target);
    assert.ok(seats>0,'BLOCKED: no free XInput slots');
    const slots=[1,2,3,4].filter(i=>seats&(1<<(i-1)));
    assert.equal(await availableSeats({...target,started:'1'}),null);
    const open=(slot,mode='pad')=>openDevice({target,slot,mode,
      signal:new AbortController().signal,lost:reason=>reasons.push(reason)});
    const pressed=[1,0,-7000,0,0,0,200];
    const idle=[0,0,0,0,0,0,0];
    const active=new Set();
    function send(){for(const dev of active)dev.write(pressed);}
    timer=setInterval(send,35);
    let expected=0;
    for(const slot of slots){
      const dev=await open(slot);devices.push(dev);
      active.add(dev);expected|=1<<(slot-1);send();
      await board.expect(new RegExp('^lights '+expected+'$'));
    }
    await assert.rejects(open(slots[0]));assert.deepEqual(reasons.splice(0),['pad']);
    if(slots.length<4){
      const actions=await open([1,2,3,4].find(i=>!slots.includes(i)),'actions');
      devices.push(actions);
      assert.ok(actions.write([16,0,0]));
      await board.expect(/^right$/);actions.close();await board.expect(/^released$/);
    }
    const last=devices[slots.length-1];
    active.delete(last);
    expected&=~(1<<(slots[slots.length-1]-1));
    await board.expect(new RegExp('^lights '+expected+'$'),1000);
    await wait(60);assert.deepEqual(reasons.splice(0),['timeout']);
    assert.equal(last.write(pressed),false);
    for(let i=0;i<slots.length-1;i++){
      active.delete(devices[i]);devices[i].write(idle);devices[i].close();
      expected&=~(1<<(slots[i]-1));
      await board.expect(new RegExp('^lights '+expected+'$'));
    }
    if(slots.length>1){
      const pad=await open(slots[0]);active.add(pad);devices.push(pad);send();
      const mixed=await open(slots[1],'actions');devices.push(mixed);
      await board.expect(new RegExp('^lights '+(1<<(slots[0]-1))+'$'));
      mixed.write([16,0,0]);await board.expect(/^right$/);
      mixed.close();await board.expect(/^released$/);
      active.delete(pad);pad.close();await board.expect(/^lights 0$/);
    }
    console.log(JSON.stringify({test:'Win32 opt-in XInput board',simultaneous:slots.length,duplicateDenied:true,timeout:true,mixed:true}));
  }catch(e){console.error(reasons,board.messages.slice(-3));throw e;}
  finally{clearInterval(timer);for(const d of devices)d.close();await board.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
