'use strict';
// Start with node tests/assistance-window.cjs --board. The only visible
// windows belong to this isolated process. No desktop or OS input events.
const assert=require('node:assert/strict');
const {setTimeout:delay}=require('node:timers/promises');
const {app,BrowserWindow,session}=require('electron');
const {showBoard,foreground}=require('../src/assistance/window.cjs');
const {boardController}=require('../src/assistance/controller.cjs');
const {call}=require('./assistance-call.cjs');

async function until(label,check){
  const end=performance.now()+4000;
  while(!await check()){
    assert(performance.now()<end,'Deadline for '+label);
    await delay(15);
  }
}

function controller(service,lang,show){
  const c=boardController({current:()=>service.board,lang,notify:()=>{},show});
  const status=()=>c.command({op:'status'});
  return {c,status,action:(op,ticket=status().ticket)=>c.command({op,ticket})};
}

// These clicks enter only the focused, sandboxed child WebContents.
async function click(child,id){
  const wc=child.webContents;
  const target=await wc.executeJavaScript(`(()=>{
    const node=document.getElementById(${JSON.stringify(id)});
    if(!node||node.disabled||!node.checkVisibility())return null;
    const rect=node.getBoundingClientRect();
    const x=Math.floor(rect.left+rect.width/2),y=Math.floor(rect.top+rect.height/2);
    return node.contains(document.elementFromPoint(x,y))?{x,y}:null;
  })()`);
  assert(target,'Button unavailable '+id);
  assert(foreground(child));
  for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,...target,button:'left',clickCount:1});
}

async function run(){
  assert(process.env.LINK_ASSIST_QA&&app.getPath('userData')===process.env.LINK_ASSIST_QA);
  const ses=session.fromPartition('link-board-room-qa',{cache:false});
  assert(!ses.isPersistent());
  ses.setPermissionCheckHandler(()=>false);
  ses.setPermissionRequestHandler((_wc,_permission,reply)=>reply(false));
  ses.webRequest.onBeforeRequest((request,reply)=>reply({cancel:!request.url.startsWith('data:text/html')}));
  const parent=new BrowserWindow({show:false,width:360,height:160,autoHideMenuBar:true,
    webPreferences:{session:ses,sandbox:true,contextIsolation:true,nodeIntegration:false,devTools:false}});
  const cleanup=[];
  try{
    const {a,b,controllers}=await call({after:fn=>cleanup.push(fn)});
    const wire=b.roomControlRoute('host').wire;
    await parent.loadURL('data:text/html,'+encodeURIComponent('<title>LINK QA</title><p>LINK board test</p>'));
    parent.show();
    let stale,lang,peer;
    const local=controller(a,()=>lang,args=>showBoard(parent,args));
    const remote=controller(b,()=>lang==='ru'?'en':'ru',({message})=>{
      const sheet=peer;
      sheet.send=(op,...args)=>message(op,sheet.last?.revision??0,...args);
      return {focused:()=>true,close:()=>{sheet.closed=true;},paint:state=>{sheet.last=state;}};
    });
    controllers.set(a,local.c);
    controllers.set(b,remote.c);
    for(const [owner,locale,finish] of [
      [true,'ru','blur'],[false,'ru','stop'],[true,'en','escape'],[false,'en','minimize']
    ]){
      // Simulate the user returning to our own test room between sessions.
      // Closing a child does not guarantee focus goes back to the owner.
      if(stale)parent.focus();
      await until('QA parent focus',()=>foreground(parent));
      lang=locale;
      peer={};
      const [host,helper]=owner?[local,remote]:[remote,local];
      assert.equal(host.action('invite').state,'outgoing');
      if(!owner)peer.send('ready');
      await until('offer',()=>helper.status().state==='incoming');
      assert.equal(helper.action('join').state,'incoming');
      if(owner)peer.send('ready');
      const [child]=parent.getChildWindows();
      assert(child&&child.getParentWindow()===parent);
      const wc=child.webContents;
      assert(!wc.session.isPersistent()&&wc.session!==ses);
      const read=js=>wc.executeJavaScript(js);
      const phase=name=>until(name,async()=>{
        assert(!child.isDestroyed(),'Board closed while waiting for '+name);
        return peer.last?.phase===name&&await read('document.body.dataset.phase')===name;
      });
      await phase('awaiting-peer');
      assert.equal(await read('document.documentElement.lang'),lang);
      assert(await read('document.getElementById("work").hidden && !window.require && !window.process'));
      assert.equal(peer.last.document,null);
      if(owner)peer.send('accept');else await click(child,'accept');
      await phase('awaiting-owner');
      assert(await read('document.getElementById("work").hidden'));
      assert.equal(peer.last.document,null);
      if(owner)await click(child,'confirm');else peer.send('confirm');
      await phase('agreed');
      const ticket=local.status().ticket;
      if(stale)stale('line',2);
      assert.equal(await read('document.getElementById("line1").lastElementChild.textContent'),'');
      assert.equal(peer.last.document.lines[1],'');
      assert.equal(peer.last.document.point,null);
      assert.equal(peer.last.document.selected,null);
      if(owner){
        peer.send('line',1);
        peer.send('append','Тест');
        peer.send('point',50,60);
        await until('visible edits',()=>read('document.getElementById("coordinates").textContent==="50 × 60"'));
        assert.equal(await read('document.getElementById("line1").lastElementChild.textContent'),'Тест');
      }else{
        await click(child,'line1');
        await until('line selection',()=>read('!document.getElementById("text").disabled'));
        await click(child,'text');
        assert(await read('document.activeElement.id==="text"'));
        await wc.insertText('Example');
        await click(child,'append');
        await until('peer text',()=>peer.last.document.lines[1]==='Example');
        await click(child,'point');
        await until('peer marker',()=>peer.last.document.point);
        const {x,y}=peer.last.document.point;
        assert(Math.abs(x-512)<5&&Math.abs(y-128)<5);
      }
      stale=peer.send;
      assert(foreground(child));
      let stateOnBlur;
      if(finish==='blur'){
        child.once('blur',()=>{stateOnBlur=local.status().state;});
        parent.focus();
      }
      if(finish==='minimize')child.minimize();
      if(finish==='stop')await click(child,'stop');
      if(finish==='escape')wc.sendInputEvent({type:'keyDown',keyCode:'Escape'});
      await until('revocation',()=>child.isDestroyed()&&peer.closed&&
        local.status().state==='idle'&&remote.status().state==='idle');
      if(finish==='blur')assert.equal(stateOnBlur,'idle','Revoke in blur callback');
      assert(!wire.destroyed,'Call ended with board');
      assert.equal(b.roomControlRoute('host').wire,wire);
      await until('child WebContents destroyed',()=>wc.isDestroyed());
      assert.equal(local.action(owner?'invite':'join',ticket).state,'unavailable');
      assert.equal(parent.getChildWindows().length,0);
      console.log('PASS LINK board',owner?'owner':'helper',lang,finish,'edits and revocation');
    }
  }finally{
    try{for(const fn of cleanup)await fn();}
    finally{if(!parent.isDestroyed())parent.destroy();}
  }
}
app.on('window-all-closed',()=>{});
app.whenReady().then(run).then(()=>app.exit(0),error=>{
  console.error('Board QA failed',error.name,error.message,error.stack?.match(/assistance-board-window\.cjs:\d+:\d+/)?.[0]);
  app.exit(1);
});
