'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {desktopHelp,wizard}=require('../src/assistance/desktop.cjs');

function fixture(){
  const q={contact:{state:'idle',ticket:'local',peer:'one'},focus:true,busy:false,allow:true,events:[]};
  const command=desktopHelp({
    current:()=>q.contact,focused:()=>q.focus,busy:()=>q.busy,english:()=>false,
    launch:async open=>{q.events.push(open?'open':'probe');return open?'opened':q.missing?'unavailable':'available';},
    confirm:async opts=>{
      assert.equal(opts.defaultId,0);assert.equal(opts.cancelId,0);
      assert.match(opts.detail,/Завершите его/);q.events.push('review');q.change?.();
      return await q.allow;
    }
  });
  return {q,command};
}
test('assistance accepts no remote addresses, files, approval or shell command and only opens after local confirmation',async()=>{
  const {q,command}=fixture();
  for(const action of [null,undefined,{op:'receive'},['check'],'--assistance-open','help','receive x',false])assert.equal(await command(action),'unavailable');
  assert.deepEqual(q.events,[]);
  assert.equal(await command('check'),'available');assert.deepEqual(q.events,['probe']);
  q.allow=false;assert.equal(await command('receive'),'cancelled');assert(!q.events.includes('open'));
  q.allow=true;assert.equal(await command('give'),'opened');assert.deepEqual(q.events.slice(-3),['probe','review','open']);
  q.missing=true;assert.equal(await command('give'),'unavailable');assert.equal(q.events.at(-1),'probe');
});
test('stale call, replaced friend or device, broadcast, loss of focus and concurrent decisions cannot authorize a launch',async()=>{
  for(const change of [q=>q.contact=null,q=>q.contact.peer='two',q=>q.contact.ticket='next',q=>q.contact.state='open',q=>q.focus=false,q=>q.busy=true]){
    const {q,command}=fixture();
    q.change=()=>change(q);
    assert.equal(await command('receive'),'cancelled');assert(!q.events.includes('open'));
    q.contact=null;assert.notEqual(await command('give'),'opened');
  }
  const {q,command}=fixture(),permit=Promise.withResolvers();q.allow=permit.promise;
  const first=command('receive');await Promise.resolve();
  assert.equal(await command('give'),'busy');
  permit.resolve(false);assert.equal(await first,'cancelled');assert(!q.events.includes('open'));
});
test('wizard uses only one fixed switch and rejects malformed output',async()=>{
  for(const [open,answer,result] of [[false,'available','available'],[true,'opened','opened'],[true,'manual','manual'],[false,'opened','unavailable'],[true,'opened\nextra','unavailable']]){
    assert.equal(await wizard(open,async(file,args,opts)=>{
      assert(file.endsWith('link-play.exe'));assert.deepEqual(args,[open?'--assistance-open':'--assistance-check']);
      assert.equal(opts.shell,false);assert(opts.windowsHide);return {stdout:answer};
    }),result);
  }
  assert.equal(await wizard(true,async()=>{throw Error('missing');}),'unavailable');
});
