'use strict';
// A separate signature keeps the v1 game header readable by older clients.
const {hex32,sign,verify}=require('../direct/identity.cjs');
const {BLOCK,digest}=require('./manifest.cjs');
const MAX_VIDEO=64*1024**2;
const invalid=()=>{throw Error('LIBRARY_INVALID_BUILD');};
const message=(envelope,media)=>['link-library-trailer-v1',envelope.signature,media];
function prepare(raw){
  if(!(raw instanceof Uint8Array)||raw.length<12||raw.length>MAX_VIDEO)invalid();
  const data=Buffer.from(raw.buffer,raw.byteOffset,raw.byteLength);
  const mime=data.toString('latin1',4,8)==='ftyp'?'video/mp4':
    data.readUInt32BE(0)===0x1a45dfa3&&data.subarray(0,128).includes('webm')?'video/webm':invalid();
  const parts=[];
  for(let offset=0;offset<data.length;offset+=BLOCK)parts.push(data.subarray(offset,offset+BLOCK));
  return {parts,media:{mime,size:data.length,blocks:parts.map(digest)}};
}
function signed(root,envelope,media){
  if(media)return {media,signature:sign(root,message(envelope,media))};
}
function validate(envelope,trailer){
  if(trailer===undefined)return;
  const m=trailer?.media;
  if(!m||Object.keys(trailer).length!==2||Object.keys(m).length!==3||
    !['video/mp4','video/webm'].includes(m.mime)||!Number.isSafeInteger(m.size)||m.size<12||m.size>MAX_VIDEO||
    !Array.isArray(m.blocks)||m.blocks.length!==Math.ceil(m.size/BLOCK)||!m.blocks.every(hex32)||
    !verify(envelope.header.publisher,message(envelope,m),trailer.signature))invalid();
}
function block(media,index){
  if(!media||!Number.isInteger(index)||index<0||index>=media.blocks.length)invalid();
  return {sha:media.blocks[index],size:Math.min(BLOCK,media.size-index*BLOCK)};
}
async function load(lib,row,key,revision,index,operation){
  if(operation!==undefined&&(typeof operation!=='string'||!/^[a-f0-9-]{36}$/.test(operation)))invalid();
  const assertCurrent=()=>{
    if(lib.closed||row!==lib.rows.get(key)||revision!==row.envelope.header.revision)invalid();
    if(!row.own)lib.network.source(row);
  };
  assertCurrent();
  if(lib.videoRequest)throw Error('LIBRARY_BUSY');
  const {sha,size}=block(row.trailer?.media,index);
  const controller=new AbortController();
  const task=lib.videoRequest={operation,controller,key};
  const signal=AbortSignal.any([controller.signal,lib.shutdown.signal]);
  try{
    const data=row.own?await (await lib.edition(row)).store.read(sha,size):
      await lib.network.video(row,index,sha,size,signal);
    signal.throwIfAborted();
    assertCurrent();
    if(data.length!==size||digest(data)!==sha)invalid();
    return data;
  }finally{if(lib.videoRequest===task)lib.videoRequest=null;}
}
module.exports={prepare,signed,validate,block,load};
