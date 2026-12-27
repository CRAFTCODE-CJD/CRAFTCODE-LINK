'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {randomUUID,createHash}=require('node:crypto');
const path=require('node:path');
const os=require('node:os');
const {ShelfStorage,MAX}=require('../src/files/storage.cjs');
const {OfferChecks}=require('../src/files/offer-check.cjs');

async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'link-check-'));
  const shelf=new ShelfStorage(root);
  t.after(async()=>{await shelf.close();await fs.rm(root,{force:true,recursive:true,maxRetries:5,retryDelay:80});});
  const filename=path.join(root,'unpublished.bin'),size=33*1024**2;
  await fs.writeFile(filename,'');
  await fs.truncate(filename,size);
  return {shelf,filename,size};
}

test('cancel during a real file read, then retry with a new token and verify all offered bytes',async t=>{
  const {shelf,filename,size}=await fixture(t);
  const draft=randomUUID(),events=[];
  const checks=new OfferChecks(event=>{
    events.push(event);
    if(events.length===1){
      assert(!checks.cancel(draft));assert(!checks.cancel({id:event.id}));
      assert(checks.cancel(event.id));assert(!checks.cancel(event.id));
    }
  });
  await assert.rejects(shelf.offerSelection(filename,MAX,checks,draft),/отменена/);
  assert.equal(shelf.sources.size,0);assert.equal(checks.active.size,0);
  assert.equal(events.length,2);
  assert(events[0].offset>0&&events[0].offset<size);
  assert.deepEqual(events[1],{type:'file-check',id:events[0].id,draft,done:true});
  assert.equal(events[0].draft,draft);
  assert.deepEqual(Object.keys(events[0]).sort(),['done','draft','id','offset','total','type']);
  const meta=await shelf.offerRoom(filename,true,checks,draft);
  assert.equal(meta.size,size);
  const hash=createHash('sha256');
  for(let offset=0;offset<size;offset+=512*1024)hash.update(Buffer.alloc(512*1024));
  assert.equal(meta.sha,hash.digest('hex'));
  assert.notEqual(events.at(-1).id,events[0].id);
  assert.equal(events.at(-2).offset,size);assert(events.at(-1).done);
  assert.equal(events.at(-2).total,size);assert(!checks.cancel(events.at(-1).id));
  assert.equal(checks.active.size,0);assert.equal(shelf.sources.size,1);
});

test('native picker cancellation during the final stat closes the unpublished source only',async t=>{
  const {shelf,filename,size}=await fixture(t);
  const other=shelf.memory('other.txt',Buffer.from('qa'));
  const events=[];
  const checks=new OfferChecks(e=>{
    events.push(e);
    if(!e.done&&e.offset===size)checks.cancelAll();
  });
  await assert.rejects(shelf.offerRoom(filename,true,checks),/отменена/);
  assert.equal(events[0].draft,null);assert(events.at(-1).done);
  assert(events.every(e=>(e.done?!('name'in e):e.name==='unpublished.bin')&&!JSON.stringify(e).includes('link-check-')));
  assert.equal(checks.active.size,0);assert.deepEqual([...shelf.sources.keys()],[other.id]);
  assert.equal((await shelf.readBytes(other.id,0,2)).toString(),'qa');
  await fs.truncate(filename,12);
  const count=events.length;
  assert.equal((await shelf.offerRoom(filename,false,checks)).size,12);
  assert.equal(events.length,count);
  await assert.rejects(shelf.offerSelection(filename,MAX,checks,'invalid'));
  assert.equal(checks.active.size,0);
});

test('parallel checks have isolated cancellation, bounded events and no duplicate draft ownership',async()=>{
  const events=[],checks=new OfferChecks(e=>events.push(e)),draft=randomUUID(),pending=[];
  const fake={
    async offer(name,limit,update){
      for(let i=1;i<=2000;i++)update(i*524288,limit);
      return new Promise(resolve=>pending.push(()=>resolve({id:name})));
    },
    async remove(id){assert.equal(id,'A');}
  };
  const a=checks.run(fake,'A',MAX,draft);
  await assert.rejects(checks.run(fake,'duplicate',MAX,draft));
  const others=['B','C','D'].map(name=>checks.run(fake,name,MAX));
  await assert.rejects(checks.run(fake,'too-many',MAX));
  assert.equal(events.length,4);assert(checks.cancel(events[0].id));
  pending.forEach(release=>release());
  await assert.rejects(a,/отменена/);
  assert.deepEqual(await Promise.all(others),[{id:'B'},{id:'C'},{id:'D'}]);
  assert.equal(checks.active.size,0);
  assert.equal(events.filter(e=>e.done).length,4);
});

test('profile switch clears native file names immediately even if the disk is still busy',async()=>{
  const events=[],checks=new OfferChecks(e=>events.push(e));
  let finish;
  const shelf={offer(name,limit,update){
    update(1,limit);
    return new Promise(resolve=>{finish=resolve;});
  },async remove(id){assert.equal(id,'discard');}};
  const pending=checks.run(shelf,'example.bin',MAX);
  assert.equal(events[0].name,'example.bin');
  checks.cancelAll();checks.cancelAll();
  assert.deepEqual(events[1],{id:events[0].id,draft:null,type:'file-check',done:true});
  finish({id:'discard'});
  await assert.rejects(pending,/отменена/);
  assert.equal(events.length,2);
});
