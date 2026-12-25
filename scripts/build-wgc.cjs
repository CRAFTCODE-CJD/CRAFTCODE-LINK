'use strict';
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');

function buildWgc(directory,arch){
  if(process.platform!=='win32'||!['x64','arm64'].includes(arch))throw Error('Windows x64 or arm64 build required');
  const programFiles=process.env['ProgramFiles(x86)'];
  const where=path.join(programFiles,'Microsoft Visual Studio','Installer','vswhere.exe');
  const tools=arch==='x64'?'x86.x64':'ARM64';
  const vs=execFileSync(where,['-latest','-products','*','-requires','Microsoft.VisualStudio.Component.VC.Tools.'+tools,'-property','installationPath'],{encoding:'utf8',windowsHide:true}).trim();
  if(!vs)throw Error('Install Visual Studio C++ build tools and Windows SDK 10.0.22621 or later.');
  const env={};
  const bits=arch==='x64'?'amd64':'amd64_arm64';
  const vars=execFileSync('cmd.exe',['/d','/s','/c','vcvarsall.bat '+bits+' >nul && set'],{
    cwd:path.join(vs,'VC','Auxiliary','Build'),encoding:'utf8',windowsHide:true});
  for(const line of vars.split(/\r?\n/)){
    const i=line.indexOf('=');if(i>0)env[line.slice(0,i)]=line.slice(i+1);
  }
  fs.mkdirSync(directory,{recursive:true});
  const tmp=fs.mkdtempSync(path.join(directory,'.wgc-'));
  try{
    // Keep absolute build paths out of diagnostics embedded by the compiler.
    fs.copyFileSync(path.join(root,'native','wgc','capture.cpp'),path.join(tmp,'capture.cpp'));
    execFileSync('cl.exe',['/nologo','/std:c++20','/EHsc','/utf-8','/O2','/MT','/LD','/guard:cf','/permissive-',
      '/I'+path.join(root,'node_modules','node-api-headers','include'),'/DWINRT_NO_SOURCE_LOCATION','capture.cpp',
      '/link','/Brepro','/DYNAMICBASE','/NXCOMPAT','/GUARD:CF','/OUT:link-wgc.node','windowsapp.lib','d3d11.lib','dxgi.lib','user32.lib','advapi32.lib'],
      {env,cwd:tmp,windowsHide:true,stdio:'inherit'});
    fs.copyFileSync(path.join(tmp,'link-wgc.node'),path.join(directory,'link-wgc.node'));
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
}
module.exports={buildWgc};
if(require.main===module)buildWgc(path.join(root,'bin'),process.argv[2]||'x64');
