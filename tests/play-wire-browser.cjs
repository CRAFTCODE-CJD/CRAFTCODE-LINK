'use strict';
const assert=require('node:assert/strict');

// For the two local browser fixtures, retain the actual RTC channels so the
// test can disconnect just the game pair without disconnecting the room.
module.exports=async function playWireBrowser(host,guest){
  await host.evaluate(()=>{
    const connections=new Set(),game=[];
    const prototype=RTCPeerConnection.prototype,create=prototype.createDataChannel;
    let chat;
    prototype.createDataChannel=function(label,...args){
      connections.add(this);
      const lane=create.call(this,label,...args);
      if(label==='room-chat')chat=lane;
      if(label.startsWith('link-play-control-v1'))game.push(lane);
      return lane;
    };
    window.testPlayDrop=()=>game.at(-1).close();
    window.testPlayChannels=()=>[connections.size,chat.readyState,...game.map(l=>l.readyState)];
    window.testPlayRestore=()=>{
      prototype.createDataChannel=create;
      delete window.testPlayChannels;delete window.testPlayDrop;delete window.testPlayRestore;
    };
  });
  return async()=>{
    const reconnect=async initiator=>{
      await host.evaluate(()=>window.testPlayDrop());
      await host.waitForSelector('#playBtn:not(.has-request)');
      await guest.waitForFunction(()=>/^(Reconnect|Переподключить)$/.test(document.querySelector('#playAsk').textContent));
      await host.bringToFront();await host.click('#playBtn');
      const retry=host.locator('#playRequests button').filter({hasText:/^(Reconnect|Переподключить)$/});
      await retry.waitFor();
      if(initiator===host){
        await retry.focus();await host.keyboard.press('Enter');
      }else{
        await guest.bringToFront();await guest.focus('#playAsk');await guest.keyboard.press('Enter');
      }
      await guest.waitForFunction(()=>document.querySelector('#playAsk').textContent.includes('P2'),null,{timeout:8500}).catch(async error=>{
        console.error('Game retry',await guest.innerText('#playSeatGuide'),await host.innerText('#playRequests'),await host.evaluate(()=>window.testPlayChannels()));
        throw error;
      });
      await retry.waitFor({state:'hidden'});
      assert.equal(await host.locator('#playBtn.has-request').count(),0);
      await host.bringToFront();await host.click('#playClose');
      await guest.bringToFront();await guest.click('#playAsk');
      await host.waitForSelector('#playBtn.has-request');
    };
    try{
      await reconnect(guest);
      // Keep distinct loss incidents outside the channel recreation rate limit.
      await new Promise(resolve=>setTimeout(resolve,1100));
      await reconnect(host);
      assert.deepEqual(await host.evaluate(()=>window.testPlayChannels()),[1,'open','closed','closed','open']);
    }finally{await host.evaluate(()=>window.testPlayRestore());}
  };
};
