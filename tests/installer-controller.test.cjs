'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const installer=path.join(root,'installer');
const read=(base,file)=>fs.readFile(path.join(base,file),'utf8');

test('optional setup opens only controller settings and is excluded from a release or maintenance',async()=>{
  const page=await read(installer,'controller-page.nsh'),wizard=await read(installer,'setup.nsi');
  assert.match(page,/NSD_Uncheck\} \$GamepadCheck/);
  assert.match(page,/BST_CHECKED\}[\s\r\n]+StrCpy \$GamepadArgs "--setup-gamepad"/);
  assert.doesNotMatch(page,/\b(?:Exec|ExecWait|ExecShell|nsExec|PowerShell|RunAs|WriteRegStr|SetRegView)\b/i);
  assert.match(wizard,/!ifdef LINK_HAS_CONTROLLER_SETUP\s+!define LINK_CONTROLLER_SKIP SkipInstalled\s+!include "controller-page\.nsh"/);
  assert.match(wizard,/RequestExecutionLevel user/);
  const build=await read(root,'scripts/package-setup.py');
  assert.doesNotMatch(build,/LINK_HAS_CONTROLLER_SETUP/);
  assert.match(build,/if 'linkPlaytest' in app or .*resources\/gamepad/);
  const main=await read(root,'src/main.cjs');
  assert.match(main,/enabled:\(\)=>isolatedPlaytest&&process\.platform==='win32'&&process\.arch==='x64'/);
  assert.match(main,/const setupGamepad=openGamepad&&installation\.status==='ok'/);
});

test('the public wizard compiles with and without the optional page, using inert fixtures only',async t=>{
  const nsis=path.join(root,'out/build-tools/nsis-3.11/makensis.exe');
  if(process.platform!=='win32'||!await fs.stat(nsis).catch(()=>null))return t.skip('Local Windows NSIS compiler unavailable');
  const work=await fs.mkdtemp(path.join(os.tmpdir(),'link-wizard-fixture-'));
  const stub=path.join(work,'helper.txt'),include=path.join(work,'empty.nsh');
  const outputs=[];
  t.after(async()=>{
    for(const file of [stub,include,...outputs])await fs.rm(file,{force:true});
    await fs.rmdir(work);
  });
  await fs.writeFile(stub,'inert fixture');
  await fs.writeFile(include,'; no payload\n');
  for(const enabled of [false,true]){
    const output=path.join(work,enabled?'page.exe':'default.exe');
    outputs.push(output);
    const defs={VERSION:'0.0.0',HELPER:stub,REQUIRED_KIB:1,PAYLOAD_NSH:include,OUTPUT:output,
      SIDEBAR_BITMAP:path.join(installer,'sidebar.bmp'),HEADER_BITMAP:path.join(installer,'header.bmp'),
      ICON:path.join(root,'src/renderer/assets/craftlink.ico')};
    if(enabled)defs.LINK_HAS_CONTROLLER_SETUP='1';
    const log=execFileSync(nsis,['/V2',...Object.entries(defs).map(([k,v])=>'/D'+k+'='+v),path.join(installer,'setup.nsi')],
      {cwd:installer,encoding:'utf8',windowsHide:true,timeout:60000});
    assert.doesNotMatch(log,/warning.*(?:Gamepad|ControllerPage|ControllerLeave)/i);
    const binary=await fs.readFile(output);
    assert.equal(binary.toString('ascii',0,2),'MZ');
  }
});
