'use strict';

const path=require('node:path');
const fs=require('node:fs/promises');
const {version,devDependencies}=require('../package.json');
const {verifyInstalledVersion}=require('../src/install-integrity.cjs');

async function verifyWindowsPayload(root,arch){
  if(!root||!path.isAbsolute(root)||!['x64','arm64'].includes(arch))throw Error('Provide the absolute Windows payload directory and architecture.');
  const result=await verifyInstalledVersion({installed:true,root,version,platform:'win32',arch,electron:devDependencies.electron});
  if(result.status!=='ok')throw Error('Application version files are inconsistent: '+result.issues.join(', '));
  // resedit is a development dependency, so only packaging/CI inspects PE
  // product/version resources directly; the shipped app checks the bytes.
  try{
    const {NtExecutable,NtExecutableResource,Resource}=await import('resedit');
    const exe=NtExecutable.from(await fs.readFile(path.join(root,'CRAFTCODE-LINK.exe')),{ignoreCert:true});
    const resources=NtExecutableResource.from(exe);
    const values=Resource.VersionInfo.fromEntries(resources.entries).flatMap(info=>info.getAllLanguagesForStringValues().map(lang=>info.getStringValues(lang)));
    const same=value=>value===version||value===version+'.0';
    if(!values.length||values.some(value=>!same(value.ProductVersion)||!same(value.FileVersion)||value.ProductName!=='CRAFTCODE LINK'))throw Error();
  }catch{throw Error('Windows executable version resource does not match the release.');}
}
module.exports={verifyWindowsPayload};
async function main(){
  await verifyWindowsPayload(...process.argv.slice(2));
  console.log('Verified the critical application version files.');
}
if(require.main===module)main().catch(error=>{console.error(error.message);process.exitCode=1;});
