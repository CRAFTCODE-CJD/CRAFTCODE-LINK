'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const os=require('node:os');
const {createHash}=require('node:crypto');
const {adapterSetup}=require('../src/play/adapter-setup.cjs');

const viiper=Buffer.from('MZmock VIIPER image');
const usbip=Buffer.from('MZmock USBip setup');
function release(name,bytes){
  return {name,url:'https://github.com/example/releases/download/v1/'+name,
    sha:createHash('sha256').update(bytes).digest('hex'),size:bytes.length};
}
const catalog={viiper:release('viiper.exe',viiper),usbip:release('USBip.exe',usbip)};
const first=catalog.viiper.url,second=catalog.usbip.url;
const cdn='https://release-assets.githubusercontent.com/payload';

async function fixture(t,overrides={},withKit=false){
  const local=await fs.mkdtemp(path.join(os.tmpdir(),'link play (mock)-'));
  t.after(()=>fs.rm(local,{recursive:true,force:true,maxRetries:4,retryDelay:100}));
  const dir=path.join(local,'CRAFTCODE LINK Playtest','Play','VIIPER');
  const file=path.join(dir,'viiper.exe');
  const kit=withKit?path.join(local,'resources','gamepad'):undefined;
  if(kit){
    await fs.mkdir(kit,{recursive:true});
    for(const [name,bytes] of [[catalog.viiper.name,viiper],[catalog.usbip.name,usbip]])await fs.writeFile(path.join(kit,name),bytes);
  }
  const state={local,dir,file,kit,driver:'missing',exit:0,allowed:true,os:[],requests:[],progress:[],opened:[]};
  const manager=adapterSetup({
    kit,
    openExternal:async page=>{state.opened.push(page);},
    progress:(done,total)=>state.progress.push([done,total]),
    allowInstall:async()=>state.allowed
  },{
    local,catalog,available:()=>true,
    async execute(exe,args,opts){
      state.os.push({exe,args,windowsHide:opts.windowsHide,shell:opts.shell});
      if(args[0]==='--usbip-check')return {stdout:state.driver+'\r\n'};
      state.installer=opts.env.LINK_USBIP_INSTALLER;
      state.image=await fs.readFile(state.installer);
      if(state.exit)throw Object.assign(Error('mock'),{code:state.exit});
      state.driver='ready';
      return {stdout:''};
    },
    async fetcher(url,opts){
      state.requests.push({url,opts});
      if(url===first)return new Response(viiper);
      if(url===second)return Response.redirect(cdn);
      if(url===cdn)return new Response(usbip);
      throw Error('unexpected download');
    },
    ...overrides
  });
  return Object.assign(state,manager);
}

test('local kit uses the pinned stage, no network and the same locked driver wizard',async t=>{
  const trial=await fixture(t,{},true);
  assert.equal((await trial.run('check')).state,'missing');
  trial.allowed=false;
  assert.equal((await trial.run('install')).state,'cancelled');
  assert.equal(trial.installer,undefined);
  trial.allowed=true;
  assert.equal((await trial.run('install')).state,'ready');
  assert.deepEqual(trial.image,usbip);
  // receiveInstaller resolves the cache to its canonical Windows name.
  // TEMP can contain an 8.3 alias or different casing on hosted runners.
  const relative=path.relative(await fs.realpath(trial.dir),trial.installer).split(path.sep);
  assert.equal(relative.length,3);
  assert.equal(relative[0],'downloads');
  assert.match(relative[1],/^install-[A-Za-z0-9]{6}$/);
  assert.equal(relative[2],catalog.usbip.name);
  assert.match(trial.os.find(i=>i.args[0]!=='--usbip-check').args.at(-1),/Get-AuthenticodeSignature/);
  assert.deepEqual(await fs.readFile(trial.file),viiper);
  await assert.rejects(fs.stat(trial.installer),{code:'ENOENT'});
  assert.equal((await trial.run('remove')).state,'removed');
  assert.deepEqual(await fs.readFile(path.join(trial.kit,catalog.viiper.name)),viiper);
  assert.deepEqual(await fs.readFile(path.join(trial.kit,catalog.usbip.name)),usbip);
  assert.equal(trial.requests.length,0);
});

test('a tampered, missing or linked kit file cannot trigger UAC or fallback downloads',async t=>{
  for(const name of [catalog.usbip.name,catalog.viiper.name]){
    for(const failure of ['digest','missing','link']){
      const trial=await fixture(t,{},true),file=path.join(trial.kit,name);
      if(failure==='digest'){
        const bytes=await fs.readFile(file);bytes[3]^=1;await fs.writeFile(file,bytes);
      }else if(failure==='link')await fs.link(file,path.join(trial.local,'other'));
      else await fs.unlink(file);
      assert.equal((await trial.run('install')).state,'untrusted');
      assert.equal(trial.requests.length,0);assert.equal(trial.installer,undefined);
      await assert.rejects(fs.stat(trial.file),{code:'ENOENT'});
    }
  }
});

test('inspection stays read-only and refuses unknown actions, probes or platforms',async t=>{
  const trial=await fixture(t);
  for(const action of ['delete','install /silent',{action:'install',url:'file:///fake'},null]){
    assert.equal((await trial.run(action)).state,'error');
  }
  assert.equal(trial.os.length,0);
  assert.deepEqual(await trial.run('check'),{state:'missing',viiper:'missing',usbip:'missing'});
  assert.deepEqual(trial.os[0].args,['--usbip-check']);
  assert.equal(path.basename(trial.os[0].exe),'link-play.exe');
  trial.driver='ready\nunexpected';
  assert.equal((await trial.run('install')).state,'error');
  trial.driver='untrusted';
  assert.equal((await trial.run('repair')).state,'untrusted');
  assert.equal(trial.requests.length,0);
  assert.deepEqual(await fs.readdir(trial.local),[]);
  const unsupported=await fixture(t,{available:()=>false});
  assert.equal((await unsupported.run('install')).state,'unsupported');
  assert.equal(unsupported.os.length,0);
});

test('one visible installer, verified bytes, explicit progress, fresh probe and no repeated setup',async t=>{
  const trial=await fixture(t);
  assert.deepEqual(await trial.run('install'),{state:'ready',viiper:'ready',usbip:'ready'});
  assert.deepEqual(trial.requests.map(r=>r.url),[first,second,cdn]);
  for(const {opts} of trial.requests){
    assert.equal(opts.redirect,'manual');
    assert.equal(opts.credentials,'omit');
  }
  assert.deepEqual(trial.progress[0],[0,viiper.length+usbip.length]);
  assert.deepEqual(trial.progress.at(-1),[viiper.length+usbip.length,viiper.length+usbip.length]);
  assert.equal(trial.os.length,3);
  const {exe,args,windowsHide,shell}=trial.os[1],script=args.at(-1);
  assert.equal(path.basename(exe),'powershell.exe');
  assert.equal(windowsHide,true);assert.equal(shell,false);
  assert.match(script,/Get-AuthenticodeSignature -LiteralPath/);
  assert.match(script,/9AC56B6C76141395D74FFF6652818376E80B9C95/);
  assert.match(script,/38cad6d4432b52d5bb9409d9ad03b72fdffc4ada4cd3a48fbeca1a2752a8518a/);
  assert.match(script,/Start-Process .*?-Verb RunAs -WindowStyle Normal/);
  assert.match(script,/CurrentVersion\\Uninstall/);
  assert.match(script,/\/NORESTART/);
  assert.doesNotMatch(script,/silent|certutil|bcdedit|pnputil|ExecutionPolicy/i);
  assert.equal(script.includes(trial.local),false);
  assert.deepEqual(trial.image,usbip);
  await assert.rejects(fs.stat(trial.installer),{code:'ENOENT'});
  assert.deepEqual(await fs.readFile(trial.file),viiper);
  assert.deepEqual(await fs.readdir(trial.dir),['viiper.exe']);
  assert.equal((await trial.run('install')).state,'ready');
  assert.equal((await trial.run('repair')).state,'ready');
  assert.equal(trial.requests.length,3);
  assert.equal(trial.os.filter(item=>item.args[0]!=='--usbip-check').length,1);
});

test('repair replaces the private corrupted component only and removal leaves shared software alone',async t=>{
  const trial=await fixture(t);
  trial.driver='ready';
  await fs.mkdir(trial.dir,{recursive:true});
  await fs.writeFile(trial.file,Buffer.alloc(viiper.length));
  const other=path.join(trial.dir,'private.txt');
  await fs.writeFile(other,'keep');
  assert.equal((await trial.run('install')).state,'untrusted');
  assert.equal(trial.requests.length,0);
  assert.equal((await trial.run('repair')).state,'ready');
  assert.deepEqual(trial.requests.map(r=>r.url),[first]);
  assert.deepEqual(await fs.readFile(trial.file),viiper);
  assert.deepEqual(await trial.run('remove'),{state:'removed',viiper:'missing',usbip:'ready'});
  assert.equal((await trial.run('remove')).state,'removed');
  assert.deepEqual(await fs.readdir(trial.dir),['private.txt']);
  assert.equal(await fs.readFile(other,'utf8'),'keep');
  assert.equal(trial.os.every(item=>item.args[0]==='--usbip-check'),true);
  assert.deepEqual(trial.opened,[]);
  assert.equal((await trial.run('apps')).state,'apps');
  assert.deepEqual(trial.opened,['ms-settings:appsfeatures']);
});

test('no installation after consent is withdrawn, a stale registration, UAC rejection or setup failure',async t=>{
  for(const [exit,expected] of [[false,'cancelled'],[21,'untrusted'],[23,'cancelled'],[24,'setup']]){
    const trial=await fixture(t);
    if(exit===false)trial.allowed=false;
    else trial.exit=exit;
    assert.equal((await trial.run('install')).state,expected);
    assert.deepEqual(await fs.readdir(trial.dir),[]);
    assert.equal(trial.os.length,exit===false?1:2);
  }
  const trial=await fixture(t);
  trial.exit=22;
  assert.deepEqual(await trial.run('install'),{state:'restart',usbip:'missing',viiper:'ready'});
  assert.deepEqual(await fs.readFile(trial.file),viiper);
});

test('cancel retries a pending Windows delete without clearing files left by another writer',async t=>{
  const trial=await fixture(t);
  const cache=path.join(trial.dir,'downloads'),other=path.join(cache,'other.txt');
  trial.allowed=false;
  const rmdir=fs.rmdir;
  let pending=true,write=false;
  const intercept=t.mock.method(fs,'rmdir',async function(dir,...args){
    if(dir===cache&&pending){
      pending=false;
      if(write)await fs.writeFile(other,'keep',{flag:'wx'});
      throw Object.assign(Error('pending child'),{code:'ENOTEMPTY'});
    }
    return rmdir(dir,...args);
  });
  assert.equal((await trial.run('install')).state,'cancelled');
  assert.equal(pending,false);
  assert.deepEqual(await fs.readdir(trial.dir),[]);
  pending=true;write=true;
  assert.equal((await trial.run('install')).state,'cancelled');
  assert.equal(await fs.readFile(other,'utf8'),'keep');
  intercept.mock.restore();
});

test('a tampered image or disallowed redirect never opens a wizard or commits either file',async t=>{
  for(const malicious of [
    ()=>new Response(Buffer.from('MZmock USBip fake!')),
    ()=>new Response(Buffer.alloc(usbip.length+1)),
    ()=>Response.redirect('https://release-assets.githubusercontent.com@host.invalid/payload'),
    ()=>Response.redirect('http://release-assets.githubusercontent.com/payload'),
    ()=>Response.redirect(cdn+'#fragment')
  ]){
    const trial=await fixture(t,{fetcher:async url=>url===first?new Response(viiper):malicious()});
    assert.equal((await trial.run('install')).state,'untrusted');
    assert.equal(trial.os.length,1);
    assert.deepEqual(await fs.readdir(trial.dir),[]);
  }
});

test('a partial download resumes with a byte range and a second request cannot overlap setup',async t=>{
  const ranges=[];
  const trial=await fixture(t,{fetcher:async(_url,{headers})=>{
    ranges.push(headers.Range);
    if(ranges.length===1)return new Response(viiper.subarray(0,4));
    return new Response(viiper.subarray(4),{status:206,headers:{'Content-Range':'bytes 4-'+(viiper.length-1)+'/'+viiper.length}});
  }});
  trial.driver='ready';
  const task=trial.run('install');
  assert.equal(trial.busy(),true);
  assert.equal((await trial.run('remove')).state,'busy');
  assert.equal((await task).state,'download');
  assert.equal(trial.busy(),false);
  assert.equal((await trial.run('install')).state,'ready');
  assert.deepEqual(ranges,[undefined,'bytes=4-']);
  assert.deepEqual(await fs.readdir(trial.dir),['viiper.exe']);
});

test('profile change aborts network work and discards all staged and partial bytes',async t=>{
  const gate=Promise.withResolvers();
  const trial=await fixture(t,{fetcher:async url=>{
    if(url===first)return new Response(viiper);
    return new Response(new ReadableStream({start(controller){
      controller.enqueue(usbip.subarray(0,5));
      gate.resolve();
    }}));
  }});
  const task=trial.run('install');
  await gate.promise;
  trial.cancel();
  assert.equal((await task).state,'cancelled');
  assert.equal(trial.os.length,1);
  assert.deepEqual(await fs.readdir(trial.dir),[]);
});

test('junctions and hard links never permit installation, repair or removal outside the private folder',async t=>{
  const trial=await fixture(t);
  trial.driver='ready';
  const outside=path.join(trial.local,'outside');
  await fs.mkdir(outside);
  const original=path.join(outside,'viiper.exe');
  await fs.writeFile(original,viiper);
  await fs.mkdir(path.dirname(trial.dir),{recursive:true});
  await fs.symlink(outside,trial.dir,process.platform==='win32'?'junction':'dir');
  for(const action of ['check','install','repair','remove'])assert.equal((await trial.run(action)).state,'untrusted');
  await fs.unlink(trial.dir);
  await fs.mkdir(trial.dir);
  await fs.link(original,trial.file);
  for(const action of ['check','install','repair','remove'])assert.equal((await trial.run(action)).state,'untrusted');
  assert.equal(trial.requests.length,0);
  assert.deepEqual(await fs.readFile(original),viiper);
});

test('only explicit removal clears stale launch credentials and verified stages, without recursion',async t=>{
  const trial=await fixture(t);
  const config=id=>path.join(trial.dir,'.session-'+id,'VIIPER');
  const key=id=>path.join(config(id),'viiper.key.txt');
  const stage=path.join(trial.dir,'downloads','install-Wx088p');
  const secret='abcd'.repeat(16);
  for(const id of ['123','456','789','other'])await fs.mkdir(config(id),{recursive:true});
  await fs.writeFile(key('123'),secret);
  await fs.writeFile(key('other'),secret);
  await fs.writeFile(key('456'),'not a key');
  await fs.link(key('other'),key('789'));
  const outside=path.join(trial.local,'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside,'viiper.key.txt'),secret);
  await fs.mkdir(path.dirname(config('321')));
  await fs.symlink(outside,config('321'),process.platform==='win32'?'junction':'dir');
  await fs.mkdir(stage,{recursive:true});
  await fs.writeFile(path.join(stage,catalog.usbip.name),usbip);
  await fs.writeFile(path.join(stage,'keep.txt'),'personal file');
  await trial.run('check');
  assert.equal(await fs.readFile(key('123'),'utf8'),secret);
  assert.equal((await trial.run('remove')).state,'removed');
  await assert.rejects(fs.stat(path.dirname(config('123'))),{code:'ENOENT'});
  assert.deepEqual(await fs.readdir(stage),['keep.txt']);
  assert.equal(await fs.readFile(key('456'),'utf8'),'not a key');
  for(const id of ['other','789','321'])assert.equal(await fs.readFile(key(id),'utf8'),secret);
});

test('consent revocation also blocks copying VIIPER with an already installed driver',async t=>{
  const trial=await fixture(t);
  trial.driver='ready';trial.allowed=false;
  assert.equal((await trial.run('install')).state,'cancelled');
  assert.equal(trial.os.length,1);
  assert.deepEqual(await fs.readdir(trial.dir),[]);
});
