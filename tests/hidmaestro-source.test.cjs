'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {createHash}=require('node:crypto');
const lock=require('../scripts/hidmaestro-source-lock.json');
const {localReader,verifySources}=require('../scripts/check-hidmaestro-source.cjs');

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
test('The HIDMaestro review pins a specific source revision, licenses and three named input profiles',()=>{
  assert.equal(lock.tag,'v2.4.2');
  assert.equal(lock.commit,'17f87c8c9124943d4c3ca96e86848c240f4d2036');
  assert.equal(lock.licenses.LICENSE,'MIT');
  assert.deepEqual(Object.values(lock.profiles).map(p=>p.id).sort(),
    ['logitech-usb-optical-mouse','microsoft-wired-keyboard-600','xbox-360-wired']);
  for(const name of ['driver/hidmaestro.inf','driver/hidmaestro_xusb.inf',
    'sdk/HIDMaestro.Core/HMContext.cs','sdk/HIDMaestro.Core/Internal/DriverDeploy.cs',
    ...Object.keys(lock.licenses),...Object.values(lock.profiles).map(p=>p.file)]){
    assert.match(lock.sha256[name],/^[a-f0-9]{64}$/);
  }
  for(const file of Object.keys(lock.sha256))assert.doesNotMatch(file,/\.(dll|sys|exe|cat|zip)$/i);
});
test('Source review rejects modified bytes, mismatched profiles and incomplete notices without contacting GitHub',async()=>{
  const pin=structuredClone(lock),fixture=new Map(),read=async name=>fixture.get(name);
  for(const file of Object.keys(pin.sha256)){
    const selected=Object.entries(pin.profiles).find(([,p])=>p.file===file);
    const data=selected?JSON.stringify({type:selected[0],id:selected[1].id}):'fixture '+file;
    fixture.set(file,Buffer.from(data));
    pin.sha256[file]=digest(data);
  }
  assert.equal(await verifySources(pin,read),Object.keys(pin.sha256).length);
  await assert.rejects(verifySources({...pin,profiles:{...pin.profiles,mouse:{...pin.profiles.mouse,id:'another'}}},read),/Profile mismatch/);
  fixture.set('LICENSE',Buffer.from('modified'));
  await assert.rejects(verifySources(pin,read),/SHA-256 mismatch/);
  delete pin.sha256.LICENSE;
  await assert.rejects(verifySources(pin,read),/Missing license/);
});
test('Local mode reads the requested text only from a named directory',async()=>{
  const read=localReader(path.join(__dirname,'../scripts'));
  assert.deepEqual(JSON.parse(await read('hidmaestro-source-lock.json')),lock);
  await assert.rejects(read('../package.json'),/source path/);
});
test('Invalid paths, binary packages and floating refs fail before source access',async()=>{
  let reads=0;
  const read=()=>{reads++;};
  for(const name of ['../LICENSE','/tmp/LICENSE','driver\\a.inf','sdk/.git/config','test.cmd:secret','installer.exe']){
    await assert.rejects(verifySources({...lock,sha256:{...lock.sha256,[name]:digest('fixture')}},read),/source path/);
  }
  await assert.rejects(verifySources({...lock,commit:'main'},read),/source reference/);
  assert.equal(reads,0);
});
