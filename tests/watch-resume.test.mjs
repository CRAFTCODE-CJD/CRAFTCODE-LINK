import test from 'node:test';
import assert from 'node:assert/strict';
import {rememberHostWatch,restoreHostWatch} from '../src/renderer/watch-resume.mjs';

const session={direct:true,role:'guest',mixRoom:'synthetic-room',hostPerson:'person',hostDevice:'device',hostId:'host'};
const peer={id:'host',slot:0,sharing:true};
const scope={session,owner:'local-profile',epoch:7,peer,visible:true,now:1000};
const choice={...scope,selected:'host',source:'screen'};
const sources=[{peerId:'host',slot:0,source:'screen'}];

test('only an explicitly selected authenticated host screen is remembered for control rejoin',()=>{
  const saved=rememberHostWatch(choice);assert(saved);
  assert.equal(restoreHostWatch(saved,{...scope,sources,now:2000}),'host');
  for(const variant of [{selected:null},{selected:'guest'},{source:'camera'},{visible:false},{owner:null},
    {peer:{...peer,sharing:false}},{peer:{id:'other',slot:1,sharing:true},selected:'other'},
    {session:{...session,direct:false}},{session:{...session,groupVoice:{}}},{session:{...session,role:'host'}},{session:{...session,hostDevice:''}}])
    assert.equal(rememberHostWatch({...choice,...variant}),null);
});

test('restoring the watched host requires the exact profile, room epoch, authenticated device and confirmed current screen',()=>{
  const saved=rememberHostWatch(choice);const request={...scope,sources,now:2000};
  for(const variant of [{owner:'other-profile'},{epoch:8},{visible:false},{now:121001},{now:999},
    {session:{...session,mixRoom:'other-room'}},{session:{...session,hostDevice:'second-device'}},{session:{...session,hostPerson:'other-person'}},
    {session:{...session,hostId:'replacement'}},{peer:{...peer,slot:1}},{peer:{...peer,sharing:false}},
    {sources:undefined},{sources:[]},{sources:[{peerId:'host',slot:0,source:'camera'}]},
    {sources:[{peerId:'host',slot:1,source:'screen'}]}])
    assert.equal(restoreHostWatch(saved,{...request,...variant}),null);
  assert.equal(restoreHostWatch(null,request),null);
});
