import assert from 'node:assert/strict';
import test from 'node:test';
import {connectionStatus,contactConnectionNotice,paintConnectionStatus} from '../src/renderer/connection-status.mjs';

const friend=(fields={})=>({state:'friend',online:false,...fields});
const data=fields=>({me:{id:'local'},dht:true,discovery:'ready',lan:'',privacy:{status:'online'},friends:[friend()],...fields});

test('discovery service replies never mark a friend connected',()=>{
  const people=[friend(),friend(),{state:'invited',online:true}];
  const status=connectionStatus(data({friends:people}));
  assert.equal(status.paths[0].state,'ready');
  assert.equal(status.searchReady,true);
  assert.equal(status.connected,0);
  assert.equal(status.total,2);
  assert.equal(status.attention,true);
  assert.equal(status.action.target,null);
  assert.equal(contactConnectionNotice(people[0],status).state,'unconfirmed');
  assert.equal(contactConnectionNotice(people[2],status),null);
  assert(status.next.some(text=>text.includes('не подтверждает')));
});

test('existing contact presence and local network remain independent of internet search',()=>{
  const visible=friend({online:true,connectionIssue:'timeout'});
  const unavailable=friend();
  const status=connectionStatus(data({friends:[visible,unavailable],lan:'Selected LAN',lanReady:true}),{systemOnline:false});
  assert.deepEqual(status.paths.map(p=>[p.name,p.state]),[['internet','offline'],['lan','ready']]);
  assert.equal(status.connected,1);
  assert.equal(status.searchReady,true);
  assert.equal(contactConnectionNotice(visible,status),null);
  assert.equal(contactConnectionNotice(unavailable,status).state,'unconfirmed');
  const failed=connectionStatus(data({friends:[visible],discovery:'retry'}));
  assert.equal(failed.connected,1);
  assert.equal(failed.searchReady,false);
  assert.equal(failed.attention,true,'show impaired discovery without claiming established contacts are offline');
  assert.equal(connectionStatus(data({friends:[visible]})).attention,false);
});

test('disabled, invisible, strict and paused policies never offer an implicit network change',()=>{
  const disconnected=friend({connectionIssue:'nat'});
  const cases=[
    [data({dht:false,lan:'',friends:[disconnected]}),{},'off','directDht'],
    [data({privacy:{status:'invisible'},friends:[disconnected]}),{},'invisible','directStatus'],
    [data({friends:[disconnected]}),{strict:true},'strict','strictProxy']
  ];
  for(const [profile,options,mode,target] of cases){
    const status=connectionStatus(profile,options);
    assert.equal(status.mode,mode);
    assert.equal(status.searchReady,false);
    assert.equal(status.connected,0);
    assert.equal(status.action.target,target);
    assert.equal(contactConnectionNotice(disconnected,status).state,mode==='off'?'off':'paused');
  }
  assert.equal(connectionStatus(data({paused:true})).action,null);
  assert.equal(connectionStatus({}).action,null);
});

test('last dial results belong to the relevant disconnected friend and not their presence',()=>{
  const people=['double-nat','nat','timeout','not-found','unavailable',null].map(connectionIssue=>friend({connectionIssue}));
  const status=connectionStatus(data({friends:people}));
  assert.equal(status.connected,0);
  const notices=people.map(person=>contactConnectionNotice(person,status));
  assert.deepEqual(notices.map(n=>n.state),['issue','issue','issue','issue','issue','unconfirmed']);
  assert.equal(notices[0].label,'Прямая связь ограничена обеими сетями');
  assert.equal(notices[1].label,'Прямая связь ограничена сетью');
  assert.equal(notices[2].label,'Истекло время подключения');
  assert.equal(notices[3].label,'Контакт пока не найден');
  assert.equal(notices[4].label,'Последняя попытка не удалась');
  assert(notices[0].detail.includes('не подтверждает'));
  assert.equal(contactConnectionNotice(people[0],connectionStatus(data({discovery:'connecting'}))).state,'waiting');
  assert.equal(contactConnectionNotice(people[0],connectionStatus(data({dht:false,lan:'Demo LAN',lanReady:true}))).state,'unconfirmed');
});

test('configured fallback discovery is separate from direct connection results',()=>{
  const profile=data({discovery:'retry',relay:{configured:true,state:'ready'},friends:[friend()]});
  let status=connectionStatus(profile);
  assert.deepEqual(status.paths.map(p=>[p.name,p.state]),[['internet','retry'],['relay','ready']]);
  assert.equal(status.searchReady,true);
  assert.equal(status.connected,0);
  status=connectionStatus({...profile,relay:{configured:true,state:'retry'}});
  assert.deepEqual(status.paths.map(p=>p.state),['retry','retry']);
  const unconfigured=connectionStatus({...profile,relay:{configured:false,state:'ready'}});
  assert.deepEqual(unconfigured.paths.map(p=>p.name),['internet']);
});

test('missing selected LAN opens selection; rebinding and OS hints allow an explicit retry',()=>{
  const profile=data({dht:false,lan:'Demo LAN',lanReady:false,nics:[]});
  assert.equal(connectionStatus(profile).action.target,'directNic');
  assert.equal(connectionStatus({...profile,nics:[{name:'Demo LAN'}]}).action.target,null);
  assert.equal(connectionStatus({...profile,dht:true},{systemOnline:false}).action.target,null);
});

test('a pending manual retry does not erase the actual search or contact status',()=>{
  const profile=data({discovery:'ready',friends:[friend({online:true}),friend()],lastContactRefresh:1000,lastRouteChange:NaN});
  const before=connectionStatus(profile);
  const waiting=connectionStatus(profile,{refreshing:true});
  assert.deepEqual(waiting.paths,before.paths);
  assert.equal(waiting.contactsText,before.contactsText);
  assert.equal(waiting.connected,1);
  assert.equal(waiting.next[0],'Запрашиваем повторный поиск…');
  assert.equal(waiting.events.length,1);
  assert.equal(connectionStatus({...profile,lastContactRefresh:Infinity,lastRouteChange:9e15}).events.length,0);
});

test('the polite status region keeps separate semantic rows and avoids redundant updates',()=>{
  const createElement=tag=>({tag,dataset:{},children:[],textContent:'',append(...children){this.children.push(...children);}});
  const element={...createElement('span'),ownerDocument:{createElement},updates:0,replaceChildren(...children){this.children=children;this.updates++;}};
  const profile=data({friends:[friend()]});
  paintConnectionStatus(element,connectionStatus(profile));
  assert.deepEqual(element.children.map(row=>row.dataset.connectionLayer),['search','friends','next']);
  assert.equal(element.children[0].children[0].tag,'strong');
  assert.equal(element.children[1].children[0].tag,'strong');
  paintConnectionStatus(element,connectionStatus({...profile}));
  assert.equal(element.updates,1);
  paintConnectionStatus(element,connectionStatus(profile,{refreshing:true}));
  assert.equal(element.updates,2);
  assert(element.children[2].children[0].textContent.includes('Запрашиваем повторный поиск'));
});
