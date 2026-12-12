'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
const {spawnSync}=require('node:child_process');

// Input is the isolated app surface, always at four frames per second.
module.exports=async function encode({name,dir,index,posterFrame,cues}){
  assert(posterFrame>0&&posterFrame<index,'poster must show the demonstrated action');
  const asset=path.resolve('src/renderer/assets/tutorials');await fs.mkdir(asset,{recursive:true});
  const ffmpeg=process.env.LINK_FFMPEG||'ffmpeg';
  const run=args=>{
    const result=spawnSync(ffmpeg,['-hide_banner','-loglevel','error','-y',...args],{encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.error?.message||result.stderr);return result.stdout;
  };
  const encoders=run(['-encoders']);
  const codec=/\blibx264\b/.test(encoders)?['libx264','-preset','medium','-crf','23']:['libopenh264','-b:v','1750k'];
  const video=path.join(asset,name+'.mp4');
  run(['-framerate','4','-i',path.join(dir,'%05d.png'),'-frames:v',String(index),'-vf','scale=1280:-2:flags=lanczos','-c:v',...codec,'-pix_fmt','yuv420p','-map_metadata','-1','-movflags','+faststart',video]);
  run(['-ss',String(posterFrame/4),'-i',video,'-frames:v','1','-q:v','3',path.join(asset,name+'.jpg')]);
  if(cues.length){
    assert(cues.at(-1).frame<index,'the last caption must have visible frames');
    const stamp=frame=>{const ms=frame*250;return `${String(Math.floor(ms/60000)).padStart(2,'0')}:${String(Math.floor(ms/1000)%60).padStart(2,'0')}.${String(ms%1000).padStart(3,'0')}`;};
    for(const lang of ['ru','en'])await fs.writeFile(path.join(asset,name+'.'+lang+'.vtt'),'WEBVTT\n\n'+cues.map((cue,i)=>`${stamp(cue.frame)} --> ${stamp(cues[i+1]?.frame??index)}\n${cue[lang]}\n`).join('\n'));
  }
  console.log('Recorded',name,index/4,'seconds');
};
