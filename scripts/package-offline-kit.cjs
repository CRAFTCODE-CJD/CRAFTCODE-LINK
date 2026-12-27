'use strict';
// A fresh-folder, non-elevating self-extractor. Never launch the archive,
// an application, a driver or any extracted program, even in verification.
const path=require('node:path'),fs=require('node:fs/promises'),native=require('node:fs');
const {execFileSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const {buildName,inventory,verifyFolder,checkWindowsPath}=require('./package-playtest.cjs');
const {verifyGamepadKit}=require('./verify-gamepad-kit.cjs');
const root=path.resolve(__dirname,'..'),out=path.join(root,'out'),tools=path.join(out,'build-tools');
const compiler=path.join(tools,'nsis-3.11','makensis.exe'),seven=path.join(tools,'7zip','full','7z.exe');
function check(value,msg){if(!value)throw new Error(msg);}
async function digest(file){
  const h=createHash('sha256');
  for await(const part of native.createReadStream(file))h.update(part);
  return h.digest('hex');
}
function clean(s){
  check(!/["$\r\n*?]/.test(s)&&!s.split(/[\\/]/).some(v=>v==='..'),'Unexpected path in archive input');
  return s.replaceAll('/','\\');
}
async function verify(file,files,work){
  const dest=path.join(work,'verify');
  await fs.mkdir(dest);
  execFileSync(seven,['x','-y','-bd','-o'+dest,file],{cwd:work,windowsHide:true,stdio:'pipe'});
  const remaining=new Map(files);
  for(const entry of await fs.readdir(dest,{recursive:true})){
    const name=entry.replaceAll('\\','/'),actual=path.join(dest,entry);
    const stat=await fs.lstat(actual);
    check(!stat.isSymbolicLink(),'Unexpected link');
    if(stat.isDirectory())continue;
    if(name.startsWith('$PLUGINSDIR/'))continue; // NSIS built-in dialog resources
    // 7-Zip also lists the conditional NSIS FileOpen instruction even
    // though the unticked path never creates this empty UI hint.
    if(name==='resources/gamepad/show-settings.once'&&stat.size===0)continue;
    const input=remaining.get(name);
    check(input&&input.bytes===stat.size&&input.hash===await digest(actual),'Offline file mismatch: '+name);
    remaining.delete(name);
  }
  check(!remaining.size,'Missing offline files: '+[...remaining.keys()].slice(0,3));
  checkWindowsPath(await fs.readFile(file));
}
async function packageKit(number,mode,...extra){
  check(process.platform==='win32'&&!extra.length&&[undefined,'--verify'].includes(mode),'Usage: node scripts/package-offline-kit.cjs 27 [--verify]');
  const build=buildName(number),folder=path.join(out,build),file=folder+'-Offline.exe',sum=file+'.sha256';
  if(!mode)check(!native.existsSync(file)&&!native.existsSync(sum),'Offline build already exists.');
  const files=await verifyFolder(folder,await inventory());
  const kit=await verifyGamepadKit();
  for(const [name,source] of kit){
    check(!files.has(name)&&name.startsWith('resources/gamepad/'),'Unexpected external file');
    files.set(name,source);
  }
  const work=await fs.mkdtemp(path.join(out,'.offline-kit-'));
  try{
    if(!mode){
      const manifest=path.join(work,'payload.nsh'),archive=path.join(work,'kit.exe');
      const lines=[];
      let prior='';
      for(const [name,source] of [...files].sort(([a],[b])=>a.localeCompare(b))){
        const dir=path.posix.dirname(name),target=dir==='.'?'$INSTDIR':'$INSTDIR\\'+clean(dir);
        if(prior!==target)lines.push('SetOutPath "'+target+'"');
        prior=target;
        lines.push('File "/oname='+clean(path.posix.basename(name))+'" "'+clean(source.file||path.join(folder,name))+'"');
      }
      await fs.writeFile(manifest,'\ufeff'+lines.join('\r\n')+'\r\n',{flag:'wx'});
      execFileSync(compiler,['/V2','/INPUTCHARSET','UTF8','/DBUILD='+build,'/DARCHIVE='+archive,
        '/DMANIFEST='+manifest,path.join(root,'installer','unpack-kit.nsi')],{cwd:root,windowsHide:true,stdio:'inherit'});
      await verify(archive,files,work);
      await fs.copyFile(archive,file,native.constants.COPYFILE_EXCL);
      await fs.writeFile(sum,await digest(archive)+'  '+path.basename(file)+'\n',{flag:'wx'});
    }else await verify(file,files,work);
    const actual=await digest(file);
    check(await fs.readFile(sum,'utf8')===actual+'  '+path.basename(file)+'\n','Offline checksum mismatch');
    console.log(files.size+' verified files, including '+kit.size+' bundled components. SHA-256 '+actual);
  }finally{
    check(path.dirname(await fs.realpath(work))===await fs.realpath(out)&&path.basename(work).startsWith('.offline-kit-'),'Temporary path changed');
    await fs.rm(work,{recursive:true,force:true,maxRetries:3});
  }
}
if(require.main===module)packageKit(...process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=1;});
