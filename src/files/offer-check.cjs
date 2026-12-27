'use strict';
const {randomUUID}=require('node:crypto');
const {tr}=require('../native-language.cjs');
const {win32}=require('node:path');
const {safe}=require('./storage.cjs');

const token=value=>typeof value==='string'&&value.length===36&&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const cancelled=()=>Error(tr('Проверка файла отменена.'));

// Local selections only. A peer requesting bytes, an automatic recovery or a
// transfer already under way must never create a cancellable publication.
class OfferChecks {
  constructor(emit){this.emit=emit;this.active=new Map();}
  cancel(id){
    const job=token(id)&&this.active.get(id);
    if(!job||job.cancelled)return false;
    job.cancelled=true;
    return true;
  }
  cancelAll(){
    // A removable drive can stall a read long after a profile boundary.
    // Hide the previous selection immediately, before the next identity.
    for(const job of this.active.values()){job.cancelled=true;job.finish();}
  }
  async run(shelf,filename,limit,draft=null,limitError){
    if(draft!==null&&!token(draft))throw Error(tr('Некорректная команда.'));
    if(this.active.size>=4||draft&&[...this.active.values()].some(job=>job.draft===draft))
      throw Error(tr('Дождитесь завершения операции.'));
    const id=randomUUID(),job={draft,cancelled:false};
    const display=draft===null?{name:safe(win32.basename(filename))}:null;
    this.active.set(id,job);
    let at=-Infinity,last;
    job.finish=()=>{
      if(!last)return;
      last=null;
      try{this.emit({type:'file-check',id,draft,done:true});}catch{} // window may be gone
    };
    const update=(offset,total)=>{
      if(job.cancelled)throw cancelled();
      if(total<=32*1024**2)return;
      const now=performance.now();
      if(now-at<160&&offset!==total)return;
      at=now;
      last={type:'file-check',id,draft,offset,total,...display};
      this.emit({...last,done:false});
    };
    try{
      const meta=await shelf.offer(filename,limit,update,limitError);
      // A cancellation can land during the final stat, after the last block.
      // Do not hand the capability to the chat in that case.
      if(job.cancelled){await shelf.remove(meta.id);throw cancelled();}
      return meta;
    }finally{
      this.active.delete(id);
      job.finish();
    }
  }
}
module.exports={OfferChecks};
