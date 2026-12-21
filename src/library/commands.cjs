'use strict';
const fs=(process.versions.electron?require('original-fs'):require('node:fs')).promises;
const path=require('node:path');
const {digest}=require('./manifest.cjs');
const {plan,verifyInstallation,directory}=require('./install.cjs');
const lifecycle=require('./lifecycle.cjs');
const storage=require('./storage-ops.cjs');
const fail=()=>{throw Error('LIBRARY_INVALID_BUILD');};
const busy=()=>{throw Error('LIBRARY_BUSY');};

async function list(lib,{selected,visible,hero}){
  const cards=new Set(Array.isArray(visible)?visible.slice(0,32):[]);
  const friends=lib.s.profile.friends.filter(f=>lib.s.groups.friend(f.id)).map(f=>({id:f.id,name:f.alias||f.name}));
  const groups=lib.s.groups.snapshot().items.map(({id,name})=>({id,name}));
  const roots=await Promise.all(lib.roots.map(async r=>{
    try{const disk=await fs.statfs(await lib.root(r.id));return {...r,free:disk.bavail*disk.bsize};}
    catch{return {...r,free:0};}
  }));
  const games=[];
  for(const [key,row] of lib.rows){
    const h=row.envelope.header;
    const revoked=row.revoked||!!(row.until&&row.until<=Date.now())||!row.own&&!lib.s.groups.friend(h.publisher);
    if(revoked&&!row.own&&!row.current)continue;
    const author=row.own?lib.s.profile.name:lib.s.contact(h.publisher)?.name||'';
    const job=lib.jobs.get(key)||row.task;
    const transfer=job?{status:job.status,done:job.done||0,total:job.total||h.bytes,rate:job.rate||0,error:job.error||''}:undefined;
    const limit=key===selected?10:key===hero?2:cards.has(key)?1:0;
    const art=!limit||revoked&&!row.own?[]:lib.images(row,limit);
    const card=revoked&&!row.own?{title:h.card.title,version:row.current.version,description:'',requirements:'',changes:''}:h.card;
    const media=revoked&&!row.own?null:row.trailer?.media;
    const trailer=media?{size:media.size,mime:media.mime,count:media.blocks.length}:null;
    games.push({...card,art,trailer,artCount:revoked&&!row.own?0:h.card.art.length,key,gameId:h.gameId,publisher:h.publisher,channel:h.channel,revision:h.revision,buildId:h.buildId,
      bytes:h.bytes,own:row.own,author,online:!revoked&&(row.own||!!lib.network.link(h.publisher,row.device)),favorite:!!row.favorite,
      installed:!!row.current,installedBuildId:row.current?.buildId,installedVersion:row.current?.version,update:!!row.current&&!revoked&&(row.current.buildId!==h.buildId||row.current.version!==h.card.version),
      rollback:!!row.previous,running:lib.running.has(key),lastPlayed:row.lastPlayed||0,sharing:!!row.sharing,revoked,
      rootId:row.rootId||row.task?.rootId,groups:row.groups,friends:row.friends||[],until:row.until,transfer});
  }
  return {games,friends,groups,roots,me:lib.profile,active:!lib.s.paused,limits:lib.limits};
}
async function testDraft(lib,raw){
  const d=lib.drafts.get(raw.draft);
  if(!d?.data?.executables.includes(raw.entry)||d.busy)fail();
  d.busy=true;
  try{
    const filename=path.join(d.dir,raw.entry);
    await directory(path.dirname(filename));
    const st=await fs.lstat(filename);
    if(!st.isFile()||st.nlink!==1)fail();
    const h=require('node:crypto').createHash('sha256');
    for await(const part of require('node:fs').createReadStream(filename))h.update(part);
    if(h.digest('hex')!==d.data.files.find(f=>f.path===raw.entry).sha||lib.closed)fail();
    const child=require('node:child_process').spawn(filename,[],{cwd:path.dirname(filename),shell:false,stdio:'ignore'});
    child.once('exit',()=>{d.busy=false;if(lib.closed||d.discard)lib.discard(d.id).catch(()=>{});});
    await require('node:events').once(child,'spawn');child.unref();return true;
  }catch(error){d.busy=false;throw error;}
}
async function command(lib,raw,io){
  if(lib.closed||!raw||raw.op!=='list'&&raw.profile!==lib.profile)fail();
  const {op,key,rootId}=raw;
  if(op==='list')return list(lib,raw);
  if(op==='cancel-video'){
    const task=lib.videoRequest;
    if(task&&task.key===key&&raw.operation&&task.operation===raw.operation){
      task.controller.abort();lib.videoRequest=null;
    }
    return true;
  }
  if(op==='cache-size')return storage.cacheReview(lib);
  if(op==='cache-progress'||op==='stop-cache'){
    const task=lib.cleaning;
    if(!task?.token||task.token!==raw.token)return null;
    if(op==='stop-cache')task.stop=true;
    return {bytes:task.bytes,stopping:task.stop};
  }
  if(op==='clear-cache'){
    if(typeof raw.token!=='string'||raw.token.length!==36)fail();
    return storage.cacheReview(lib,raw.token);
  }
  if(op==='limits'){
    const {kib,pausePlaying,pauseStreaming}=raw;
    if(!Number.isInteger(kib)||kib<0||kib>1048576||typeof pausePlaying!=='boolean'||typeof pauseStreaming!=='boolean')fail();
    lib.limits={kib,pausePlaying,pauseStreaming};lib.save();return true;
  }
  if(op==='build-progress'||op==='cancel-import'){
    const task=lib.preparing;
    if(!task||task.id!==raw.operation)return null;
    if(op==='cancel-import'&&task.importing)task.controller.abort();
    return {done:task.done,total:task.total,rate:task.rate};
  }
  if(op==='import'||op==='publish'){
    if(lib.preparing)busy();
    const task={id:raw.operation,controller:new AbortController(),importing:op==='import',done:0,total:0,rate:0};
    lib.preparing=task;
    let began;
    const progress=(done,total)=>{
      began??=performance.now();
      Object.assign(task,{done,total,rate:Math.round(done*1000/Math.max(1,performance.now()-began))});
    };
    try{
      if(!task.importing)return await lib.publish(raw,progress);
      const selected=await io.pick(op,raw.folder===true);
      if(!selected||task.controller.signal.aborted)return null;
      if(lib.closed)fail();
      return await lib.draft(selected,rootId,progress,task.controller.signal);
    }catch(error){
      if(task.importing&&task.controller.signal.aborted)return null;
      throw error;
    }finally{lib.preparing=null;}
  }
  if(['add-root','art'].includes(op)){
    const selected=await io.pick(op,raw.folder===true);
    if(!selected)return null;
    if(lib.closed)fail();
    if(op==='art')return io.art(selected);
    return lib.addRoot(selected);
  }
  if(op==='test')return testDraft(lib,raw);
  if(op==='discard'){
    const d=lib.drafts.get(raw.draft);
    if(d?.busy)d.discard=true;else if(d)await lib.discard(raw.draft);
    return true;
  }
  const row=lib.rows.get(key);if(!row)fail();
  const h=row.envelope.header;
  if(op==='video-block')return require('./trailer.cjs').load(lib,row,key,raw.revision,raw.index,raw.operation);
  if(op==='audience'&&row.own){
    if(lib.jobs.has(key))busy();
    const {friends,groups,until}=raw;
    if(!Array.isArray(friends)||friends.length>256||friends.some(id=>!lib.s.groups.friend(id))||
      !Array.isArray(groups)||groups.length>64||groups.some(id=>!lib.s.groups.snapshot().items.some(g=>g.id===id))||
      !Number.isSafeInteger(until)||until!==0&&until<=Date.now())fail();
    const header={...h,revision:h.revision+1};
    const signature=require('../direct/identity.cjs').sign(lib.s.profile.root,['link-library-v1',header]);
    lib.commit(key,{...row,envelope:{header,signature},friends:[...new Set(friends)],groups:[...new Set(groups)],until,revoked:false});
    lib.network.notify();return true;
  }
  if(op==='favorite'){row.favorite=!row.favorite;lib.save();return true;}
  if(op==='revoke'&&row.own){lib.withdrawn(key);lib.network.notify();return true;}
  if(op==='share'&&!row.own&&row.current&&!row.revoked){
    if(!row.sharing&&lib.jobs.has(key))busy();
    row.sharing=!row.sharing;lib.save();
    await Promise.resolve().then(()=>lib.network.volunteer(row)).catch(()=>{});return true;
  }
  if(op==='cancel'&&row.task)return storage.cancel(lib,key,row);
  if(op==='pause'&&row.task){
    const job=lib.jobs.get(key);
    if(job&&!job.promise)busy();
    const task=row.task;
    row.task={...task,status:'paused',done:job?.done||0};
    try{lib.save();}catch(e){row.task=task;throw e;}
    job?.controller.abort();return true;
  }
  if(lib.running.has(key)||lib.jobs.has(key))busy();
  if(op==='resume'&&row.task&&!row.revoked){
    row.task.status='waiting';lib.save();return lib.start(key);
  }
  if(op==='estimate'&&raw.move===true&&row.current&&rootId!==row.rootId)return storage.estimateMove(lib,key,row,rootId);
  if(['estimate','install','repair'].includes(op)){
    if(row.revoked||row.until&&row.until<=Date.now())fail();
    if(op==='repair'&&!row.current)fail();
    const root=op==='repair'?row.rootId:rootId;
    if(!root||row.current&&root!==row.rootId||row.own&&root!==row.rootId)fail();
    await lib.root(root);
    if(op==='estimate'){
      if(!row.own&&!lib.network.link(h.publisher,row.device))return {download:h.bytes,required:h.bytes*2+32*1024**2};
      const p=await lib.prepare(row,root,lib.shutdown.signal);
      require('./install.cjs').checkLaunchPath(p.versions,p.build);
      const {download,required}=await plan(p.store,p.build,lib.shutdown.signal);return {download,required:required+32*1024**2};
    }
    if(lib.rows.get(key)!==row||lib.jobs.has(key))busy();
    row.task={status:'waiting',time:Date.now(),rootId:root,repair:op==='repair',buildId:h.buildId};lib.save();return lib.start(key);
  }
  if(!row.current)fail();
  const project=await lib.project(row.rootId,key);
  if(lib.rows.get(key)!==row||lib.closed||lib.jobs.has(key)||lib.running.has(key))busy();
  if(op==='reveal'){await io.reveal(await lifecycle.reveal(project.dir,row.current));return true;}
  if(op==='launch'){
    if(!row.current||!raw.buildId||row.current.buildId!==raw.buildId||row.current.version!==raw.version)
      throw Error('LIBRARY_VERSION_CHANGED');
    lib.running.set(key,true);
    try{await lifecycle.launch(project.dir,row.current,()=>lib.running.delete(key));}
    catch(error){lib.running.delete(key);throw error;}
    row.lastPlayed=Date.now();lib.save();lib.reconcileLoad();return true;
  }
  if(op==='verify')return {valid:!(await verifyInstallation(await lifecycle.reveal(project.dir,row.current),row.current.build,lib.shutdown.signal)).length};
  if(op==='rollback'&&row.previous){
    const folder=await lifecycle.reveal(project.dir,row.previous);
    if((await verifyInstallation(folder,row.previous.build,lib.shutdown.signal)).length)fail();
    if(lib.rows.get(key)!==row||lib.running.has(key)||lib.jobs.has(key))busy();
    lib.commit(key,{...row,previous:row.current,current:row.previous,sharing:false});return true;
  }
  if(op==='remove')return storage.remove(lib,key,row,project);
  if(op==='move'&&rootId!==row.rootId)return storage.move(lib,key,row,project,rootId);
  fail();
}
module.exports={command};
