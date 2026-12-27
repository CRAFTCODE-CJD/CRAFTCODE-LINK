'use strict';
// Test child. Only the parent can drive the synthetic game or pass messages.
const assert=require('node:assert/strict');
const {DiagnosticsManager}=require('../src/diagnostic-reports/manager.cjs');
const {PlaySession}=require('../src/play/session.cjs');

if(require.main===module&&process.send){
  const [role,profile]=process.argv.slice(2);
  assert(['host','guest'].includes(role));
  const recorder=new DiagnosticsManager({profile,appVersion:'0.9.1'});
  const route={role,room:{},wire:{},link:{card:{id:'fixture',device:'test'}}};
  const out=[];
  let phase,applied=0;
  const game=new PlaySession({
    route:()=>route,
    changed:snapshot=>{
      phase=snapshot.peers[0]?.phase;
      recorder.observe({type:'play-status',snapshot});
    },
    send:(_peer,_channel,raw,fast)=>{out.push({raw,fast});return true;},
    open:()=>({write(){applied++;return true;},close(){}}),
  });
  process.on('disconnect',()=>{game.close();void recorder.close();});
  process.on('message',async ({op,packet})=>{
    switch(op){
      case 'start':
        assert.equal((await recorder.command({op})).phase,'recording');
        assert(game.bind('remote','lane'));
        game.discover('remote','lane');
        break;
      case 'probe':{
        const status=await recorder.command({op:'status'});
        assert.equal(status.phase,'recording');
        process.send({elapsed:status.elapsedMs});
        return;
      }
      case 'deliver':await game.receive('remote','lane',packet.raw,packet.fast);break;
      case 'offer':
        game.select({window:13});
        assert(game.offer('remote','lane','actions',2));
        break;
      case 'accept':assert(game.accept('remote',game.peers.get('remote').grant.id));break;
      case 'reply':game.sample('remote',game.peers.get('remote').grant.id,[0,0,0]);break;
      case 'export':
        assert.equal(phase,'active');
        assert.equal(applied,role==='host'?1:0);
        assert.equal((await recorder.command({op:'stop'})).phase,'ready');
        assert((await recorder.command({op:'export'})).exported);
        break;
      default:assert.fail('Unknown fixture command');
    }
    process.send({phase,packets:out.splice(0)});
  });
}
