'use strict';
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const {spawn}=require('node:child_process');
const {inspectSources}=require('../src/window-sources.cjs');
const {availableSeats}=require('../src/play/device.cjs');

module.exports=async function godotGame(){
  const root=await fs.realpath(os.tmpdir()),folder=await fs.mkdtemp(path.join(root,'link-five-lanes-'));
  const child=spawn(path.resolve('out/qa-rp/board/LaneTest.exe'),['--windowed','--resolution','480x264',
    '--audio-driver','Dummy','--log-file',path.join(folder,'client.log')],{
    env:{...process.env,LINK_TEST_BOARD:folder.split(path.sep).join('/'),APPDATA:folder,LOCALAPPDATA:folder},
    // This is the interactive test target. Hidden startup keeps the
    // renderer behind unrelated windows and cannot exercise real focus.
    windowsHide:false,stdio:'ignore'
  });
  const closed=new Promise(resolve=>child.once('close',resolve));
  let index=0,unavailable=false;
  child.once('error',()=>{unavailable=true;});
  async function rows(){
    const log=await fs.readFile(path.join(folder,'board.txt'),'utf8').catch(()=> '');
    return log.split(/\r?\n/).slice(0,-1).slice(index);
  }
  async function expect(reg,timeout=2000){
    const until=Date.now()+timeout;
    while(!unavailable&&child.exitCode===null&&Date.now()<until){
      const [next]=await rows();
      if(next){assert.match(next,reg);index++;return next;}
      await wait(8);
    }
    throw Error('Timed out waiting for '+reg);
  }
  async function close(){
    await fs.writeFile(path.join(folder,'close'),'');
    const timer=setTimeout(()=>{if(child.exitCode===null)child.kill();},2000);
    await closed;clearTimeout(timer);
    assert(path.dirname(folder)===root&&path.basename(folder).startsWith('link-five-lanes-')&&!(await fs.lstat(folder)).isSymbolicLink());
    await fs.rm(folder,{recursive:true,force:true,maxRetries:3});
  }
  try{
    const handle=(await expect(/^window \d+$/,16000)).split(' ')[1];
    const id='window:'+handle+':0';
    const target=(await inspectSources([id],new Set())).get(id);
    assert.equal(target?.process,child.pid);
    assert.equal(await availableSeats(target),'turn');
    return {engine:'Godot',target,close,expect,rows};
  }catch(error){await close();throw error;}
};
