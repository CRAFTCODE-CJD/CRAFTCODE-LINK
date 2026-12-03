'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {ChatStore}=require('../src/direct/chat-store.cjs');
const {PersonalChats,chatCommand}=require('../src/direct/personal-chats.cjs');
const {MATCH_LIMIT,SCAN_LIMIT,searchQuery,matchingExcerpt}=require('../src/direct/chat-search.cjs');

const id=()=>crypto.randomBytes(32).toString('hex');
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'link-chat-search-')),key=crypto.randomBytes(32);
  const protector={
    isEncryptionAvailable:()=>true,
    encryptString(text){
      const nonce=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,nonce);
      return Buffer.concat([nonce,cipher.update(text,'utf8'),cipher.final(),cipher.getAuthTag()]);
    },
    decryptString(payload){
      const dec=crypto.createDecipheriv('aes-256-gcm',key,payload.subarray(0,12));
      dec.setAuthTag(payload.subarray(-16));
      return Buffer.concat([dec.update(payload.subarray(12,-16)),dec.final()]).toString('utf8');
    }
  };
  const me={id:id(),device:id()},b={id:id(),device:id(),state:'friend',chatKey:id()},c={id:id(),device:id(),state:'friend',chatKey:id()};
  const friends=[b,c],blocked=new Set(),events=[];
  let linkReads=0;
  const s={me,profile:{friends},paused:false,contact:id=>friends.find(f=>f.id===id),blocked:id=>blocked.has(id),
    linksTo:()=>{linkReads++;return [];},update(){}};
  const store=new ChatStore(dir,protector),chats=new PersonalChats(s,store,event=>events.push(event));
  s.chats=chats;chats.open(me);
  t.after(async()=>{await chats.close();key.fill(0);fs.rmSync(dir,{recursive:true,force:true});});
  const cmd=(op,peer,fields={})=>chatCommand(s,{op,profileId:me.id,...(['chat-search','chat-history'].includes(op)?{profileDevice:me.device}:{}),...(peer?{id:peer.id}:{}),...fields});
  const search=(peer,query,before)=>cmd('chat-search',peer,{query,...(before?{before}:{})});
  const seqs=new Map();
  function incoming(peer,text,attachment,epoch=peer.chatKey){
    const sequence=(seqs.get(peer.device)||0)+1;seqs.set(peer.device,sequence);
    const message={id:crypto.randomUUID(),seq:sequence,text,attachment};
    assert.equal(store.receive(peer.id,epoch,peer.device,message,()=>true,true),'new');
    return message.id;
  }
  function outgoing(peer,text,delivered=true){
    const uid=crypto.randomUUID();assert(store.enqueue(peer.id,peer.chatKey,uid,text));
    if(delivered)assert(store.acknowledge(peer.id,peer.chatKey,uid,store.oldest(peer.id,peer.chatKey).seq));
    return uid;
  }
  return {s,store,chats,cmd,search,b,c,me,blocked,events,incoming,outgoing,linkReads:()=>linkReads};
}

test('local search returns bounded text snippets only from the active friendship, does not persist plaintext or mark reads',async t=>{
  const f=fixture(t),{s,store,me,b,c,cmd,search,incoming,outgoing}=f;
  const first=incoming(b,'Приватный план ЁЛКА [abc]_%');
  const old=incoming(b,'Старое дружеское сообщение ЁЛКА',undefined,'prior-epoch');
  const second=outgoing(b,'ПЛАН ёлка — встреча',false);
  const elsewhere=incoming(c,'Чужой чат ЁЛКА');
  const attachment=incoming(b,'Схема уровня',{name:'Arena-Étage.png',size:10,sha:'a'.repeat(64)});
  const digest=()=>crypto.createHash('sha256').update(fs.readFileSync(store.file)).digest('hex');
  const before=digest(),reads=f.linkReads();
  assert.deepEqual(search(b,'  ёлка  ').matches.map(m=>m.id),[second,first]);
  assert.deepEqual(search(b,'[abc]_%').matches.map(m=>m.id),[first]);
  assert.deepEqual(search(b,'e\u0301TAGE').matches.map(m=>m.id),[attachment]);
  assert.equal(search(b,'ёлка',elsewhere).matches.length,0);
  assert.equal(search(b,'ёлка',old).matches.length,0);
  assert.deepEqual(search(c,'ёлка').matches.map(m=>m.id),[elsewhere]);
  assert.equal(digest(),before);
  assert.equal(store.summary(b.id,b.chatKey).unread,2);
  assert.equal(f.linkReads(),reads);
  assert(!fs.readFileSync(store.file).includes(Buffer.from('Приватный план')));
  const matches=search(b,'ЁЛКА').matches;
  assert(matches.every(m=>Object.keys(m).sort().join(',')==='direction,id,text,time'));
  assert.deepEqual(matches.map(m=>m.direction),['out','in']);

  for(const query of [null,'',' '.repeat(3),'a'.repeat(257),'hidden\0term',{},1])assert.throws(()=>search(b,query));
  assert.throws(()=>search(b,'ёлка','malformed'));
  assert.throws(()=>cmd('chat-search',b,{query:'ёлка',limit:2000}));
  assert.throws(()=>chatCommand(s,{op:'chat-search',id:b.id,query:'ёлка'}));
  assert.throws(()=>chatCommand(s,{op:'chat-search',profileId:me.id,id:b.id,query:'ёлка'}));
  assert.throws(()=>cmd('chat-search',b,{query:'ёлка',profileDevice:id()}));
  assert.throws(()=>chatCommand(s,{op:'chat-search',profileId:c.id,id:b.id,query:'ёлка'}));
  assert.throws(()=>search({id:id()},'ёлка'));
  f.blocked.add(b.id);assert.throws(()=>search(b,'ёлка'));f.blocked.delete(b.id);
  b.state='request';assert.throws(()=>search(b,'ёлка'));b.state='friend';

  await f.chats.close();f.chats.open(me);
  assert.deepEqual(search(b,'ёлка').matches.map(m=>m.id),[second,first]);
  cmd('chat-clear',b);
  assert(f.events.some(e=>e.id===b.id&&e.cleared===true));
  assert.deepEqual(search(b,'ёлка'),{matches:[],nextBefore:null,scanned:0});
  assert.equal(cmd('chat-history',b,{around:first}).found,false);
  assert.deepEqual(search(c,'ёлка').matches.map(m=>m.id),[elsewhere]);
  s.me={id:me.id,device:id()};assert.throws(()=>search(c,'ёлка'));
  s.me={id:id(),device:id()};assert.throws(()=>search(c,'ёлка'));
  s.me=me;
});

test('bounded cursor pages cross dense and sparse older history without duplicate or skipped matches',t=>{
  const {b,search,incoming,outgoing}=fixture(t),rare=[],dense=[];
  for(let n=0;n<3;n++)rare.push(incoming(b,'Unique older token '+n));
  for(let n=0;n<SCAN_LIMIT*2+10;n++)incoming(b,'An unrelated example '+n);
  for(let n=0;n<MATCH_LIMIT*2+7;n++)dense.push(outgoing(b,'Dense result '+n));
  function collect(query){
    const found=[],batches=[];
    let before;
    do{
      const result=search(b,query,before);batches.push(result);
      assert(result.scanned<=SCAN_LIMIT);
      assert(result.matches.length<=MATCH_LIMIT);
      assert(result.matches.every(m=>m.text.length<=242));
      found.push(...result.matches.map(m=>m.id));
      if(result.nextBefore)assert.notEqual(result.nextBefore,before);
      before=result.nextBefore;
    }while(before&&batches.length<20);
    assert.equal(before,null);assert.equal(new Set(found).size,found.length);
    return {found,batches};
  }
  const sparse=collect('older token');
  assert.equal(sparse.batches[0].matches.length,0);
  assert.equal(sparse.batches[0].scanned,SCAN_LIMIT);
  assert(sparse.batches[0].nextBefore);
  assert.deepEqual(sparse.found,rare.reverse());
  const frequent=collect('dense');
  assert.equal(frequent.batches[0].matches.length,MATCH_LIMIT);
  assert.equal(frequent.batches[0].scanned,MATCH_LIMIT);
  assert.deepEqual(frequent.found,dense.reverse());
  assert.deepEqual(collect('nothing like this').found,[]);
});

test('opening a search result loads its bounded context and navigates to older, newer and latest without crossing dialogs',t=>{
  const {b,c,cmd,incoming,s}=fixture(t),rows=[];
  for(let n=0;n<270;n++)rows.push(incoming(b,'Stored '+n));
  const other=incoming(c,'Stored elsewhere');
  const result=cmd('chat-history',b,{around:rows[100]});
  assert(result.found&&result.hasMore&&result.hasLater);
  assert.equal(result.messages.length,128);
  assert.deepEqual(result.messages.map(m=>m.id),rows.slice(37,165));
  const before=cmd('chat-history',b,{before:result.messages[0].id});
  assert(!before.hasMore&&before.hasLater);
  assert.deepEqual(before.messages.map(m=>m.id),rows.slice(0,37));
  const after=cmd('chat-history',b,{after:result.messages.at(-1).id});
  assert(after.hasMore&&!after.hasLater);
  assert.deepEqual(after.messages.map(m=>m.id),rows.slice(165));
  const latest=cmd('chat-history',b);
  assert(!latest.hasLater&&latest.hasMore);
  assert.deepEqual(latest.messages.map(m=>m.id),rows.slice(-128));
  assert.equal(cmd('chat-history',b,{around:other}).found,false);
  assert.deepEqual(cmd('chat-history',b,{after:other}).messages,[]);
  assert.throws(()=>cmd('chat-history',b,{around:rows[100],before:rows[99]}));
  assert.throws(()=>chatCommand(s,{op:'chat-history',id:b.id,around:rows[100]}));
  assert.throws(()=>cmd('chat-history',b,{around:'invalid'}));
});

test('bounded snippets preserve Unicode case matches and do not split surrogate pairs',()=>{
  const text='İ'.repeat(100)+'😀'.repeat(80)+'Метка вокруг фразы '+'😀'.repeat(150);
  const snippet=matchingExcerpt({text},searchQuery('МЕТКА'));
  assert(snippet.includes('Метка'));assert(snippet.length<=242);
  assert(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(snippet));
});
