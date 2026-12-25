'use strict';

const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');

// Diagnostic of accidental mixed/incomplete installations, not a local trust
// anchor. The separately verified installer/offline package authenticates the
// release. The reader never follows paths provided by BUILD-INFO.json.
const miB=1024*1024;
const files=Object.freeze({
  'CRAFTCODE-LINK.exe':['app-executable',512*miB],
  'resources/app/package.json':['package-metadata',64*1024],
  'resources/app/src/entry.cjs':['application-source',miB],
  'resources/app/src/main.cjs':['application-source',miB],
  'resources/app/src/main-window.cjs':['application-source',miB],
  'resources/app/src/protected-audio.cjs':['application-source',miB],
  'resources/app/src/window-sources.cjs':['application-source',miB],
  'resources/app/src/play/overlay.cjs':['application-source',miB],
  'resources/app/src/play/overlay-preload.cjs':['application-source',miB],
  'resources/app/src/play/overlay.js':['application-source',miB],
  'resources/app/src/play/overlay.html':['application-source',miB],
  'resources/app/src/play/overlay.css':['application-source',miB],
  'resources/app/src/play/ipc.cjs':['application-source',miB],
  'resources/app/src/play/device.cjs':['application-source',miB],
  'resources/app/src/play/device-host.cjs':['application-source',miB],
  'resources/app/src/play/transport-v2.cjs':['application-source',miB],
  'resources/app/src/play/protocol.cjs':['application-source',miB],
  'resources/app/src/play/session.cjs':['application-source',miB],
  'resources/app/src/play/model/reasons.cjs':['application-source',miB],
  'resources/app/src/play/model/clock.cjs':['application-source',miB],
  'resources/app/src/play/model/game-session.cjs':['application-source',miB],
  'resources/app/src/play/model/grants.cjs':['application-source',miB],
  'resources/app/src/play/model/turns.cjs':['application-source',miB],
  'resources/app/src/play/model/slots.cjs':['application-source',miB],
  'resources/app/src/play/model/devices.cjs':['application-source',miB],
  'resources/app/src/play/model/coordinator.cjs':['application-source',miB],
  'resources/app/src/play/model/adapter.cjs':['application-source',miB],
  'resources/app/src/play/model/snapshot.cjs':['application-source',miB],
  'resources/app/src/play/model/index.cjs':['application-source',miB],
  'resources/app/src/play/input-profiles.cjs':['application-source',miB],
  'resources/app/src/play/input-hub.cjs':['application-source',miB],
  'resources/app/src/renderer/play-panel.mjs':['application-source',miB],
  'resources/app/src/renderer/play-input.mjs':['application-source',miB],
  'resources/app/src/renderer/play-controller.mjs':['application-source',miB],
  'resources/app/src/renderer/input-diagrams.mjs':['application-source',miB],
  'resources/app/src/renderer/input-profiles.mjs':['application-source',miB],
  'resources/app/src/renderer/input-glyphs.mjs':['application-source',miB],
  'resources/app/src/renderer/input-editor.mjs':['application-source',miB],
  'resources/app/src/renderer/input-lab.mjs':['application-source',miB],
  'resources/app/src/renderer/input-lab.css':['application-source',miB],
  'resources/app/src/renderer/play-wire.mjs':['application-source',miB],
  'resources/app/src/renderer/play.css':['application-source',miB],
  'resources/app/src/renderer/watch-buffer.mjs':['application-source',miB],
  'resources/app/src/renderer/help-content.mjs':['application-source',miB],
  'resources/app/src/renderer/help-center.mjs':['application-source',miB],
  'resources/app/src/renderer/assets/tutorials/play.mp4':['application-source',12*miB],
  'resources/app/src/renderer/assets/tutorials/play.jpg':['application-source',miB],
  'resources/app/src/renderer/assets/tutorials/play.ru.vtt':['application-source',miB],
  'resources/app/src/renderer/assets/tutorials/play.en.vtt':['application-source',miB],
  'resources/app/src/install-integrity.cjs':['application-source',miB],
  'resources/app/src/preload.cjs':['application-source',miB],
  'resources/app/src/direct/ipc.cjs':['application-source',miB],
  'resources/app/src/direct/identity.cjs':['application-source',miB],
  'resources/app/src/direct/links.cjs':['application-source',miB],
  'resources/app/src/direct/personal-attachments.cjs':['application-source',miB],
  'resources/app/src/groups/files.cjs':['application-source',miB],
  'resources/app/src/groups/recovery.cjs':['application-source',miB],
  'resources/app/src/library/trailer.cjs':['application-source',miB],
  'resources/app/src/renderer/library-art.mjs':['application-source',miB],
  'resources/app/src/renderer/library-media.mjs':['application-source',miB],
  'resources/app/src/renderer/interface.css':['application-source',miB],
  'resources/app/src/renderer/update-controls.mjs':['application-source',miB],
  'resources/app/src/renderer/help-center.css':['application-source',miB],
  'resources/app/src/renderer/assets/message.wav':['application-source',miB],
  'resources/app/src/renderer/assets/joined.wav':['application-source',miB],
  'resources/app/src/renderer/assets/ended.wav':['application-source',miB],
  'resources/app/src/renderer/assets/ring.wav':['application-source',miB],
  'resources/app/src/library/commands.cjs':['application-source',miB],
  'resources/app/src/library/import.cjs':['application-source',miB],
  'resources/app/src/library/install.cjs':['application-source',miB],
  'resources/app/src/library/ipc.cjs':['application-source',miB],
  'resources/app/src/library/lifecycle.cjs':['application-source',miB],
  'resources/app/src/library/manifest.cjs':['application-source',miB],
  'resources/app/src/library/network.cjs':['application-source',miB],
  'resources/app/src/library/storage-ops.cjs':['application-source',miB],
  'resources/app/src/library/recovery.cjs':['application-source',miB],
  'resources/app/src/library/service.cjs':['application-source',miB],
  'resources/app/src/renderer/library-pad.mjs':['application-source',miB],
  'resources/app/src/renderer/library-panel.mjs':['application-source',miB],
  'resources/app/src/renderer/library-publish.mjs':['application-source',miB],
  'resources/app/src/renderer/library-ui.mjs':['application-source',miB],
  'resources/app/src/renderer/library.css':['application-source',miB],
  'resources/app/src/renderer/workspace-shortcuts.mjs':['application-source',miB],
  'resources/app/src/renderer/workspace.mjs':['application-source',miB],
  'resources/app/src/renderer/chat-view.css':['application-source',miB],
  'resources/app/src/renderer/chat-player.mjs':['application-source',miB],
  'resources/app/src/renderer/photo-viewer.mjs':['application-source',miB],
  'resources/app/node_modules/yauzl/package.json':['application-source',miB],
  'resources/app/node_modules/yauzl/index.js':['application-source',miB],
  'resources/app/node_modules/yauzl/fd-slicer.js':['application-source',miB],
  'resources/app/node_modules/yauzl/crc32.js':['application-source',miB],
  'resources/app/node_modules/pend/package.json':['application-source',miB],
  'resources/app/node_modules/pend/index.js':['application-source',miB],
  'resources/app/src/direct/service.cjs':['application-source',miB],
  'resources/app/src/direct/networks.cjs':['application-source',miB],
  'resources/app/src/core/reconnect.cjs':['application-source',miB],
  'resources/app/src/core/interface-observer.cjs':['application-source',miB],
  'resources/app/src/core/route-watch.cjs':['application-source',miB],
  'resources/app/src/renderer/app.mjs':['application-source',miB],
  'resources/app/src/renderer/peer.mjs':['application-source',miB],
  'resources/app/src/renderer/game-latency.mjs':['application-source',miB],
  'resources/app/src/renderer/link-quality.mjs':['application-source',miB],
  'resources/app/src/renderer/stream-codec.mjs':['application-source',miB],
  'resources/app/src/renderer/video-stats.mjs':['application-source',miB],
  'resources/app/src/renderer/diagnostics.mjs':['application-source',miB],
  'resources/app/src/renderer/diagnostics-controls.mjs':['application-source',miB],
  'resources/app/src/diag/manager.cjs':['application-source',miB],
  'resources/app/src/diag/schema.cjs':['application-source',miB],
  'resources/app/src/diag/zip.cjs':['application-source',miB],
  'resources/app/src/diag/ipc.cjs':['application-source',miB],
  'resources/app/src/renderer/network-journal.mjs':['application-source',miB],
  'resources/app/src/renderer/index.html':['application-source',miB],
  'resources/app/src/renderer/l10n/en.json':['application-source',miB],
  'resources/app/src/renderer/media-relay-route.mjs':['application-source',miB],
  'resources/app/src/media/peer-turn.cjs':['application-source',miB],
  'resources/app/src/direct/media-lane.cjs':['application-source',miB],
  'resources/app/src/direct/peer-media.cjs':['application-source',miB],
  'resources/app/src/direct/media-keys.cjs':['application-source',miB],
  'resources/app/bin/link-peer-turn.exe':['media-helper',64*miB],
  'resources/app/src/game-capture.cjs':['application-source',miB],
  'resources/app/src/capture-events.cjs':['application-source',miB],
  'resources/app/src/renderer/game-capture.mjs':['application-source',miB],
  'resources/app/src/renderer/capture-media.mjs':['application-source',miB],
  'resources/app/bin/link-wgc.node':['play-helper',64*miB],
  'resources/app/bin/link-overlay.exe':['play-helper',64*miB],
  'resources/app/bin/link-audio.exe':['audio-helper',64*miB],
  'resources/app/bin/link-game.exe':['lan-helper',64*miB],
  'resources/app/bin/wintun.dll':['lan-driver',64*miB],
  'resources/app/bin/link-route-watch.exe':['route-helper',64*miB],
});

function invalid(){return Object.assign(new Error('Invalid application component'),{code:'LINK_COMPONENT_INVALID'});}

// The main process supplies the installation root; only fixed application
// components beneath it are inspected. Reject linked component paths.
async function openComponent(root,relative){
  const parts=relative.split('/');
  let pathname=root;
  for(let i=0;i<parts.length;i++){
    pathname=path.join(pathname,parts[i]);
    const stat=await fs.lstat(pathname);
    if(stat.isSymbolicLink()||(i===parts.length-1?!stat.isFile():!stat.isDirectory()))throw invalid();
  }
  return fs.open(pathname,'r');
}

async function readJson(root,relative){
  const file=await openComponent(root,relative);
  const max=64*1024;
  try{
    const before=await file.stat();
    if(!before.isFile()||before.size<1||before.size>max)throw invalid();
    const bytes=Buffer.alloc(before.size+1);
    let offset=0;
    while(offset<bytes.length){
      const {bytesRead}=await file.read(bytes,offset,bytes.length-offset,offset);
      if(!bytesRead)break;
      offset+=bytesRead;
    }
    const after=await file.stat();
    if(offset!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs)throw invalid();
    try {return JSON.parse(bytes.subarray(0,offset).toString('utf8'));}catch{throw invalid();}
  }finally{await file.close();}
}

async function digestFile(root,relative,max,expected){
  const file=await openComponent(root,relative);
  try{
    const before=await file.stat();
    if(!before.isFile()||before.size<1||before.size>max||expected!==undefined&&before.size!==expected)throw invalid();
    const hash=crypto.createHash('sha256');
    const buffer=Buffer.allocUnsafe(Math.min(miB,before.size+1));
    let bytes=0;
    while(bytes<=before.size){
      const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,before.size+1-bytes),bytes);
      if(!bytesRead)break;
      bytes+=bytesRead;
      hash.update(buffer.subarray(0,bytesRead));
    }
    const after=await file.stat();
    if(bytes!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs)throw invalid();
    return {bytes,sha256:hash.digest('hex')};
  }finally{await file.close();}
}

async function buildIntegrityManifest(root){
  root=await fs.realpath(root);
  // The maintenance helper embeds one additional record for BUILD-INFO.json.
  if(Object.keys(files).length+1>132)throw invalid(); // installer/care/integrity.go
  const inventory={};
  for(const [name,[,max]] of Object.entries(files))inventory[name]=await digestFile(root,name,max);
  return {schema:1,files:inventory};
}

function validCatalog(catalog){
  if(catalog?.schema!==1||!catalog.files||typeof catalog.files!=='object'||Array.isArray(catalog.files))return false;
  const names=Object.keys(catalog.files);
  if(names.length!==Object.keys(files).length||!names.every(name=>Object.hasOwn(files,name)))return false;
  for(const [name,[,max]] of Object.entries(files)){
    const record=catalog.files[name];
    if(!record||!Number.isSafeInteger(record.bytes)||record.bytes<1||record.bytes>max||
      typeof record.sha256!=='string'||!/^[a-f0-9]{64}$/.test(record.sha256))return false;
  }
  return true;
}

function failureCode(error){
  const code=error&&typeof error==='object'&&typeof error.code==='string'?error.code:'';
  return /^[A-Z0-9_]{1,48}$/.test(code)?code:'LINK_COMPONENT_READ_FAILED';
}
function failureKind(code){
  if(code==='ENOENT'||code==='ENOTDIR')return 'missing';
  if(['EACCES','EPERM','EBUSY','EAGAIN'].includes(code))return 'blocked';
  if(code==='LINK_COMPONENT_INVALID'||code==='LINK_COMPONENT_CATALOG_INVALID')return 'invalid';
  return 'unreadable';
}

async function verifyInstalledVersion({installed,root,version,platform,arch,electron}){
  if(!installed)return {status:'not-packaged',issues:[]};
  const issues=new Set(),failures=[];
  const recordFailure=(file,code,issue)=>{failures.push({file,code,kind:failureKind(code),issue});};
  const recordError=(error,label,file)=>{
    const code=failureCode(error);
    const issue=['ENOENT','ENOTDIR','LINK_COMPONENT_INVALID'].includes(code)?label:'read-failed';
    issues.add(issue);
    recordFailure(file,code,issue);
  };
  const finish=status=>{
    const result={status,issues:[...issues]};
    if(failures.length){
      const seen=new Set();
      result.failures=failures.filter(item=>{
        const key=item.file+'\0'+item.code;
        if(seen.has(key))return false;
        seen.add(key);return true;
      });
    }
    return result;
  };
  try{root=await fs.realpath(root);}catch(error){
    return {status:'unavailable',issues:['read-failed'],
      failures:[{file:'BUILD-INFO.json',code:failureCode(error),kind:failureKind(failureCode(error)),issue:'read-failed'}]};
  }
  let build,appPackage;
  try{build=await readJson(root,'BUILD-INFO.json');if(!build||typeof build!=='object'||Array.isArray(build)||build.application!=='CRAFTCODE LINK')throw invalid();}
  catch(error){recordError(error,'build-info','BUILD-INFO.json');build=null;}
  try{appPackage=await readJson(root,'resources/app/package.json');if(!appPackage||typeof appPackage!=='object'||Array.isArray(appPackage)||appPackage.name!=='craftcode-link'||appPackage.main!=='src/entry.cjs')throw invalid();}
  catch(error){recordError(error,'package-metadata','resources/app/package.json');appPackage=null;}
  if(appPackage&&appPackage.version!==version)issues.add('package-version');
  if(build){
    if(build.version!==version)issues.add('build-version');
    if(build.platform!==platform||build.arch!==arch||build.electron!==electron)issues.add('build-runtime');
    if(!validCatalog(build.integrity)){issues.add('catalog-invalid');recordFailure('BUILD-INFO.json','LINK_COMPONENT_CATALOG_INVALID','catalog-invalid');}
    else for(const [name,[label,max]] of Object.entries(files)){
      try{
        const expected=build.integrity.files[name];
        const actual=await digestFile(root,name,max,expected.bytes);
        if(actual.sha256!==expected.sha256)issues.add(label);
      }catch(error){recordError(error,label,name);}
    }
  }
  return finish([...issues].some(issue=>issue!=='read-failed')?'mismatch':issues.size?'unavailable':'ok');
}

module.exports={buildIntegrityManifest,verifyInstalledVersion,integrityComponentNames:Object.freeze(Object.keys(files))};
