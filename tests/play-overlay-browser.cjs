'use strict';
// Exercise the real panel DOM with a synthetic seat request and an isolated
// command queue. No desktop overlay, input device or profile is opened.
const assert=require('node:assert/strict');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {panelModel}=require('../src/play/overlay.cjs');
const {chromium}=require(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES?
  path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES,'playwright'):'playwright');

(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const errors=[];
    const page=await browser.newPage();
    const screenshot=async name=>{
      if(process.env.LINK_QA_PANEL_SCREENSHOT)await page.screenshot({animations:'disabled',path:'out/qa-rp/'+name+'.png'});
    };
    page.on('pageerror',err=>errors.push(err.message));
    await page.route(/^(http|https):/,r=>r.abort());
    await page.addInitScript(()=>{
      window.pending=[];
      window.gamePanel={subscribe:fn=>{window.render=fn;},act:async data=>{window.pending.push(data);return true;}};
    });
    const target=pathToFileURL(path.resolve(__dirname,'../src/play/overlay.html')).href;
    for(const en of [false,true])for(const [width,height] of [[360,340],[388,564]]){
      const guest=width===360;
      await page.setViewportSize({width,height});
      await page.goto(target);
      let active=false,added=0;
      const model=panelModel({
        launcher:guest?'guest':undefined,
        read:()=>({game:{phase:'local'},sharing:!guest,peers:[{peer:1,gameRole:guest?'guest':'host',
          phase:'watch',slot:0,request:{id:'local',slot:3,mode:'pad'}}]}),
        lobby:{roster:()=>({names:new Map([[1,'Player']]),friends:[],canInvite:!guest}),invite:()=>false},
        panelMarker:()=>active?{id:'local-recording',add:()=>{added++;return true;}}:null
      },'turn');
      const draw=()=>page.evaluate(m=>window.render(m),{...model.render(),en});
      await draw();
      const mark=page.locator('#mark');
      assert(await mark.isHidden());
      active=true;
      await draw();
      assert(await mark.isVisible());
      assert.equal(await mark.innerText(),en?'Add marker':'Добавить отметку');
      assert.match(await page.locator('#list').innerText(),/P3/);
      if(guest)assert.equal(await page.locator('#openRoom').innerText(),en?'View request in LINK':'Открыть заявку в LINK');
      if(!en&&guest)await screenshot('bench-panel');
      if(en)await mark.press('Enter');else await mark.click();
      await page.waitForFunction(()=>document.getElementById('mark').disabled);
      assert.equal(await mark.innerText(),en?'Marker added':'Отметка добавлена');
      const commands=await page.evaluate(()=>window.pending);
      assert.equal(commands.length,1);
      assert.deepEqual(commands[0],{op:'marker',id:model.render().marker});
      assert.equal(model.command(commands[0]),true);
      assert.equal(added,1);
      await page.locator('#panel').evaluate(panel=>Promise.all(panel.getAnimations().map(anim=>anim.finished)));
      assert(await page.evaluate(()=>{
        const rect=id=>document.querySelector(id).getBoundingClientRect();
        return document.body.scrollWidth<=innerWidth&&rect('#list').bottom<=rect('#markBar').top+1&&
          rect('#mark').bottom<=rect('footer').top&&rect('footer').bottom<=innerHeight+1;
      }));
      active=false;
      assert.equal(model.command(commands[0]),false);
      await draw();
      assert(await mark.isHidden());
      if(!guest){
        await page.locator('.requested button').click();
        assert.equal(await page.locator('#offer').innerText(),en?'Offer keys · P3':'Предложить клавиши · P3');
        assert.equal(await page.locator('.modes button').count(),3);
        assert.equal(await page.locator('.slots button').count(),8);
        assert.match(await page.locator('.mode-info').innerText(),/Отдельный контроллер|No extra controller/);
        assert(await page.locator('#offer').evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().right<=innerWidth));
        assert.equal(await page.evaluate(()=>window.pending.length),1);
        await page.locator('.slots button').last().click();
        await page.locator('#offer').click();
        const sent=await page.evaluate(()=>window.pending.at(-1));
        assert.deepEqual(sent,{op:'offer',id:model.render().players[0].id,mode:'actions',slot:8});
        await page.evaluate(m=>window.render(m),{...model.render(),en,higherPrivileges:true});
        assert.match(await page.locator('#list').innerText(),/без прав администратора|without administrator/);
        assert.equal(await page.locator('#list .row button.primary').count(),0);
        assert(await page.locator('#list .row button.danger').isVisible());
      }
    }
    for(const reduced of [false,true]){
      await page.emulateMedia({reducedMotion:reduced?'reduce':'no-preference'});
      await page.setViewportSize({width:1280,height:720});
      await page.goto(target);
      const state={game:{phase:'local'},sharing:true,peers:[{peer:1,gameRole:'host',phase:'watch',
        slot:0,xbox:true,seatRequests:true,commands:true,request:{id:'local',slot:2,mode:'both'}}]};
      const model=panelModel({read:()=>state,canType:()=>true,openRoom:()=>true,
        lobby:{roster:()=>({names:new Map([[1,'Player']]),friends:[],canInvite:true}),invite:()=>false}},'turn');
      await page.evaluate(m=>window.render(m),{...model.render(),en:reduced});
      const veil=page.locator('#veil');
      assert.deepEqual(await veil.boundingBox(),{x:0,y:0,width:1280,height:720});
      assert.equal(await veil.evaluate(v=>getComputedStyle(v).animationName),reduced?'none':'appear');
      await page.click('.requested button');
      const type=page.locator('#typePermission');
      assert.equal(await type.isChecked(),false);
      await type.evaluate(el=>{el.click();el.parentElement.click();});
      assert.equal(await type.isChecked(),false,'a script cannot opt into typing');
      await type.check();
      await page.evaluate(m=>window.render(m),{...model.render(),en:reduced,
        players:model.render().players.map(p=>({...p,responseMs:113}))});
      assert.equal(await type.isChecked(),true,'an RTT update leaves consent intact');
      await page.locator('.slots button').last().click();
      assert.equal(await type.isChecked(),false,'seat change clears typing consent');
      await type.check();
      const move=page.locator('#side');
      await move.click();
      await page.waitForFunction(()=>document.querySelector('#panel.left')?.getBoundingClientRect().right<innerWidth/2);
      assert(await type.isChecked());
      assert.match(await page.innerText('#details'),/XInput/);
      await page.click('#offer');
      assert.deepEqual(await page.evaluate(()=>window.pending.at(-1)),{
        op:'offer',id:model.render().players[0].id,mode:'both',slot:8,text:true});
      await page.mouse.click(1000,240);
      assert.deepEqual(await page.evaluate(()=>window.pending.at(-1)),{op:'close'});
    }
    for(const en of [false,true]){
      await page.goto(target);
      const state={game:{phase:'local'},sharing:true,peers:Array.from({length:7},(_,i)=>({
        gameRole:'host',peer:i,channel:'channel'+i,phase:'watch',slot:0,turns:i<6
      }))};
      const names=new Map((en?['Boris','Helen','Alex','Vera','Anna','Oliver','Alice']:
        ['Борис','Елена','Игорь','Вера','Анна','Олег','Алиса']).map((name,i)=>[i,name]));
      const model=panelModel({read:()=>state,allow:(peer,channel,allowed)=>{
        assert.equal(channel,'channel'+peer);
        state.peers[peer].allowed=allowed;return true;
      },openRoom:()=>true,lobby:{roster:()=>({names,friends:[],canInvite:true}),invite:()=>false}},'turn');
      const draw=()=>page.evaluate(m=>window.render(m),{...model.render(),en});
      await draw();
      const toggle=page.locator('#turnMode'),checks=page.locator('.turn-check');
      assert.equal(await toggle.innerText(),en?'Take turns':'Играть по очереди');
      await toggle.click();
      assert.equal(await checks.count(),6);
      assert.equal(await page.locator('#list .offer-turn').count(),0);
      assert.match(await page.innerText('.turn-guide'),/Ctrl \+ Shift \+ F8/);
      await checks.first().evaluate(input=>input.click());
      assert.equal(await page.evaluate(()=>window.pending.length),0);
      const change=async(i,allowed)=>{
        const id=model.render().players[i].id;
        await checks.nth(i).click();
        const sent=await page.evaluate(()=>window.pending.at(-1));
        assert.deepEqual(sent,{op:'allow',id,allowed});
        assert.equal(model.command(sent),true);
        await draw();
        assert.equal(await checks.nth(i).isChecked(),allowed);
      };
      await change(0,true);
      Object.assign(state.peers[0],{sharedTurn:true,grant:'g',slot:2,turnSlot:2,phase:'active',responseMs:32});
      await draw();
      assert.match(await page.innerText('.turn-person [data-phase=active]'),/Сейчас управляет|In control/);
      await change(1,true);
      await page.click('#invite');await page.click('#room');
      assert.equal(await toggle.getAttribute('aria-pressed'),'true');
      assert(await page.locator('#singleMode').isDisabled());
      assert.equal(await page.locator('#list .offer-turn').count(),0);
      for(const [width,height] of [[1280,720],[360,340],[320,460]]){
        if(width<1000){names.set(1,'Guest '+'x'.repeat(65));await draw();}
        await page.setViewportSize({width,height});
        assert(await page.evaluate(()=>{
          const el=document.querySelector('#list');
          return el.scrollWidth<=el.clientWidth+1&&el.clientHeight>0&&
            el.getBoundingClientRect().bottom<=document.querySelector('#details').getBoundingClientRect().top+1&&
            document.querySelector('footer').getBoundingClientRect().bottom<=innerHeight+1;
        }));
        await page.mouse.move(1,1);
        if(width===1280)await screenshot(en?'bench-panel-turns-en':'bench-panel-turns');
        else await screenshot('overlay-turns-'+(en?'en-':'ru-')+width);
      }
      await change(5,true);await change(5,false);
      await change(0,false);
      Object.assign(state.peers[0],{sharedTurn:false,grant:'',slot:0,phase:'watch'});
      await draw();await change(1,false);
      await page.click('#singleMode');
      assert.equal(await checks.count(),0);
      assert.equal(await page.locator('#list .offer-turn').count(),7);
    }
    for(const en of [false,true]){
      await page.goto(target);
      await page.setViewportSize({width:390,height:540});
      const p={gameRole:'host',peer:0,channel:'alpha',phase:'watch',slot:0,request:{mode:'pointer',slot:2,id:'request'}};
      const state={game:{phase:'local'},sharing:true,peers:[p],namedCursor:false,quickSeats:false};
      const offers=[];
      const model=panelModel({read:()=>state,canType:()=>true,lobby:{roster:()=>({names:new Map([[0,'Demo']]),friends:[],canInvite:false})},
        options:(named,quick)=>{state.namedCursor=named;state.quickSeats=quick;return true;},
        offer:(...args)=>{offers.push(args);return true;}},'turn');
      const show=()=>page.evaluate(model=>window.render(model),{...model.render(),en});
      await show();
      for(const i of [1,0]){
        await page.locator('.play-prefs input').nth(i).click();
        const cmd=await page.evaluate(()=>window.pending.pop());
        assert(model.command(cmd));
        await show();
      }
      assert(state.namedCursor&&state.quickSeats);
      p.suggested=3;
      await show();await page.click('.requested button');
      assert(model.command(await page.evaluate(()=>window.pending.pop())));
      assert.deepEqual(offers,[[0,'alpha','pointer',3,'request']]);
      Object.assign(p,{phase:'active',grant:'demo',mode:'pointer',slot:3,responseMs:38,request:null});
      await show();
      assert.equal(await page.innerText('.response-time'),en?'38 ms':'38 мс');
      assert(await page.evaluate(()=>document.querySelector('#list').scrollWidth<=document.querySelector('#list').clientWidth));
    }
    // RTT updates arrive between native pointer events. An actual request
    // replacement must, in contrast, invalidate the old consent surface.
    for(const en of [false,true]){
      await page.goto(target);
      const peers=Array.from({length:7},(_,i)=>({gameRole:'host',peer:i,channel:'demo'+i,
        phase:'watch',slot:0,turns:true,seatRequests:true,commands:true}));
      const names=new Map((en?['Liam','Helen','Alex','Vera','Anna','Oliver','Alice']:
        ['Лев','Елена','Игорь','Вера','Анна','Олег','Алиса']).map((name,i)=>[i,name]));
      const state={game:{phase:'local'},sharing:true,peers,namedCursor:true,quickSeats:true};
      const model=panelModel({read:()=>state,canType:()=>true,options:()=>true,openRoom:()=>true,allow:()=>true,
        lobby:{roster:()=>({names,friends:[],canInvite:true}),invite:()=>false}},'turn');
      const emit=()=>page.evaluate(model=>{
        model.players.forEach(p=>Object.freeze(p));
        window.render(Object.freeze(model));
      },{...model.render(),en});
      const active=peers.at(-1),button=page.locator('.row .danger');
      const press=async target=>{
        await target.focus();await target.hover();await page.mouse.down();
      };
      Object.assign(active,{phase:'active',slot:3,mode:'both',grant:'demo',responseMs:21});
      names.set(6,'Demo '+'X'.repeat(60));
      await page.setViewportSize({width:360,height:340});await emit();
      await press(button);
      const scroll=await page.evaluate(()=>{
        window.held=document.activeElement;
        return document.getElementById('list').scrollTop;
      });
      assert(scroll>0);
      for(const response of [137,186,null,22]){
        active.responseMs=response;
        await emit();
        assert(await page.evaluate(top=>window.held.isConnected&&document.activeElement===window.held&&
          document.getElementById('list').scrollTop===top,scroll),'RTT changed the focused target or scroll position');
        const delay=page.locator('.row[data-phase=active] .response-time');
        if(response===null)assert(await delay.isHidden());
        else assert.equal(await delay.innerText(),response+(en?' ms':' мс'));
      }
      await page.mouse.up();
      assert.deepEqual(await page.evaluate(()=>window.pending.splice(0)),[{op:'revoke',id:model.render().players.at(-1).id}]);
      Object.assign(active,{phase:'watch',slot:0,mode:null,grant:null,responseMs:null});
      Object.assign(peers[0],{request:{mode:'both',slot:2,id:'first'},suggested:2});
      names.set(6,en?'Alice':'Алиса');
      await page.setViewportSize({width:1280,height:720});await emit();
      await page.click('#invite');await page.click('#room');
      await page.mouse.move(1,1);
      await screenshot('overlay-host-'+(en?'en':'ru'));
      const instant=page.locator('.requested button');
      await press(instant);
      peers[0].request.id='replacement';
      await emit();await page.mouse.up();
      assert.deepEqual(await page.evaluate(()=>window.pending),[],'replacement request inherited the previous press');
      await press(instant);
      peers[0].responseMs=62;
      await emit();await page.mouse.up();
      assert.deepEqual(await page.evaluate(()=>window.pending.splice(0)),[
        {op:'offer',id:model.render().players[0].id,mode:'both',slot:2}]);
      state.quickSeats=false;
      peers[0].responseMs=null;
      await emit();await instant.click();
      await page.locator('#typePermission').check();
      await page.locator('.slots button').last().press('Enter');
      assert.equal(await page.evaluate(()=>document.activeElement.textContent),'P8');
      assert(!await page.locator('#typePermission').isChecked());
      await page.locator('#typePermission').check();
      await press(page.locator('#offer'));
      peers[0].channel='replacement';
      await emit();await page.mouse.up();
      assert.deepEqual(await page.evaluate(()=>window.pending),[],'replacement channel inherited typing permission');
      await instant.click();
      assert(!await page.locator('#typePermission').isChecked());
      await page.mouse.move(1,1);
      await screenshot('overlay-seat-'+(en?'en':'ru'));
      await page.click('#room');
      Object.assign(peers[1],{proposed:true,bid:'demo-bid'});
      await emit();await page.click('#turnMode');
      assert.equal(await page.locator('#list .row').count(),7,'a proposal must not duplicate a participant');
      await page.click('.game-proposal button');
      assert.deepEqual(await page.evaluate(()=>window.pending),[{op:'openRoom',id:model.render().players[1].id}]);
    }
    assert.deepEqual(errors,[]);
    console.log('PASS overlay RU/EN, 7 players, RTT during click, scroll, focus, consent, replaced request/channel, marker and layout');
  }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
