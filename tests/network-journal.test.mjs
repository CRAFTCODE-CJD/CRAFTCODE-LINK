import {test} from 'node:test';
import assert from 'node:assert/strict';
import {NetworkJournal,journalLines} from '../src/renderer/network-journal.mjs';
import {installationMessage} from '../src/renderer/diagnostics.mjs';

test('resume is represented separately from interface changes without raw system details',()=>{
  const journal=new NetworkJournal({clock:()=>10,wall:()=>0});
  journal.add({phase:'system-resume',interfaceName:'Private network',address:'192.0.2.1',added:12});
  const snapshot=journal.snapshot();
  assert.deepEqual(snapshot.events,[{phase:'system-resume',at:0}]);
  const report=journalLines(snapshot).join('\n');
  assert.match(report,/Система вышла из сна/);assert.doesNotMatch(report,/Private network|192\.0\.2\.1|добавлено/);
});

test('network journal sanitizes, coalesces and bounds every event without private route details',()=>{
  let time=0;const journal=new NetworkJournal({clock:()=>time,wall:()=>0});
  journal.add({phase:'room-start',name:'Private name'});time=1400;
  journal.add({phase:'interfaces',added:1,removed:0,changed:2,address:'192.0.2.1',name:'Private adapter'});
  time+=50;journal.add({phase:'interfaces',added:1,removed:0,changed:2,secret:'ignored'});
  time+=100;journal.add({phase:'restart-start',slot:1,reason:'ice-failed',sdp:'private text'});
  assert.equal(journal.add({phase:'private key'}),false);
  const snapshot=journal.snapshot(),report=journalLines(snapshot).join('\n');
  assert.equal(snapshot.events.length,3);assert.equal(snapshot.events[1].repeats,2);
  assert.match(report,/Хронология связи/);assert.match(report,/добавлено 1 \/ удалено 0 \/ изменено 2/);assert.match(report,/слот 1/);
  assert.doesNotMatch(report+JSON.stringify(snapshot),/Private|private|192\.0\.2\.1|secret|sdp/i);
  for(let i=0;i<1000;i++){time+=1300;journal.add({phase:'probe-ok',slot:i%8});}
  assert.equal(journal.snapshot().events.length,80);
});
test('route-only changes have their own anonymous timeline phase',()=>{
  let time=0;const journal=new NetworkJournal({clock:()=>time,wall:()=>0});
  journal.add({phase:'route-table',route:'192.0.2.1',name:'Private route',added:2});
  time+=50;journal.add({phase:'route-table',route:'198.51.100.1'});
  const snapshot=journal.snapshot(),report=journalLines(snapshot).join('\n');
  assert.deepEqual(snapshot.events,[{phase:'route-table',at:0,repeats:2}]);
  assert.match(report,/Изменилась таблица сетевых маршрутов/);
  assert.doesNotMatch(report+JSON.stringify(snapshot),/192\.0\.2\.1|198\.51\.100\.1|Private route|добавлено/);
});
test('report defensively rejects unknown event data and clips numeric values',()=>{
  const report=journalLines({started:'raw private address',events:[{phase:'interfaces',at:10,added:9000,removed:-1,changed:'private'},
    {phase:'probe-ok',at:12,slot:'private',reason:'private'}, {phase:'private',at:13}]}).join('\n');
  assert.match(report,/добавлено 64/);assert.doesNotMatch(report,/private/);
});
test('installation diagnostic uses only fixed public status and component labels',()=>{
  assert.match(installationMessage({status:'ok',issues:[]}),/согласованы/);
  const message=installationMessage({status:'mismatch',issues:['build-version','media-helper','route-helper','private component path','media-helper']});
  assert.match(message,/версия сборки/);assert.match(message,/помощник медиа/);assert.doesNotMatch(message,/private/);
  assert.match(message,/помощник сетевых маршрутов/);
  assert.equal(installationMessage({status:'private path',issues:[]}), '');
  assert.equal(installationMessage({status:'not-packaged',issues:[]}), '');
});

test('installation diagnostic names the blocked/missing file and error code from fixed data only',()=>{
  const missing=installationMessage({status:'mismatch',issues:['audio-helper'],failures:[
    {file:'resources/app/bin/link-audio.exe',code:'ENOENT',kind:'missing',issue:'audio-helper'},
  ]});
  assert.match(missing,/ENOENT/);
  assert.match(missing,/resources\/app\/bin\/link-audio\.exe/);
  assert.match(missing,/файл отсутствует или удалён/);
  const blocked=installationMessage({status:'mismatch',issues:['application-source'],failures:[
    {file:'resources/app/src/play/device-host.cjs',code:'EACCES',kind:'blocked',issue:'application-source'},
    {file:'C:\\Users\\Private\\secret.cjs',code:'EPERM',kind:'blocked',issue:'application-source'},
  ]});
  assert.match(blocked,/EACCES/);
  assert.match(blocked,/resources\/app\/src\/play\/device-host\.cjs/);
  assert.match(blocked,/файл заблокирован или доступ запрещён/);
  assert.doesNotMatch(blocked,/Users|secret\.cjs|Private/);
  const empty=installationMessage({status:'mismatch',issues:['audio-helper'],failures:[{file:'../../private',code:'ENOENT',kind:'missing'}]});
  assert.match(empty,/ENOENT/);
  assert.doesNotMatch(empty,/private/);
});
